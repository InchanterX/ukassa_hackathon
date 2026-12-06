import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { transaction } from '../../platform/persistence/transaction.js';
import { MIGRATION_LOCK } from '../../platform/persistence/migrations.js';
import type { Identity } from '../../platform/security/primitives.js';
import type { ModelConfig } from './config.js';
import { ModelError, type StopReason } from './errors.js';

// Co-located because this assignment does not own server/db/migrations. No network I/O in SQL scopes.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS model_budget_accounts (
  session_id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL,
  guest_session_id text UNIQUE REFERENCES guest_sessions(id), operator_session_id text UNIQUE REFERENCES operator_sessions(id),
  tokens bigint NOT NULL DEFAULT 0 CHECK(tokens>=0), cost_pico_usd bigint NOT NULL DEFAULT 0 CHECK(cost_pico_usd>=0),
  CHECK ((guest_session_id IS NOT NULL)::int + (operator_session_id IS NOT NULL)::int = 1),
  CHECK(session_id=COALESCE(guest_session_id,operator_session_id))
);
CREATE TABLE IF NOT EXISTS model_runs (
  id text PRIMARY KEY, session_id text NOT NULL REFERENCES model_budget_accounts(session_id),
  deadline timestamptz NOT NULL, steps integer NOT NULL DEFAULT 0 CHECK(steps>=0),
  status text NOT NULL DEFAULT 'running' CHECK(status IN ('running','completed','stopped')), reason text,
  CHECK((status='stopped')=(reason IS NOT NULL)), created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS model_runs_session ON model_runs(session_id);
CREATE TABLE IF NOT EXISTS model_budget_reservations (
  id text PRIMARY KEY, run_id text NOT NULL REFERENCES model_runs(id),
  input_tokens bigint NOT NULL CHECK(input_tokens>=0), output_tokens bigint NOT NULL CHECK(output_tokens>=0),
  input_rate bigint NOT NULL CHECK(input_rate>=0), output_rate bigint NOT NULL CHECK(output_rate>=0),
  cost_pico_usd bigint NOT NULL CHECK(cost_pico_usd>=0),
  status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','settled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);`;
interface RunRow extends QueryResultRow { id: string; deadline: Date; status: string; reason: StopReason | null; steps: number; now: Date }
export interface RunToken { id: string; deadline: Date }
export interface Reservation { id: string; input: number; output: number }
export interface BudgetPort {
  start(owner: Identity): Promise<RunToken>;
  checkpoint(owner: Identity, run: RunToken, step?: boolean): Promise<void>;
  reserve(owner: Identity, run: RunToken, input: number, output: number): Promise<Reservation>;
  settle(owner: Identity, run: RunToken, reservation: Reservation, usage: { input: number; output: number } | null): Promise<void>;
  stop(owner: Identity, run: RunToken, reason: StopReason): Promise<void>;
  complete(owner: Identity, run: RunToken): Promise<void>;
}
/** PG owns identity binding, deadlines, steps, reservations and aggregate spend across replicas.
 * Reservation is debited before HTTP. Crash/lost response retains the full debit; never expires into free budget.
 * Proven usage may refund unused capacity once. Uncertain requests retain the conservative charge.
 */
export class PostgresBudget implements BudgetPort {
  constructor(private readonly pool: Pool, private readonly config: ModelConfig) {}
  async install(): Promise<void> {
    await transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
      await client.query(SCHEMA);
    });
  }
  private async authenticate(client: PoolClient, owner: Identity): Promise<void> {
    if (!owner || !['guest', 'operator', 'machine'].includes(owner.kind) || !owner.sessionId || !owner.storeId || !owner.principalId) throw new ModelError('unauthenticated');
    const table = owner.kind === 'operator' ? 'operator_sessions' : 'guest_sessions';
    const row = await client.query(`SELECT 1 FROM ${table} WHERE id=$1 AND store_id=$2 AND principal_id=$3
      AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE`, [owner.sessionId, owner.storeId, owner.principalId]);
    if (!row.rowCount) throw new ModelError('unauthenticated');
    if (owner.kind === 'machine') {
      const credential = await client.query(`SELECT 1 FROM mcp_credentials WHERE id=$1 AND guest_session_id=$2
        AND store_id=$3 AND principal_id=$4 AND scope=ARRAY['store:buyer']::text[]
        AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE`, [owner.credentialId, owner.sessionId, owner.storeId, owner.principalId]);
      if (!credential.rowCount) throw new ModelError('unauthenticated');
    }
  }
  private async locked<T>(owner: Identity, run: RunToken, work: (client: PoolClient, row: RunRow) => Promise<T>): Promise<T> {
    return transaction(this.pool, async client => {
      await this.authenticate(client, owner);
      // Account precedes run and reservation locks on every mutation.
      const account = await client.query('SELECT 1 FROM model_budget_accounts WHERE session_id=$1 AND store_id=$2 AND principal_id=$3 FOR UPDATE', [owner.sessionId, owner.storeId, owner.principalId]);
      if (!account.rowCount) throw new ModelError('unauthenticated');
      const row = (await client.query<RunRow>('SELECT *,clock_timestamp() AS now FROM model_runs WHERE id=$1 AND session_id=$2 FOR UPDATE', [run.id, owner.sessionId])).rows[0];
      if (!row) throw new ModelError('unauthenticated');
      return work(client, row);
    });
  }
  private active(row: RunRow): void {
    if (row.status !== 'running') throw new ModelError(row.reason ?? 'canceled');
    if (row.deadline <= row.now) throw new ModelError('time_limit');
  }
  async start(owner: Identity): Promise<RunToken> {
    return transaction(this.pool, async client => {
      await this.authenticate(client, owner);
      const guest = owner.kind !== 'operator';
      await client.query(`INSERT INTO model_budget_accounts(session_id,store_id,principal_id,guest_session_id,operator_session_id)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [owner.sessionId, owner.storeId, owner.principalId, guest ? owner.sessionId : null, guest ? null : owner.sessionId]);
      const account = (await client.query('SELECT * FROM model_budget_accounts WHERE session_id=$1 AND store_id=$2 AND principal_id=$3 FOR UPDATE', [owner.sessionId, owner.storeId, owner.principalId])).rows[0];
      if (!account) throw new ModelError('unauthenticated');
      this.capacity(BigInt(account.tokens), BigInt(account.cost_pico_usd));
      const row = (await client.query<RunRow>(`INSERT INTO model_runs(id,session_id,deadline) VALUES ($1,$2,clock_timestamp()+$3::int*interval '1 second') RETURNING *`, [randomUUID(), owner.sessionId, this.config.limits.seconds])).rows[0];
      return { id: row.id, deadline: row.deadline };
    });
  }
  private capacity(tokens: bigint, cost: bigint): void {
    if (tokens > BigInt(this.config.limits.sessionTokens)) throw new ModelError('session_tokens');
    if (cost > this.config.limits.sessionPicoUsd) throw new ModelError('session_cost');
  }
  async checkpoint(owner: Identity, run: RunToken, step = false): Promise<void> {
    await this.locked(owner, run, async (client, row) => {
      this.active(row);
      const account = (await client.query('SELECT tokens,cost_pico_usd FROM model_budget_accounts WHERE session_id=$1', [owner.sessionId])).rows[0];
      this.capacity(BigInt(account.tokens), BigInt(account.cost_pico_usd));
      if (step) {
        if (BigInt(account.tokens) >= BigInt(this.config.limits.sessionTokens)) throw new ModelError('session_tokens');
        if (BigInt(account.cost_pico_usd) >= this.config.limits.sessionPicoUsd) throw new ModelError('session_cost');
        if (row.steps >= this.config.limits.steps) throw new ModelError('step_limit');
        await client.query('UPDATE model_runs SET steps=steps+1 WHERE id=$1', [run.id]);
      }
    });
  }
  async reserve(owner: Identity, run: RunToken, input: number, output: number): Promise<Reservation> {
    if (![input, output].every(n => Number.isSafeInteger(n) && n >= 0)) throw new ModelError('invalid_request');
    return this.locked(owner, run, async (client, row) => {
      this.active(row);
      const cost = BigInt(input) * this.config.inputPicoUsdPerToken + BigInt(output) * this.config.outputPicoUsdPerToken;
      const account = (await client.query('SELECT tokens,cost_pico_usd FROM model_budget_accounts WHERE session_id=$1', [owner.sessionId])).rows[0];
      this.capacity(BigInt(account.tokens) + BigInt(input) + BigInt(output), BigInt(account.cost_pico_usd) + cost);
      const id = randomUUID();
      await client.query('UPDATE model_budget_accounts SET tokens=tokens+$2,cost_pico_usd=cost_pico_usd+$3 WHERE session_id=$1', [owner.sessionId, input + output, String(cost)]);
      await client.query(`INSERT INTO model_budget_reservations(id,run_id,input_tokens,output_tokens,input_rate,output_rate,cost_pico_usd)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, run.id, input, output, String(this.config.inputPicoUsdPerToken), String(this.config.outputPicoUsdPerToken), String(cost)]);
      return { id, input, output };
    });
  }
  async settle(owner: Identity, run: RunToken, reservation: Reservation, usage: { input: number; output: number } | null): Promise<void> {
    if (usage && ![usage.input, usage.output].every(n => Number.isSafeInteger(n) && n >= 0)) throw new ModelError('invalid_request');
    // Settlement remains permitted after cancellation/deadline. It never authorizes tools or changes intents.
    await this.locked(owner, run, async (client) => {
      const row = (await client.query('SELECT * FROM model_budget_reservations WHERE id=$1 AND run_id=$2 FOR UPDATE', [reservation.id, run.id])).rows[0];
      if (!row) throw new ModelError('invalid_request');
      if (row.status === 'settled') return;
      const input = usage ? BigInt(usage.input) : BigInt(row.input_tokens);
      const output = usage ? BigInt(usage.output) : BigInt(row.output_tokens);
      const cost = input * BigInt(row.input_rate) + output * BigInt(row.output_rate);
      await client.query('UPDATE model_budget_accounts SET tokens=tokens+$2,cost_pico_usd=cost_pico_usd+$3 WHERE session_id=$1', [owner.sessionId, String(input + output - BigInt(row.input_tokens) - BigInt(row.output_tokens)), String(cost - BigInt(row.cost_pico_usd))]);
      await client.query("UPDATE model_budget_reservations SET input_tokens=$2,output_tokens=$3,cost_pico_usd=$4,status='settled' WHERE id=$1", [reservation.id, String(input), String(output), String(cost)]);
    });
  }
  async stop(owner: Identity, run: RunToken, reason: StopReason): Promise<void> {
    await this.locked(owner, run, async client => {
      await client.query("UPDATE model_runs SET status='stopped',reason=$2 WHERE id=$1 AND status='running'", [run.id, reason]);
    });
  }
  async complete(owner: Identity, run: RunToken): Promise<void> {
    await this.locked(owner, run, async (client, row) => {
      this.active(row);
      await client.query("UPDATE model_runs SET status='completed' WHERE id=$1", [run.id]);
    });
  }
}
