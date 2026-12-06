import type { Pool, PoolClient } from 'pg';
import { DomainError } from '../../domain/errors.js';
import { fingerprint } from '../../domain/fingerprint.js';
import { Money } from '../../domain/money.js';
import type { BusinessEvent, BusinessAck, RefundAck } from '../../generated/store-tools.js';
import type { Lease, ServiceContext } from '../../platform/persistence/ports.js';
import { claimJobs } from '../../platform/persistence/jobs.js';
import { requireServiceContext, withLogicalOrder } from '../../platform/persistence/transaction.js';
import { validateEventAck } from '../plan/index.js';
import { validateInput } from '../executor/runtime.js';

const conflict = (): never => { throw new DomainError('state_conflict'); };
export interface Delivery {
  event: BusinessEvent; integrationVersionId: string; reservationId: string; attempts: number;
}
export interface EnqueueInput {
  eventId: string; logicalOrderId: string; paymentAttemptId: string; refundId?: string;
  providerOccurredAt?: Date;
}

/** SQL-only: call INSIDE the financial owner's transaction, alongside verified
 * success + paid_version (or refund success). Never commit success then enqueue.
 * Locks logical order before children. Duplicate identity/payload is a no-op;
 * a changed event ID, Money, timestamp or source is an idempotency conflict.
 */
