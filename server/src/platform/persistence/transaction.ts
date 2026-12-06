import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { DomainError } from '../../domain/errors.js';
import type { LogicalOrder, OrderContext, OwnerContext, ServiceContext } from './ports.js';

export function requireOwnerContext(ctx: OwnerContext): void {
  if (ctx?.kind !== 'owner' || typeof ctx.storeId !== 'string' || !ctx.storeId || typeof ctx.principalId !== 'string' || !ctx.principalId) throw new DomainError('not_found');
}
export function requireServiceContext(ctx: ServiceContext): void {
  if (ctx?.kind !== 'financial-worker' || typeof ctx.storeId !== 'string' || !ctx.storeId) throw new DomainError('not_found');
}

/** SQL-only callback. Never perform HTTP/MCP/model/cache I/O inside this scope.
 * Order lock MUST precede attempt, intent, reservation, refund or event locks.
 * Network work consumes committed intent/attempt/lease tokens after return.
 */
export async function transaction<T>(pool: Pool, sqlOnly: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await sqlOnly(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    const code = (error as { code?: string }).code;
    if (code === '23505') throw new DomainError('idempotency_conflict');
    if (code === '23503' || code === '23514') throw new DomainError('state_conflict');
    throw error;
  } finally { client.release(); }
}
export async function withLogicalOrder<T>(pool: Pool, ctx: OrderContext, orderId: string, sqlOnly: (client: PoolClient, order: LogicalOrder) => Promise<T>): Promise<T> {
  if (ctx?.kind === 'owner') requireOwnerContext(ctx);
  else requireServiceContext(ctx as ServiceContext);
  return transaction(pool, async client => {
    const result = await client.query<LogicalOrder & QueryResultRow>(
      `SELECT * FROM logical_orders WHERE id=$1 AND store_id=$2
       AND ($3::text IS NULL OR principal_id=$3) FOR UPDATE`,
      [orderId, ctx.storeId, ctx.kind === 'owner' ? ctx.principalId : null]);
    if (!result.rows[0]) throw new DomainError('not_found');
    return sqlOnly(client, result.rows[0]);
  });
}
export function requireRevision(order: LogicalOrder, revision: string): void {
  if (order.revision !== revision) throw new DomainError('stale_version');
}
