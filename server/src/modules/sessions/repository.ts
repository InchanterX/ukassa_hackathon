import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { transaction } from '../../platform/persistence/transaction.js';
import { credential, credentialHash, notFound, unauthorized, validCredential, type CredentialKind, type Identity } from '../../platform/security/primitives.js';

export type OwnedResource = 'conversation' | 'result' | 'cart' | 'order' | 'attempt' | 'refund' | 'external-order';
interface SessionRow extends QueryResultRow {
  id: string; store_id: string; principal_id: string; expires_at: Date;
}
function identity(row: SessionRow, kind: CredentialKind): Identity {
  return { kind, storeId: row.store_id, principalId: row.principal_id, sessionId: row.id, expiresAt: row.expires_at };
}
/** PostgreSQL owns credentials and principals. Opaque IDs supplied by callers never select a principal. */
export class SessionRepository {
  constructor(readonly pool: Pool, readonly storeId: string) {}

  async create(kind: 'guest' | 'operator', ttlSeconds: number, dialogueSeconds: number): Promise<{ token: string; identity: Identity }> {
    const token = credential(kind);
    const principalId = randomUUID();
    const sessionId = randomUUID();
    const table = kind === 'guest' ? 'guest_sessions' : 'operator_sessions';
    const owner = await transaction(this.pool, async client => {
      await client.query('INSERT INTO principals(id,store_id,kind) VALUES ($1,$2,$3)', [principalId, this.storeId, kind]);
      const row = (await client.query<SessionRow>(`INSERT INTO ${table}(id,store_id,principal_id,credential_hash,expires_at${kind === 'operator' ? ',role' : ''})
        VALUES ($1,$2,$3,$4,clock_timestamp()+($5::bigint*interval '1 second')${kind === 'operator' ? ",'operator'" : ''})
        RETURNING id,store_id,principal_id,expires_at`, [sessionId, this.storeId, principalId, credentialHash(token), ttlSeconds])).rows[0];
      if (kind === 'guest') await this.createDialogue(client, principalId, dialogueSeconds);
      return identity(row, kind);
    });
    return { token, identity: owner };
  }
  private async createDialogue(client: PoolClient, principalId: string, dialogueSeconds: number): Promise<void> {
    const conversationId = randomUUID();
    await client.query(`INSERT INTO conversations(id,store_id,principal_id,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+($4::bigint*interval '1 second'))`, [conversationId, this.storeId, principalId, dialogueSeconds]);
    await client.query('INSERT INTO carts(id,store_id,principal_id,conversation_id) VALUES ($1,$2,$3,$4)', [randomUUID(), this.storeId, principalId, conversationId]);
  }
  async authenticate(kind: CredentialKind, token: unknown): Promise<Identity> {
    if (!validCredential(token, kind)) throw unauthorized();
    if (kind === 'machine') {
      const row = (await this.pool.query<SessionRow & { credential_id: string }>(`SELECT s.id,s.store_id,s.principal_id,
        LEAST(s.expires_at,m.expires_at) AS expires_at,m.id AS credential_id
        FROM mcp_credentials m JOIN guest_sessions s
        ON (s.store_id,s.principal_id,s.id)=(m.store_id,m.principal_id,m.guest_session_id)
        JOIN principals p ON (p.store_id,p.id)=(s.store_id,s.principal_id)
        WHERE m.credential_hash=$1 AND m.store_id=$2 AND m.scope=ARRAY['store:buyer']::text[]
        AND p.kind='guest' AND m.revoked_at IS NULL AND s.revoked_at IS NULL
        AND m.expires_at>clock_timestamp() AND s.expires_at>clock_timestamp()`, [credentialHash(token), this.storeId])).rows[0];
      if (!row) throw unauthorized();
      return { ...identity(row, kind), credentialId: row.credential_id };
    }
    const table = kind === 'guest' ? 'guest_sessions' : 'operator_sessions';
    const row = (await this.pool.query<SessionRow>(`SELECT s.id,s.store_id,s.principal_id,s.expires_at
      FROM ${table} s JOIN principals p ON (p.store_id,p.id)=(s.store_id,s.principal_id)
      WHERE s.credential_hash=$1 AND s.store_id=$2 AND p.kind=$3
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()${kind === 'operator' ? " AND s.role='operator'" : ''}`,
    [credentialHash(token), this.storeId, kind])).rows[0];
    if (!row) throw unauthorized();
    return identity(row, kind);
  }
  async issueMachine(owner: Identity): Promise<{ token: string; expires_at: string; scope: 'store:buyer' }> {
    if (owner.kind !== 'guest' || owner.storeId !== this.storeId) throw unauthorized();
    const token = credential('machine');
    return transaction(this.pool, async client => {
      const session = await this.liveGuest(client, owner, true);
      await client.query(`INSERT INTO mcp_credentials(id,store_id,principal_id,guest_session_id,credential_hash,scope,expires_at)
        VALUES ($1,$2,$3,$4,$5,ARRAY['store:buyer'],$6)`,
      [randomUUID(), this.storeId, owner.principalId, owner.sessionId, credentialHash(token), session.expires_at]);
      return { token, expires_at: session.expires_at.toISOString(), scope: 'store:buyer' };
    });
  }
  async revoke(owner: Identity): Promise<void> {
    if (owner.storeId !== this.storeId || owner.kind === 'machine') throw unauthorized();
    await transaction(this.pool, async client => {
      const table = owner.kind === 'guest' ? 'guest_sessions' : 'operator_sessions';
      const result = await client.query(`UPDATE ${table} SET revoked_at=COALESCE(revoked_at,clock_timestamp())
        WHERE id=$1 AND store_id=$2 AND principal_id=$3`, [owner.sessionId, this.storeId, owner.principalId]);
      if (!result.rowCount) throw unauthorized();
      if (owner.kind === 'guest') await client.query(`UPDATE mcp_credentials SET revoked_at=COALESCE(revoked_at,clock_timestamp())
        WHERE guest_session_id=$1 AND store_id=$2 AND principal_id=$3`, [owner.sessionId, this.storeId, owner.principalId]);
    });
  }
  async revokeMachine(owner: Identity, credentialId: string): Promise<void> {
    if (owner.kind !== 'guest') throw unauthorized();
    await transaction(this.pool, async client => {
      await this.liveGuest(client, owner, true);
      const result = await client.query(`UPDATE mcp_credentials SET revoked_at=COALESCE(revoked_at,clock_timestamp())
        WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND guest_session_id=$4`, [credentialId, this.storeId, owner.principalId, owner.sessionId]);
      if (!result.rowCount) throw notFound();
    });
  }
  async liveGuest(client: Pool | PoolClient, owner: Identity, lock = false): Promise<SessionRow> {
    if (!['guest', 'machine'].includes(owner.kind) || owner.storeId !== this.storeId) throw unauthorized();
    const row = (await client.query<SessionRow>(`SELECT id,store_id,principal_id,expires_at FROM guest_sessions
      WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND revoked_at IS NULL AND expires_at>clock_timestamp()
      ${lock ? 'FOR UPDATE' : ''}`, [owner.sessionId, this.storeId, owner.principalId])).rows[0];
    if (!row) throw unauthorized();
    if (owner.kind === 'machine') {
      const active = await client.query(`SELECT 1 FROM mcp_credentials WHERE id=$1 AND guest_session_id=$2
        AND store_id=$3 AND principal_id=$4 AND scope=ARRAY['store:buyer']::text[]
        AND revoked_at IS NULL AND expires_at>clock_timestamp()`, [owner.credentialId, owner.sessionId, this.storeId, owner.principalId]);
      if (!active.rowCount) throw unauthorized();
    }
    return row;
  }
  async assertOwned(owner: Identity, resource: OwnedResource, id: string): Promise<void> {
    await this.liveGuest(this.pool, owner);
    const queries: Record<OwnedResource, string> = {
      conversation: 'SELECT 1 FROM conversations WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND expires_at>clock_timestamp()',
      result: `SELECT 1 FROM tool_results r JOIN conversations c ON (c.store_id,c.principal_id,c.id)=(r.store_id,r.principal_id,r.conversation_id)
        WHERE r.id=$1 AND r.store_id=$2 AND r.principal_id=$3 AND r.expires_at>clock_timestamp() AND c.expires_at>clock_timestamp()`,
      cart: `SELECT 1 FROM carts r JOIN conversations c ON (c.store_id,c.principal_id,c.id)=(r.store_id,r.principal_id,r.conversation_id)
        WHERE r.id=$1 AND r.store_id=$2 AND r.principal_id=$3 AND c.expires_at>clock_timestamp()`,
      'external-order': `SELECT 1 FROM order_versions v JOIN logical_orders o ON (o.store_id,o.id)=(v.store_id,v.logical_order_id)
        WHERE v.external_order_id=$1 AND o.store_id=$2 AND o.principal_id=$3`,
      order: 'SELECT 1 FROM logical_orders WHERE id=$1 AND store_id=$2 AND principal_id=$3',
      attempt: 'SELECT 1 FROM payment_attempts WHERE id=$1 AND store_id=$2 AND principal_id=$3',
      refund: `SELECT 1 FROM refunds r JOIN logical_orders o ON (o.store_id,o.id)=(r.store_id,r.logical_order_id)
        WHERE r.id=$1 AND o.store_id=$2 AND o.principal_id=$3`,
    };
    const query = queries[resource];
    if (!query || !(await this.pool.query(query, [id, this.storeId, owner.principalId])).rowCount) throw notFound();
  }
  /** Session TTL never shortens dialogue TTL. Sessions/principals remain technical
   * links; no financial or job table is a deletion target, regardless of config. */
  async cleanup(): Promise<void> {
    await transaction(this.pool, async client => {
      await client.query('DELETE FROM tool_results WHERE store_id=$1 AND expires_at<=clock_timestamp()', [this.storeId]);
      await client.query('DELETE FROM conversations WHERE store_id=$1 AND expires_at<=clock_timestamp()', [this.storeId]);
    });
  }
  async ensureDialogue(client: PoolClient, owner: Identity, dialogueSeconds: number): Promise<void> {
    await this.liveGuest(client, owner, true);
    const found = await client.query(`SELECT 1 FROM conversations WHERE store_id=$1 AND principal_id=$2 AND expires_at>clock_timestamp()`, [this.storeId, owner.principalId]);
    if (!found.rowCount) await this.createDialogue(client, owner.principalId, dialogueSeconds);
  }
}
