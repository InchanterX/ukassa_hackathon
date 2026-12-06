import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Product, ProductOutput, SearchInput, SearchOutput } from '../../generated/store-tools.js';
import type { Identity } from '../../platform/security/primitives.js';
import { notFound } from '../../platform/security/primitives.js';
import { transaction } from '../../platform/persistence/transaction.js';
import type { SessionRepository } from '../sessions/repository.js';
import { ExecutorError } from '../executor/errors.js';
import { canonicalPlan } from '../plan/index.js';

export interface SavedResult {
  output: SearchOutput;
  input: SearchInput;
  continuation?: { token: string; products: Product[]; offset: number; upstream?: SearchInput };
}
export interface ResultRecord { integration_version_id: string; result: SavedResult }

/** Personal, short-lived views and selected details, never a catalogue mirror. */
export class StoreRepository {
  readonly pool: Pool;
  constructor(private readonly sessions: SessionRepository, private readonly dialogueSeconds: number) {
    this.pool = sessions.pool;
  }

  async result(owner: Identity, id: string): Promise<ResultRecord> {
    await this.sessions.liveGuest(this.pool, owner);
    const row = (await this.pool.query<ResultRecord>(`SELECT r.integration_version_id,r.result FROM tool_results r
      JOIN conversations c ON (c.store_id,c.principal_id,c.id)=(r.store_id,r.principal_id,r.conversation_id)
      WHERE r.id=$1 AND r.store_id=$2 AND r.principal_id=$3
      AND r.expires_at>clock_timestamp() AND c.expires_at>clock_timestamp()`, [id, owner.storeId, owner.principalId])).rows[0];
    if (!row?.integration_version_id) throw notFound();
    return row;
  }

  async continuation(owner: Identity, input: SearchInput): Promise<{ integrationId: string; products: Product[]; offset: number; expiresAt: Date; upstream?: SearchInput }> {
    await this.sessions.liveGuest(this.pool, owner);
    const row = (await this.pool.query<ResultRecord & { expires_at: Date }>(`SELECT r.integration_version_id,r.result,r.expires_at FROM tool_results r
      JOIN conversations c ON (c.store_id,c.principal_id,c.id)=(r.store_id,r.principal_id,r.conversation_id)
      WHERE r.store_id=$1 AND r.principal_id=$2 AND r.result->'continuation'->>'token'=$3
      AND r.expires_at>clock_timestamp() AND c.expires_at>clock_timestamp()`, [owner.storeId, owner.principalId, input.cursor])).rows[0];
    if (!row?.result.continuation || !row.integration_version_id) throw notFound();
    if (row.result.input.query !== input.query || canonicalPlan(row.result.input.filters ?? {}) !== canonicalPlan(input.filters ?? {})) {
      throw new ExecutorError('invalid_request');
    }
    return { integrationId: row.integration_version_id, products: row.result.continuation.products,
      offset: row.result.continuation.offset, expiresAt: row.expires_at, upstream: row.result.continuation.upstream };
  }

  async saveResult(owner: Identity, integrationId: string, input: SearchInput, products: Product[], ttlSeconds: number, offset = 0, expiresAt?: Date, upstream?: SearchInput): Promise<SearchOutput> {
    return transaction(this.pool, async client => {
      await this.sessions.ensureDialogue(client, owner, this.dialogueSeconds);
      const conversation = (await client.query<{ id: string }>(`SELECT id FROM conversations
        WHERE store_id=$1 AND principal_id=$2 AND expires_at>clock_timestamp() ORDER BY created_at DESC,id LIMIT 1`, [owner.storeId, owner.principalId])).rows[0];
      const id = randomUUID();
      const deadline = (await client.query<{ expires_at: Date }>(`SELECT LEAST($2::timestamptz,clock_timestamp()+($1::bigint*interval '1 second')) AS expires_at`, [ttlSeconds, expiresAt ?? null])).rows[0].expires_at;
      if (!(await client.query('SELECT 1 WHERE $1::timestamptz>clock_timestamp()', [deadline])).rowCount) throw notFound();
      const next = offset + input.limit;
      const continuation = next < products.length || upstream ? { token: randomUUID(), products, offset: next, ...(upstream ? { upstream } : {}) } : undefined;
      const output: SearchOutput = {
        result_id: id, products: products.slice(offset, next), expires_at: deadline.toISOString(),
        ...(continuation ? { next_cursor: continuation.token } : {}),
      };
      const saved: SavedResult = { output, input, ...(continuation ? { continuation } : {}) };
      await client.query(`INSERT INTO tool_results(id,store_id,principal_id,conversation_id,integration_version_id,result,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, owner.storeId, owner.principalId, conversation.id, integrationId, saved, deadline]);
      return output;
    });
  }

  async knowsProduct(owner: Identity, integrationId: string, productId: string, variantId?: string): Promise<void> {
    await this.sessions.liveGuest(this.pool, owner);
    const found = await this.pool.query(`SELECT 1 FROM tool_results r
      JOIN conversations c ON (c.store_id,c.principal_id,c.id)=(r.store_id,r.principal_id,r.conversation_id)
      CROSS JOIN LATERAL jsonb_array_elements(r.result->'output'->'products') p
      WHERE r.store_id=$1 AND r.principal_id=$2 AND r.integration_version_id=$3
      AND r.expires_at>clock_timestamp() AND c.expires_at>clock_timestamp() AND p->>'product_id'=$4
      AND ($5::text IS NULL OR p->>'variant_id'=$5 OR EXISTS
        (SELECT 1 FROM jsonb_array_elements(p->'variants') v WHERE v->>'variant_id'=$5))
      UNION ALL SELECT 1 FROM selected_snapshots s
      JOIN conversations c ON (c.store_id,c.principal_id,c.id)=(s.store_id,s.principal_id,s.conversation_id)
      WHERE s.store_id=$1 AND s.principal_id=$2 AND c.expires_at>clock_timestamp()
      AND s.product_id=$4 AND (s.detail->>'integration_version_id')=$3
      AND ($5::text IS NULL OR s.variant_id=$5 OR EXISTS
        (SELECT 1 FROM jsonb_array_elements(s.detail->'product'->'variants') v WHERE v->>'variant_id'=$5)) LIMIT 1`,
    [owner.storeId, owner.principalId, integrationId, productId, variantId ?? null]);
    if (!found.rowCount) throw notFound();
  }

  async saveDetail(owner: Identity, integrationId: string, detail: ProductOutput): Promise<string> {
    return transaction(this.pool, async client => {
      await this.sessions.ensureDialogue(client, owner, this.dialogueSeconds);
      const conversation = (await client.query<{ id: string }>(`SELECT id FROM conversations
        WHERE store_id=$1 AND principal_id=$2 AND expires_at>clock_timestamp() ORDER BY created_at DESC,id LIMIT 1`, [owner.storeId, owner.principalId])).rows[0];
      const id = randomUUID();
      await client.query(`INSERT INTO selected_snapshots(id,store_id,principal_id,conversation_id,product_id,variant_id,detail)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, owner.storeId, owner.principalId, conversation.id, detail.product.product_id,
        detail.product.variant_id ?? null, { ...detail, integration_version_id: integrationId }]);
      return id;
    });
  }
}
