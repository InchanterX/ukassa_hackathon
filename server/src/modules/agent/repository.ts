import { createHash, randomUUID } from 'node:crypto';
import type { components } from '../../generated/browser-api.js';
import type { Identity } from '../../platform/security/primitives.js';
import { notFound, SecurityError } from '../../platform/security/primitives.js';
import { transaction } from '../../platform/persistence/transaction.js';
import type { SessionRepository } from '../sessions/repository.js';
import type { Message } from '../model/messages.js';
import type { ChatInput } from './input.js';
import { DialogueError, type PendingCondition } from './request.js';

type Run = components['schemas']['Run'];
export type ProductView = NonNullable<components['schemas']['OwnerMessage']['product_view']>;
export interface Reply {
  pending?: PendingCondition;
  unresolved?: { text: string; reason: string; target?: string };
  text: string; product_view?: ProductView; card?: { order_id: string; version_id: string };
}
interface Row { id: string; fingerprint: string; message_ids: string[]; status: 'running' | Run['status']; reason: string | null }
const project = (row: Row): Run => ({ id: row.id, status: row.status === 'running' ? 'unknown' : row.status,
  message_ids: row.message_ids, ...(row.reason ? { reason: row.reason } : row.status === 'running' ? { reason: 'run_in_progress' } : {}) });
/** Durable claims are never rerun after a lost response. Running claims fence new
 * turns per conversation; expired work loses authority before another turn starts.
 */
