import type { Pool, PoolClient } from 'pg';
import { DomainError } from '../../domain/errors.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { JobTable, Lease, PaymentAck, RefundAck, ServiceContext } from './ports.js';
import { requireServiceContext, transaction, withLogicalOrder } from './transaction.js';

function tableSpec(table: JobTable): { table: string; key: string } {
  // Runtime allowlist as well as a TS union: no caller-controlled SQL identifiers.
  if (table === 'outbox') return { table: 'outbox', key: 'event_id' };
  if (table === 'reconciliation_jobs') return { table: 'reconciliation_jobs', key: 'id' };
  throw new TypeError('Invalid job table');
}
const due = `(j.status IN ('pending','needs_retry') AND j.next_at<=clock_timestamp()
  OR j.status='processing' AND j.lease_until<=clock_timestamp())`;
/** Claims lock logical orders first, then children, including expired processing leases.
 * Return only after COMMIT; provider/store I/O is outside this function.
 */
export async function claimJobs(pool: Pool, ctx: ServiceContext, table: JobTable, limit: number, leaseMs: number): Promise<Lease[]> {
  requireServiceContext(ctx);
  const spec = tableSpec(table);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 3600000) throw new TypeError('Invalid lease bounds');
  return transaction(pool, async client => {
    const orders = await client.query<{id: string}>(`SELECT o.id FROM logical_orders o WHERE o.store_id=$1
      AND EXISTS (SELECT 1 FROM ${spec.table} j WHERE j.logical_order_id=o.id AND ${due})
      ORDER BY o.id LIMIT $2 FOR UPDATE OF o SKIP LOCKED`, [ctx.storeId, limit]);
    const leases: Lease[] = [];
    for (const order of orders.rows) {
      if (leases.length === limit) break;
      const rows = await client.query(`WITH selected AS (
        SELECT j.${spec.key} FROM ${spec.table} j WHERE j.logical_order_id=$1 AND ${due}
        ORDER BY j.next_at,j.${spec.key} LIMIT $2 FOR UPDATE SKIP LOCKED
      ) UPDATE ${spec.table} j SET status='processing',attempts=attempts+1,lease_token=lease_token+1,
        lease_until=clock_timestamp()+($3::bigint*interval '1 millisecond')
        FROM selected s WHERE j.${spec.key}=s.${spec.key} RETURNING j.*`, [order.id, limit-leases.length, leaseMs]);
      for (const row of rows.rows) leases.push({ id: row[spec.key], logicalOrderId: row.logical_order_id,
        leaseToken: row.lease_token, leaseUntil: row.lease_until,
        payload: table === 'outbox' ? row.payload : { attemptId: row.payment_attempt_id, refundId: row.refund_id, kind: row.kind },
        ...(table === 'outbox' ? { type: row.type } : {}) });
    }
    return leases;
  });
}
async function lockedLease(client: PoolClient, table: JobTable, lease: Lease) {
  const spec = tableSpec(table);
  const row = (await client.query(`SELECT * FROM ${spec.table} WHERE ${spec.key}=$1 AND logical_order_id=$2
    AND status='processing' AND lease_token=$3 AND lease_until>clock_timestamp() FOR UPDATE`, [lease.id, lease.logicalOrderId, lease.leaseToken])).rows[0];
  if (!row) throw new DomainError('state_conflict');
  return row;
}
export async function retryJob(pool: Pool, ctx: ServiceContext, table: JobTable, lease: Lease, nextAt: Date, code: string): Promise<void> {
  requireServiceContext(ctx);
  const spec = tableSpec(table);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(code) || !Number.isFinite(nextAt.getTime())) throw new TypeError('Expected safe error code and retry date');
  await withLogicalOrder(pool, ctx, lease.logicalOrderId, async client => {
    await lockedLease(client, table, lease);
    await client.query(`UPDATE ${spec.table} SET status='needs_retry',lease_until=NULL,next_at=$2,last_error=$3 WHERE ${spec.key}=$1`, [lease.id, nextAt, code]);
  });
}
export async function acknowledgeEvent(pool: Pool, ctx: ServiceContext, lease: Lease, ack: PaymentAck | RefundAck): Promise<void> {
  requireServiceContext(ctx);
  await withLogicalOrder(pool, ctx, lease.logicalOrderId, async (client, order) => {
    const row = await lockedLease(client, 'outbox', lease);
    if (ack.event_id !== row.event_id || !['processed','already_processed'].includes(ack.result)
      || fingerprint(row.payload) !== row.payload_hash || row.payload.order_version_id !== row.order_version_id
      || order.paid_version_id !== row.order_version_id) throw new DomainError('state_conflict');
    if (row.type === 'payment.succeeded') {
      if (!('fulfillment_outcome' in ack)) throw new DomainError('state_conflict');
      const fulfilled = ack.fulfillment_outcome === 'fulfilled' && ack.reservation_status === 'committed';
      const refused = ack.fulfillment_outcome === 'cannot_fulfill' && ['released','expired'].includes(ack.reservation_status)
        && typeof ack.reason === 'string' && ack.reason.trim().length > 0;
      if (!fulfilled && !refused) throw new DomainError('state_conflict');
      await client.query('UPDATE reservations SET status=$3,updated_at=clock_timestamp() WHERE logical_order_id=$1 AND order_version_id=$2', [order.id, row.order_version_id, ack.reservation_status]);
      await client.query('UPDATE logical_orders SET status=$2 WHERE id=$1', [order.id, fulfilled ? 'paid_confirmed' : 'requires_review']);
      await client.query('UPDATE outbox SET fulfillment_outcome=$2,reason=$3 WHERE event_id=$1', [row.event_id, ack.fulfillment_outcome, ack.reason ?? null]);
    } else if ('fulfillment_outcome' in ack || 'reservation_status' in ack) throw new DomainError('state_conflict');
    await client.query("UPDATE outbox SET status='delivered',lease_until=NULL,ack=$2,last_error=NULL WHERE event_id=$1", [lease.id, JSON.stringify(ack)]);
  });
}
export async function finishReconciliationJob(pool: Pool, ctx: ServiceContext, lease: Lease, result: unknown): Promise<void> {
  requireServiceContext(ctx);
  await withLogicalOrder(pool, ctx, lease.logicalOrderId, async client => {
    await lockedLease(client, 'reconciliation_jobs', lease);
    await client.query("UPDATE reconciliation_jobs SET status='delivered',lease_until=NULL,result=$2,last_error=NULL WHERE id=$1", [lease.id, JSON.stringify(result)]);
  });
}
/** Caller persists this delay as next_at; no unbounded retry count or deletion TTL. */
export function retryDelayMs(attempts: number, baseMs: number, capMs: number, random: () => number = Math.random): number {
  if (![attempts,baseMs,capMs].every(Number.isSafeInteger) || attempts < 0 || baseMs < 1 || capMs < baseMs) throw new TypeError('Invalid retry policy');
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.min(attempts, 53));
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) throw new TypeError('Invalid jitter sample');
  return Math.floor(ceiling / 2 + sample * ceiling / 2);
}