export async function enqueueEvent(client: PoolClient, ctx: ServiceContext, input: EnqueueInput): Promise<BusinessEvent> {
  requireServiceContext(ctx);
  if (!input.eventId || input.providerOccurredAt && !Number.isFinite(input.providerOccurredAt.getTime())) conflict();
  const order = (await client.query('SELECT * FROM logical_orders WHERE id=$1 AND store_id=$2 FOR UPDATE', [input.logicalOrderId, ctx.storeId])).rows[0];
  if (!order) throw new DomainError('not_found');
  const payment = (await client.query('SELECT * FROM payment_attempts WHERE id=$1 AND logical_order_id=$2 FOR UPDATE', [input.paymentAttemptId, order.id])).rows[0];
  if (!payment || payment.status !== 'succeeded' || payment.order_version_id !== order.paid_version_id) conflict();
  const version = (await client.query('SELECT * FROM order_versions WHERE id=$1 AND logical_order_id=$2', [payment.order_version_id, order.id])).rows[0];
  const refund = input.refundId === undefined ? undefined : (await client.query('SELECT * FROM refunds WHERE id=$1 AND payment_attempt_id=$2 AND logical_order_id=$3 FOR UPDATE', [input.refundId, payment.id, order.id])).rows[0];
  if (!version || input.refundId !== undefined && (!refund || refund.status !== 'succeeded')) conflict();
  const time = input.providerOccurredAt ?? refund?.provider_occurred_at;
  const event: BusinessEvent = { event_id: input.eventId, type: refund ? 'refund.succeeded' : 'payment.succeeded',
    local_order_id: order.id, logical_order_id: order.id, order_version_id: version.id,
    external_order_id: version.external_order_id, payment_id: payment.provider_payment_id,
    ...(refund ? { refund_id: refund.provider_refund_id } : {}),
    amount: Money.fromMinor(refund?.amount_minor ?? payment.expected_minor, payment.currency).toJSON(),
    ...(time ? { occurred_at: time.toISOString() } : {}),
  };
  validateInput('deliver_event', event);
  await client.query(`INSERT INTO outbox(event_id,logical_order_id,order_version_id,payment_attempt_id,refund_id,type,payload,payload_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
  [event.event_id, order.id, version.id, payment.id, refund?.id ?? null, event.type, JSON.stringify(event), fingerprint(event)]);
  const saved = (await client.query(`SELECT * FROM outbox WHERE payment_attempt_id=$1 AND type=$2
    AND refund_id IS NOT DISTINCT FROM $3`, [payment.id, event.type, refund?.id ?? null])).rows[0];
  if (!saved || saved.event_id !== event.event_id || saved.payload_hash !== fingerprint(event) || fingerprint(saved.payload) !== fingerprint(event)) throw new DomainError('idempotency_conflict');
  return saved.payload;
}

/** Store-scoped service port. Guest credentials, dialogue and Redis are absent. */
export class OutboxRepository {
  constructor(readonly pool: Pool) {}
  claim(ctx: ServiceContext, limit: number, leaseMs: number): Promise<Lease[]> {
    return claimJobs(this.pool, ctx, 'outbox', limit, leaseMs);
  }
  private async locked(client: PoolClient, lease: Lease) {
    const row = (await client.query(`SELECT * FROM outbox WHERE event_id=$1 AND logical_order_id=$2
      AND status='processing' AND lease_token=$3 AND lease_until>clock_timestamp() FOR UPDATE`, [lease.id, lease.logicalOrderId, lease.leaseToken])).rows[0];
    if (!row) conflict();
    return row;
  }
  private async snapshot(client: PoolClient, order: { id: string; paid_version_id: string | null }, row: any): Promise<Delivery> {
    const event = row.payload as BusinessEvent;
    validateInput('deliver_event', event);
    if (fingerprint(event) !== row.payload_hash || event.event_id !== row.event_id || event.type !== row.type
      || event.logical_order_id !== order.id || event.local_order_id !== order.id
      || event.order_version_id !== row.order_version_id || order.paid_version_id !== row.order_version_id) conflict();
    const source = (await client.query(`SELECT v.integration_version_id,v.external_order_id,v.reservation_id,
      r.reservation_id AS actual_reservation_id,p.provider_payment_id,p.expected_minor,p.currency,p.status AS payment_status,
      f.provider_refund_id,f.amount_minor AS refund_minor,f.status AS refund_status
      FROM order_versions v JOIN reservations r ON (r.logical_order_id,r.order_version_id)=(v.logical_order_id,v.id)
      JOIN payment_attempts p ON p.logical_order_id=v.logical_order_id AND p.order_version_id=v.id AND p.id=$3
      LEFT JOIN refunds f ON f.id=$4 AND f.payment_attempt_id=p.id AND f.logical_order_id=v.logical_order_id
      WHERE v.logical_order_id=$1 AND v.id=$2`, [order.id, row.order_version_id, row.payment_attempt_id, row.refund_id])).rows[0];
    if (!source || source.payment_status !== 'succeeded' || source.provider_payment_id !== event.payment_id
      || source.external_order_id !== event.external_order_id || source.reservation_id !== source.actual_reservation_id
      || source.currency !== event.amount.currency || event.amount.minor !== (row.type === 'refund.succeeded' ? source.refund_minor : source.expected_minor)
      || row.type === 'refund.succeeded' && (source.refund_status !== 'succeeded' || source.provider_refund_id !== event.refund_id)
      || row.type === 'payment.succeeded' && event.refund_id !== undefined) conflict();
    return { event, integrationVersionId: source.integration_version_id, reservationId: source.reservation_id, attempts: row.attempts };
  }
  async prepare(ctx: ServiceContext, lease: Lease): Promise<Delivery> {
    requireServiceContext(ctx);
    return withLogicalOrder(this.pool, ctx, lease.logicalOrderId, async (client, order) => this.snapshot(client, order, await this.locked(client, lease)));
  }
  async acknowledge(ctx: ServiceContext, lease: Lease, supplied: unknown): Promise<void> {
    requireServiceContext(ctx);
    const ack = structuredClone(supplied);
    await withLogicalOrder(this.pool, ctx, lease.logicalOrderId, async (client, order) => {
      const row = await this.locked(client, lease);
      const { event } = await this.snapshot(client, order, row);
      if (!validateEventAck(event, ack)) conflict();
      const typed = ack as BusinessAck | RefundAck;
      if (event.type === 'payment.succeeded') {
        const paymentAck = typed as BusinessAck;
        if (paymentAck.fulfillment_outcome === 'cannot_fulfill' && !paymentAck.reason?.trim()) conflict();
        const updated = await client.query(`UPDATE reservations SET status=$3,updated_at=clock_timestamp()
          WHERE logical_order_id=$1 AND order_version_id=$2`, [order.id, event.order_version_id, paymentAck.reservation_status]);
        if (updated.rowCount !== 1) conflict();
        await client.query('UPDATE logical_orders SET status=$2 WHERE id=$1', [order.id,
          paymentAck.fulfillment_outcome === 'fulfilled' ? 'paid_confirmed' : 'requires_review']);
      }
      const paymentAck = event.type === 'payment.succeeded' ? typed as BusinessAck : undefined;
      // Recheck the deadline at the final write too: waiting on another SQL lock
      // must not let an expired worker apply a decision. A failure rolls back all.
      const updated = await client.query(`UPDATE outbox SET status='delivered',lease_until=NULL,ack=$4,
        fulfillment_outcome=$5,reason=$6,last_error=NULL WHERE event_id=$1 AND lease_token=$2
        AND logical_order_id=$3 AND status='processing' AND lease_until>clock_timestamp()`,
      [lease.id, lease.leaseToken, order.id, JSON.stringify(typed), paymentAck?.fulfillment_outcome ?? null, paymentAck?.reason ?? null]);
      if (updated.rowCount !== 1) conflict();
    });
  }
  async retry(ctx: ServiceContext, lease: Lease, delayMs: number, code: string): Promise<void> {
    requireServiceContext(ctx);
    if (!Number.isSafeInteger(delayMs) || delayMs < 1 || !/^[a-z][a-z0-9_]{0,63}$/.test(code)) throw new TypeError('Invalid retry policy');
    await withLogicalOrder(this.pool, ctx, lease.logicalOrderId, async client => {
      await this.locked(client, lease);
      const updated = await client.query(`UPDATE outbox SET status='needs_retry',lease_until=NULL,
        next_at=clock_timestamp()+($3::bigint*interval '1 millisecond'),last_error=$4
        WHERE event_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`, [lease.id, lease.leaseToken, delayMs, code]);
      if (updated.rowCount !== 1) conflict();
    });
  }
}