export class AgentRepository {
  constructor(readonly sessions: SessionRepository) {}
  async install(): Promise<void> {
    await transaction(this.sessions.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(1743394241)');
      await client.query(`CREATE TABLE IF NOT EXISTS agent_runs (
        id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL,
        conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        operation_key text NOT NULL, fingerprint text NOT NULL, message_ids jsonb NOT NULL,
        UNIQUE (store_id, principal_id, operation_key));
        ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'stopped';
        ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS reason text DEFAULT 'dependency_unavailable';
        ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS deadline timestamptz NOT NULL DEFAULT clock_timestamp();`);
    });
  }
  async claim(owner: Identity, input: ChatInput, seconds: number): Promise<{ run: Run; fresh: boolean; deadline?: Date }> {
    const fingerprint = createHash('sha256').update(JSON.stringify([input.conversation_id, input.text])).digest('hex');
    return transaction(this.sessions.pool, async client => {
      await this.sessions.liveGuest(client, owner, true);
      // Same principal lock orders both idempotency and conversation claims.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['agent', owner.storeId, owner.principalId])]);
      if (!(await client.query(`SELECT 1 FROM conversations WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND expires_at>clock_timestamp()`,
        [input.conversation_id, owner.storeId, owner.principalId])).rowCount) throw notFound();
      await client.query(`UPDATE agent_runs SET status='stopped',reason='time_limit'
        WHERE store_id=$1 AND principal_id=$2 AND status='running' AND deadline<=clock_timestamp()`, [owner.storeId, owner.principalId]);
      const existing = (await client.query<Row>('SELECT * FROM agent_runs WHERE store_id=$1 AND principal_id=$2 AND operation_key=$3', [owner.storeId, owner.principalId, input.operation_key])).rows[0];
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new SecurityError(409, 'idempotency_conflict');
        return { run: project(existing), fresh: false };
      }
      if ((await client.query(`SELECT 1 FROM agent_runs WHERE store_id=$1 AND principal_id=$2 AND conversation_id=$3 AND status='running'`,
        [owner.storeId, owner.principalId, input.conversation_id])).rowCount) throw new SecurityError(409, 'state_conflict');
      const id = randomUUID(), userId = randomUUID();
      await client.query(`INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ($1,$2,'user',$3,clock_timestamp())`, [userId, input.conversation_id, JSON.stringify({ text: input.text })]);
      const inserted = await client.query<{ deadline: Date }>(`INSERT INTO agent_runs(id,store_id,principal_id,conversation_id,operation_key,fingerprint,message_ids,status,reason,deadline)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'running',NULL,clock_timestamp()+$8*interval '1 second') RETURNING deadline`,
      [id, owner.storeId, owner.principalId, input.conversation_id, input.operation_key, fingerprint, JSON.stringify([userId]), seconds]);
      return { run: { id, status: 'unknown', message_ids: [userId] }, fresh: true, deadline: inserted.rows[0].deadline };
    });
  }
  async guard(owner: Identity, runId: string): Promise<void> {
    await this.sessions.liveGuest(this.sessions.pool, owner);
    if (!(await this.sessions.pool.query(`SELECT 1 FROM agent_runs a JOIN conversations c ON c.id=a.conversation_id
      WHERE a.id=$1 AND a.store_id=$2 AND a.principal_id=$3 AND a.status='running' AND a.deadline>clock_timestamp()
      AND c.expires_at>clock_timestamp()`, [runId, owner.storeId, owner.principalId])).rowCount) throw new DialogueError('time_limit');
  }
  async finish(owner: Identity, runId: string, replies: Reply[], reason?: string): Promise<Run> {
    return transaction(this.sessions.pool, async client => {
      // Keep session->run order consistent with claims.
      await this.sessions.liveGuest(client, owner, true);
      const row = (await client.query<Row & { conversation_id: string }>(`SELECT * FROM agent_runs
        WHERE id=$1 AND store_id=$2 AND principal_id=$3 FOR UPDATE`, [runId, owner.storeId, owner.principalId])).rows[0];
      if (!row) throw notFound();
      if (row.status !== 'running') return project(row);
      const ids = [...row.message_ids];
      for (const reply of replies) {
        const id = randomUUID(); ids.push(id);
        await client.query(`INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ($1,$2,'assistant',$3,clock_timestamp())`, [id, row.conversation_id, JSON.stringify(reply)]);
      }
      const updated = (await client.query<Row>(`UPDATE agent_runs SET status=$2,reason=$3,message_ids=$4 WHERE id=$1 RETURNING *`,
        [runId, reason ? 'stopped' : 'completed', reason ?? null, JSON.stringify(ids)])).rows[0];
      return project(updated);
    });
  }
  async context(owner: Identity, conversationId: string, maximumBytes: number): Promise<{ messages: Message[]; card?: Reply['card']; pending?: Reply['pending']; unresolved?: Reply['unresolved'] }> {
    await this.sessions.assertOwned(owner, 'conversation', conversationId);
    // Reject oversized histories in SQL before materializing them in the host.
    const size = (await this.sessions.pool.query<{ bytes: string }>(`SELECT COALESCE(sum(octet_length(content::text)),0)::text AS bytes
      FROM messages WHERE conversation_id=$1 AND role IN ('user','assistant')`, [conversationId])).rows[0];
    if (BigInt(size.bytes) > BigInt(maximumBytes)) throw new DialogueError('context_limit');
    const rows = (await this.sessions.pool.query<{ role: 'user' | 'assistant'; content: Reply }>(`SELECT role,content FROM messages
      WHERE conversation_id=$1 AND role IN ('user','assistant') ORDER BY created_at,id`, [conversationId])).rows;
    // Only the immediately preceding assistant turn may disambiguate a short yes.
    const previous = rows.slice(0, -1).at(-1);
    return { messages: rows.map(row => ({ role: row.role, content: row.role === 'user' ? row.content.text : JSON.stringify({ text: row.content.text,
      ...(row.content.product_view ? { product_view: row.content.product_view } : {}) }) })),
    ...(previous?.role === 'assistant' && previous.content.card ? { card: previous.content.card } : {}),
    ...(previous?.role === 'assistant' && previous.content.unresolved ? { unresolved: previous.content.unresolved } : {}),
    ...(previous?.role === 'assistant' && previous.content.pending ? { pending: previous.content.pending } : {}) };
  }
  async cart(owner: Identity, conversationId: string): Promise<components['schemas']['Cart']> {
    await this.sessions.assertOwned(owner, 'conversation', conversationId);
    const row = (await this.sessions.pool.query<{ id: string; revision: string; items: components['schemas']['CartItem'][] }>(`SELECT id,revision,items FROM carts
      WHERE conversation_id=$1 AND store_id=$2 AND principal_id=$3 ORDER BY id LIMIT 1`, [conversationId, owner.storeId, owner.principalId])).rows[0];
    if (!row) throw notFound();
    const revision = Number(row.revision);
    if (!Number.isSafeInteger(revision)) throw new DialogueError('state_conflict');
    return { ...row, revision };
  }
  async cartPolicy(owner: Identity, cartId: string) {
    await this.sessions.assertOwned(owner, 'cart', cartId);
    return (await this.sessions.pool.query<{ policy: unknown }>('SELECT policy FROM orders_cart_bindings WHERE cart_id=$1', [cartId])).rows[0]?.policy;
  }
}
