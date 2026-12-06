import type { Pool, PoolClient } from 'pg';
import type { components } from '../../generated/browser-api.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { transaction } from '../../platform/persistence/transaction.js';
import { canonicalPlan, sha256, type OperationName, type Plan, type ValidationReport } from '../plan/index.js';
import { affectedOperations, type Snapshot, type Sources } from './sources.js';
// Browser generator currently treats external-schema $defs as a value property.
// The authoritative DSL type correctly describes the runtime plan.
export type Candidate = Omit<components['schemas']['Candidate'], 'plan'> & { plan?: Plan };
export type Activation = components['schemas']['Activation'];
export interface SourceState { config: Sources; revision: string; openapi: Buffer | null; docs: Buffer | null }
export interface SavedValidation { source_revision: string; policy_digest: string; report: ValidationReport; activated_at: Date | null }
export const conflict = () => new SecurityError(409, 'stale_version');
const missing = () => new SecurityError(404, 'not_found');
export const names: OperationName[] = ['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order', 'deliver_event', 'price_history'];

/** Owns source/validation revisions. All writes serialize on the store's source row;
 * model/HTTP/validation work happens before these SQL-only transactions. */
export class IntegrationRepository {
  constructor(readonly pool: Pool, readonly storeId: string) {}
  async install(): Promise<void> {
    await transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(1743394241)');
      await client.query(`CREATE TABLE IF NOT EXISTS integration_sources (
        store_id text PRIMARY KEY, config jsonb NOT NULL, revision bigint NOT NULL DEFAULT 1,
        openapi bytea, docs bytea);
        CREATE TABLE IF NOT EXISTS integration_validation (
        version_id text PRIMARY KEY REFERENCES integration_versions(id), source_revision bigint NOT NULL,
        policy_digest text NOT NULL, report jsonb NOT NULL);
        ALTER TABLE integration_validation ADD COLUMN IF NOT EXISTS activated_at timestamptz;
        UPDATE integration_validation m SET activated_at=now() FROM integration_versions v
          WHERE m.version_id=v.id AND v.status='active' AND m.activated_at IS NULL;
        ALTER TABLE integration_versions DROP CONSTRAINT IF EXISTS integration_versions_store_id_plan_digest_key;
        CREATE INDEX IF NOT EXISTS integration_plan_lookup ON integration_versions(store_id,plan_digest)`);
    });
  }
  async source(): Promise<SourceState> {
    const row = (await this.pool.query<SourceState>('SELECT config,revision,openapi,docs FROM integration_sources WHERE store_id=$1', [this.storeId])).rows[0];
    if (!row) throw new SecurityError(409, 'sources_required');
    return row;
  }
  private async locked(client: PoolClient): Promise<SourceState> {
    const row = (await client.query<SourceState>('SELECT config,revision,openapi,docs FROM integration_sources WHERE store_id=$1 FOR UPDATE', [this.storeId])).rows[0];
    if (!row) throw conflict();
    return row;
  }
  async configure(config: Sources): Promise<void> {
    await transaction(this.pool, async client => {
      // Concurrent first configuration is also serialized by the unique store key.
      await client.query(`INSERT INTO integration_sources(store_id,config) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [this.storeId, config]);
      const state = await this.locked(client);
      if (canonicalPlan(state.config) === canonicalPlan(config)) return;
      await client.query('UPDATE integration_sources SET config=$2,revision=revision+1 WHERE store_id=$1', [this.storeId, config]);
      const versions = (await client.query('SELECT id FROM integration_versions WHERE store_id=$1', [this.storeId])).rows;
      for (const version of versions) await this.suspend(client, version.id, names, 'source_configuration_changed');
    });
  }
  async observe(expected: SourceState, snapshot: Snapshot): Promise<SourceState> {
    return transaction(this.pool, async client => {
      const state = await this.locked(client);
      if (state.revision !== expected.revision) throw conflict();
      if (state.openapi?.equals(snapshot.openapi) && state.docs?.equals(snapshot.docs)) return state;
      if (state.openapi && state.docs) {
        // Invalid JSON candidates remain reportable, but have no supported capabilities to inspect.
        const versions = (await client.query(`SELECT v.id,v.plan FROM integration_versions v
          JOIN integration_validation m ON m.version_id=v.id WHERE v.store_id=$1 AND m.report->>'valid'='true'`, [this.storeId])).rows;
        for (const version of versions) await this.suspend(client, version.id,
          affectedOperations(version.plan as Plan, { openapi: state.openapi, docs: state.docs }, snapshot), 'source_drift');
      }
      return (await client.query<SourceState>(`UPDATE integration_sources SET openapi=$2,docs=$3,revision=revision+1
        WHERE store_id=$1 RETURNING config,revision,openapi,docs`, [this.storeId, snapshot.openapi, snapshot.docs])).rows[0];
    });
  }
  async save(id: string, state: SourceState, raw: unknown, report: ValidationReport, policyDigest: string, apiVersion?: string): Promise<Candidate> {
    await transaction(this.pool, async client => {
      if ((await this.locked(client)).revision !== state.revision) throw conflict();
      const planDigest = report.plan_digest ?? sha256(canonicalPlan(raw));
      await client.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status,validated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'candidate',CASE WHEN $8 THEN now() END)`,
      [id, this.storeId, state.config.openapi_url, sha256(state.openapi!), apiVersion ?? '', JSON.stringify(raw), planDigest, report.valid]);
      await client.query(`INSERT INTO integration_validation(version_id,source_revision,policy_digest,report) VALUES ($1,$2,$3,$4)`, [id, state.revision, policyDigest, report]);
      for (const name of names) {
        const capability = report.capabilities[name];
        await client.query(`INSERT INTO integration_capabilities(integration_version_id,capability,status,reason,dependencies)
          VALUES ($1,$2,$3,$4,$5)`, [id, name, capability?.enabled ? 'supported' : 'unsupported', capability?.enabled ? null : 'not_validated_or_unsupported', capability?.depends_on ?? []]);
      }
    });
    return this.get(id);
  }
  async validation(id: string): Promise<SavedValidation> {
    const row = (await this.pool.query<SavedValidation>(`SELECT m.source_revision,m.policy_digest,m.report,m.activated_at FROM integration_validation m
      JOIN integration_versions v ON v.id=m.version_id WHERE v.id=$1 AND v.store_id=$2`, [id, this.storeId])).rows[0];
    if (!row) throw missing();
    return row;
  }
  async get(id: string, client: Pick<Pool, 'query'> | PoolClient = this.pool): Promise<Candidate> {
    const row = (await client.query(`SELECT v.*,m.report FROM integration_versions v JOIN integration_validation m ON m.version_id=v.id
      WHERE v.id=$1 AND v.store_id=$2`, [id, this.storeId])).rows[0];
    if (!row) throw missing();
    const capabilities = (await client.query(`SELECT capability AS name,status,reason,dependencies AS depends_on FROM integration_capabilities
      WHERE integration_version_id=$1 ORDER BY capability`, [id])).rows;
    const report = row.report as ValidationReport;
    return { version_id: id, state: row.status, openapi_hash: row.source_checksum, plan_digest: row.plan_digest,
      ...(row.api_version ? { api_version: row.api_version } : {}),
      ...(report.canonical_plan ? { plan: JSON.parse(report.canonical_plan) as Plan } : {}),
      capabilities: capabilities.map(c => ({ name: c.name, status: c.status === 'supported' ? 'healthy' : c.status, depends_on: c.depends_on, ...(c.reason ? { reason: c.reason } : {}) })),
      diagnostics: report.diagnostics.map(d => ({ code: d.code, message: d.message, field: d.field, ...(d.step ? { step_id: d.step } : {}), severity: 'error' as const })),
    };
  }
  async list(): Promise<{ versions: Candidate[]; active_version_id?: string }> {
    return transaction(this.pool, async client => {
      // Lock when configured; a new installation has an empty version list.
      await client.query('SELECT 1 FROM integration_sources WHERE store_id=$1 FOR UPDATE', [this.storeId]);
      const ids = (await client.query('SELECT id,status FROM integration_versions WHERE store_id=$1 ORDER BY created_at,id', [this.storeId])).rows;
      const versions = [];
      for (const { id } of ids) versions.push(await this.get(id, client));
      const active = ids.find(row => row.status === 'active');
      return { versions, ...(active ? { active_version_id: active.id } : {}) };
    });
  }
  async activate(tuple: Activation, state: SourceState, policyDigest: string, fresh: ValidationReport): Promise<Candidate> {
    return transaction(this.pool, async client => {
      const current = await this.locked(client);
      const candidate = await this.get(tuple.version_id, client);
      const saved = (await client.query<SavedValidation>('SELECT * FROM integration_validation WHERE version_id=$1', [tuple.version_id])).rows[0];
      if (candidate.state !== 'candidate' || !fresh.valid || !saved.report.valid || saved.source_revision !== current.revision
        || state.revision !== current.revision || saved.policy_digest !== policyDigest
        || tuple.openapi_hash !== candidate.openapi_hash || tuple.plan_digest !== candidate.plan_digest
        || fresh.openapi_sha256 !== tuple.openapi_hash || fresh.plan_digest !== tuple.plan_digest) throw conflict();
      // Demotion retains immutable plans and every old order's FK; no order rows are updated.
      await client.query("UPDATE integration_versions SET status='candidate' WHERE store_id=$1 AND status='active'", [this.storeId]);
      await client.query("UPDATE integration_versions SET status='active',validated_at=now() WHERE id=$1 AND store_id=$2", [tuple.version_id, this.storeId]);
      await client.query('UPDATE integration_validation SET activated_at=COALESCE(activated_at,now()) WHERE version_id=$1', [tuple.version_id]);
      return this.get(tuple.version_id, client);
    });
  }
  async reject(id: string): Promise<Candidate> {
    return transaction(this.pool, async client => {
      await this.locked(client);
      if ((await this.get(id, client)).state !== 'candidate') throw conflict();
      await client.query("UPDATE integration_versions SET status='rejected' WHERE id=$1 AND store_id=$2", [id, this.storeId]);
      return this.get(id, client);
    });
  }
  /** Executor response failures invalidate pending confirmations too. Recovery never auto-enables a capability. */
  async drift(id: string, affected: OperationName[]): Promise<void> {
    await transaction(this.pool, async client => {
      await this.locked(client);
      await this.get(id, client);
      await this.suspend(client, id, affected, 'response_drift');
      await client.query('UPDATE integration_sources SET revision=revision+1 WHERE store_id=$1', [this.storeId]);
    });
  }
  private async suspend(client: PoolClient, id: string, affected: OperationName[], reason: string): Promise<void> {
    await client.query(`WITH RECURSIVE affected(capability) AS (
      SELECT capability FROM integration_capabilities WHERE integration_version_id=$1 AND capability=ANY($2::text[])
      UNION SELECT c.capability FROM integration_capabilities c JOIN affected a ON a.capability=ANY(c.dependencies)
      WHERE c.integration_version_id=$1)
      UPDATE integration_capabilities SET status='suspended',reason=$3 WHERE integration_version_id=$1
      AND status<>'unsupported' AND capability IN (SELECT capability FROM affected)`, [id, affected, reason]);
  }
}
