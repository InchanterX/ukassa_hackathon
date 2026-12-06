import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { DomainError } from '../../domain/errors.js';
import { externalId, checkOrderMoney, Money } from '../../domain/money.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { Attempt, AttemptInput, Intent, IntentInput, IntentStep, IntentToken, LogicalOrder, OrderContext, OwnerContext, PersistencePort, VersionInput, VerifiedIntentResolution, VerifiedPayment, VerifiedRefund, JobTable, ServiceContext, Lease, PaymentAck, RefundAck } from './ports.js';
import { requireOwnerContext, requireServiceContext, requireRevision, transaction, withLogicalOrder } from './transaction.js';
import { claimJobs, retryJob, acknowledgeEvent, finishReconciliationJob } from './jobs.js';

interface VersionRow {
  id: string; logical_order_id: string; external_order_id: string; total_minor: string; currency: string;
  fingerprint: string; reservation_id: string; reservation_expires_at: Date;
}
async function versionRow(client: PoolClient, orderId: string, versionId: string): Promise<VersionRow> {
  const row = (await client.query<VersionRow>('SELECT * FROM order_versions WHERE logical_order_id=$1 AND id=$2', [orderId, versionId])).rows[0];
  if (!row) throw new DomainError('not_found');
  return row;
}
async function attemptRow(client: PoolClient, orderId: string, id: string): Promise<Attempt> {
  const row = (await client.query<Attempt>('SELECT * FROM payment_attempts WHERE logical_order_id=$1 AND id=$2 FOR UPDATE', [orderId, id])).rows[0];
  if (!row) throw new DomainError('not_found');
  return row;
}
async function fencedIntentRow(client: PoolClient, orderId: string, token: IntentToken): Promise<Intent> {
  const row = (await client.query<Intent>('SELECT * FROM operation_intents WHERE logical_order_id=$1 AND id=$2 FOR UPDATE', [orderId, token.id])).rows[0];
  if (!row) throw new DomainError('not_found');
  if (row.fence !== token.fence || row.revision !== token.revision || ['completed','failed'].includes(row.status)) throw new DomainError('stale_version');
  return row;
}
async function intentRow(client: PoolClient, order: LogicalOrder, token: IntentToken): Promise<Intent> {
  const row = await fencedIntentRow(client, order.id, token);
  requireRevision(order, token.revision);
  return row;
}
async function writeStep(client: PoolClient, orderId: string, intentId: string, step: IntentStep): Promise<void> {
  const previous = (await client.query('SELECT * FROM operation_steps WHERE intent_id=$1 AND step_id=$2 FOR UPDATE', [intentId, step.stepId])).rows[0];
  if (previous) {
    if (previous.derived_key !== step.derivedKey || previous.args_fingerprint !== step.argsFingerprint) throw new DomainError('idempotency_conflict');
    if (previous.status === 'completed' || previous.status === 'failed') {
      if (previous.status !== step.status || fingerprint(previous.result) !== fingerprint(step.result)) throw new DomainError('state_conflict');
      return;
    }
    await client.query('UPDATE operation_steps SET status=$2,result=$3 WHERE id=$1', [previous.id, step.status, JSON.stringify(step.result)]);
  } else {
    await client.query(`INSERT INTO operation_steps(id,logical_order_id,intent_id,step_id,derived_key,args_fingerprint,status,result)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [step.id, orderId, intentId, step.stepId, step.derivedKey, step.argsFingerprint, step.status, JSON.stringify(step.result)]);
  }
}
async function barrier(client: PoolClient, orderId: string, versionId?: string): Promise<void> {
  const row = await client.query(`SELECT 1 FROM payment_attempts WHERE logical_order_id=$1
    AND status IN ('created','pending','unknown','succeeded') AND ($2::text IS NULL OR order_version_id=$2)`, [orderId, versionId ?? null]);
  if (row.rowCount) throw new DomainError('state_conflict');
}
/** Server-side persistence only. Provider authenticity/revalidation belongs to its adapter.
 * All methods commit before returning work to a network caller. inserted=false NEVER
 * authorizes another send; reconcile unless the provider's safe replay was proven.
 */
export class PostgresPersistence implements PersistencePort {
  constructor(private readonly pool: Pool) {}
  async createOrder(ctx: OwnerContext, orderId: string, conversationId?: string): Promise<LogicalOrder> {
    requireOwnerContext(ctx);
    return transaction(this.pool, async client => (await client.query<LogicalOrder>(
      'INSERT INTO logical_orders(id,store_id,principal_id,conversation_id) VALUES ($1,$2,$3,$4) RETURNING *',
      [orderId, ctx.storeId, ctx.principalId, conversationId ?? null])).rows[0]);
  }
  async readOrder(ctx: OwnerContext, orderId: string): Promise<LogicalOrder> {
    requireOwnerContext(ctx);
    const row = (await this.pool.query<LogicalOrder>('SELECT * FROM logical_orders WHERE id=$1 AND store_id=$2 AND principal_id=$3', [orderId, ctx.storeId, ctx.principalId])).rows[0];
    if (!row) throw new DomainError('not_found');
    return row;
  }
  async saveVersion(ctx: OwnerContext, orderId: string, revision: string, v: VersionInput): Promise<LogicalOrder> {
    requireOwnerContext(ctx);
    const amount = checkOrderMoney(v.lines, v.total, v.charges);
    externalId(v.externalOrderId); externalId(v.reservationId);
    return withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      requireRevision(order, revision);
      await client.query(`INSERT INTO order_versions(id,logical_order_id,store_id,external_order_id,integration_version_id,
        lines,fulfillment,total_minor,currency,charges,store_version,reservation_id,reservation_expires_at,fingerprint)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [v.id, orderId, ctx.storeId, v.externalOrderId, v.integrationVersionId, JSON.stringify(v.lines), JSON.stringify(v.fulfillment),
        amount.minor.toString(), amount.currency, v.charges === undefined ? null : JSON.stringify(v.charges), v.storeVersion ?? null, v.reservationId, v.reservationExpiresAt, v.fingerprint]);
      await client.query('INSERT INTO reservations(logical_order_id,order_version_id,reservation_id,expires_at) VALUES ($1,$2,$3,$4)', [orderId, v.id, v.reservationId, v.reservationExpiresAt]);
      return (await client.query<LogicalOrder>(`UPDATE logical_orders SET current_version_id=$2,revision=revision+1,
        status=CASE WHEN paid_version_id IS NULL THEN 'awaiting_confirmation'::order_state ELSE status END WHERE id=$1 RETURNING *`, [orderId, v.id])).rows[0];
    });
  }
  async confirmVersion(ctx: OwnerContext, orderId: string, revision: string, versionId: string, digest: string): Promise<void> {
    requireOwnerContext(ctx);
    await withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      requireRevision(order, revision);
      const version = await versionRow(client, orderId, versionId);
      if (order.current_version_id !== versionId || version.fingerprint !== digest) throw new DomainError('stale_version');
      await client.query(`INSERT INTO consents(id,logical_order_id,order_version_id,store_id,principal_id,fingerprint)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (logical_order_id,order_version_id) DO NOTHING`, [randomUUID(), orderId, versionId, ctx.storeId, ctx.principalId, digest]);
      await client.query(`UPDATE logical_orders SET status=CASE WHEN paid_version_id IS NULL THEN 'awaiting_payment'::order_state ELSE status END WHERE id=$1`, [orderId]);
    });
  }
  async beginAttempt(ctx: OwnerContext, orderId: string, input: AttemptInput): Promise<{ attempt: Attempt; inserted: boolean }> {
    requireOwnerContext(ctx);
    const amount = Money.fromJSON(input.total);
    if (!Number.isSafeInteger(input.minimumReserveMs) || input.minimumReserveMs < 0) throw new DomainError('reservation_invalid');
    return withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      const previous = (await client.query<Attempt>('SELECT * FROM payment_attempts WHERE store_id=$1 AND provider=$2 AND operation_key=$3', [ctx.storeId, input.provider, input.operationKey])).rows[0];
      if (previous) {
        if (previous.logical_order_id !== orderId || previous.order_version_id !== input.versionId || previous.args_fingerprint !== input.argsFingerprint
            || previous.correlation !== input.correlation || !amount.equals(Money.fromMinor(previous.expected_minor, previous.currency))) throw new DomainError('idempotency_conflict');
        return { attempt: previous, inserted: false };
      }
      requireRevision(order, input.revision);
      if (order.current_version_id !== input.versionId) throw new DomainError('stale_version');
      const version = await versionRow(client, orderId, input.versionId);
      if (version.fingerprint !== input.fingerprint || !amount.equals(Money.fromMinor(version.total_minor, version.currency))) throw new DomainError('stale_version');
      const consent = await client.query('SELECT 1 FROM consents WHERE logical_order_id=$1 AND order_version_id=$2 AND fingerprint=$3', [orderId, input.versionId, input.fingerprint]);
      if (!consent.rowCount) throw new DomainError('confirmation_required');
      await barrier(client, orderId);
      // Cancel affects the whole logical order. Its original version bindings
      // identify the request; an edit cannot narrow an unresolved cancellation.
      const pending = await client.query(`SELECT 1 FROM operation_intents WHERE logical_order_id=$1 AND mutates
        AND status IN ('prepared','processing','unknown')
        AND (scope='cancel' OR order_version_id IS NULL OR order_version_id=$2 OR reservation_version_id=$2)`, [orderId, input.versionId]);
      if (pending.rowCount) throw new DomainError('state_conflict');
      const reserve = await client.query(`SELECT 1 FROM reservations WHERE logical_order_id=$1 AND order_version_id=$2 AND status='active'
        AND expires_at>clock_timestamp()+($3::bigint*interval '1 millisecond') FOR UPDATE`, [orderId, input.versionId, input.minimumReserveMs]);
      if (!reserve.rowCount) throw new DomainError('reservation_invalid');
      const attempt = (await client.query<Attempt>(`INSERT INTO payment_attempts(id,logical_order_id,order_version_id,store_id,principal_id,provider,
        operation_key,correlation,args_fingerprint,expected_minor,currency) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [input.id, orderId, input.versionId, ctx.storeId, ctx.principalId, input.provider, input.operationKey, input.correlation, input.argsFingerprint, amount.minor.toString(), amount.currency])).rows[0];
      await client.query("INSERT INTO reconciliation_jobs(id,logical_order_id,payment_attempt_id,kind) VALUES ($1,$2,$3,'payment')", [randomUUID(), orderId, input.id]);
      return { attempt, inserted: true };
    });
  }
  async prepareIntent(ctx: OwnerContext, orderId: string, input: IntentInput): Promise<{ intent: Intent; inserted: boolean }> {
    requireOwnerContext(ctx);
    return withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      const previous = (await client.query<Intent>(`SELECT * FROM operation_intents WHERE store_id=$1 AND integration_version_id=$2 AND tool=$3 AND operation_key=$4`, [ctx.storeId, input.integrationVersionId, input.tool, input.operationKey])).rows[0];
      if (previous) {
        if (previous.logical_order_id !== orderId || previous.args_fingerprint !== input.argsFingerprint || previous.order_version_id !== (input.versionId ?? null)
          || previous.reservation_version_id !== (input.reservationVersionId ?? null) || previous.scope !== input.scope || previous.mutates !== input.mutates) throw new DomainError('idempotency_conflict');
        return { intent: previous, inserted: false };
      }
      requireRevision(order, input.revision);
      if (input.mutates && input.scope === 'cancel') await barrier(client, orderId);
      if (input.mutates && input.reservationVersionId) await barrier(client, orderId, input.reservationVersionId);
      // A store mutation with no identified target is conservatively order-wide.
      if (input.mutates && !input.reservationVersionId && input.scope === 'reprepare') await barrier(client, orderId);
      const revision = (await client.query<{revision: string}>('UPDATE logical_orders SET revision=revision+1 WHERE id=$1 RETURNING revision', [orderId])).rows[0].revision;
      const intent = (await client.query<Intent>(`INSERT INTO operation_intents(id,logical_order_id,order_version_id,reservation_version_id,store_id,integration_version_id,
        tool,operation_key,args_fingerprint,scope,mutates,revision) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [input.id, orderId, input.versionId ?? null, input.reservationVersionId ?? null, ctx.storeId, input.integrationVersionId, input.tool, input.operationKey, input.argsFingerprint, input.scope, input.mutates, revision])).rows[0];
      return { intent, inserted: true };
    });
  }
  async readIntent(ctx: OrderContext, orderId: string, intentId: string): Promise<{ intent: Intent; steps: IntentStep[] }> {
    return withLogicalOrder(this.pool, ctx, orderId, async client => {
      const intent = (await client.query<Intent>('SELECT * FROM operation_intents WHERE logical_order_id=$1 AND id=$2', [orderId, intentId])).rows[0];
      if (!intent) throw new DomainError('not_found');
      const steps = (await client.query<IntentStep>(`SELECT id,step_id AS "stepId",derived_key AS "derivedKey",args_fingerprint AS "argsFingerprint",status,result
        FROM operation_steps WHERE logical_order_id=$1 AND intent_id=$2 ORDER BY step_id`, [orderId, intentId])).rows;
      return { intent, steps };
    });
  }
  async fenceIntent(ctx: OrderContext, orderId: string, token: IntentToken): Promise<Intent> {
    return withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      await intentRow(client, order, token);
      return (await client.query<Intent>("UPDATE operation_intents SET fence=fence+1,status='processing' WHERE id=$1 RETURNING *", [token.id])).rows[0];
    });
  }
  async finishIntent(ctx: OrderContext, orderId: string, token: IntentToken, status: 'completed' | 'failed' | 'unknown', result: unknown): Promise<void> {
    await withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      await intentRow(client, order, token);
      await client.query('UPDATE operation_intents SET status=$2,result=$3 WHERE id=$1', [token.id, status, JSON.stringify(result)]);
    });
  }
  async saveStep(ctx: OrderContext, orderId: string, token: IntentToken, step: IntentStep): Promise<void> {
    await withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      await intentRow(client, order, token);
      await writeStep(client, orderId, token.id, step);
    });
  }
  async reconcileIntent(ctx: ServiceContext, orderId: string, token: IntentToken, resolution: VerifiedIntentResolution): Promise<Intent> {
    requireServiceContext(ctx);
    externalId(resolution.evidenceRef);
    if (!['completed','failed'].includes(resolution.status)
        || resolution.steps?.some(step => !['completed','failed'].includes(step.status))) throw new DomainError('state_conflict');
    return withLogicalOrder(this.pool, ctx, orderId, async client => {
      // Reconciliation records the ORIGINAL operation's verified outcome, even
      // after edits. It must not bypass revision checks on normal result application.
      await fencedIntentRow(client, orderId, token);
      for (const step of resolution.steps ?? []) await writeStep(client, orderId, token.id, step);
      return (await client.query<Intent>(`UPDATE operation_intents SET status=$2,fence=fence+1,result=$3 WHERE id=$1 RETURNING *`,
        [token.id, resolution.status, JSON.stringify({ evidence_ref: resolution.evidenceRef, result: resolution.result })])).rows[0];
    });
  }
  async applyVerifiedSuccess(ctx: OrderContext, orderId: string, verified: VerifiedPayment): Promise<void> {
    const amount = Money.fromJSON(verified.amount);
    externalId(verified.providerPaymentId); externalId(verified.evidenceRef);
    await withLogicalOrder(this.pool, ctx, orderId, async (client) => {
      const attempt = await attemptRow(client, orderId, verified.attemptId);
      if (attempt.correlation !== verified.correlation || !amount.equals(Money.fromMinor(attempt.expected_minor, attempt.currency))
        || (attempt.provider_payment_id !== null && attempt.provider_payment_id !== verified.providerPaymentId)) throw new DomainError('state_conflict');
      if (attempt.status === 'succeeded') return;
      const version = await versionRow(client, orderId, attempt.order_version_id);
      await client.query("UPDATE payment_attempts SET status='succeeded',provider_payment_id=$2,evidence_ref=$3 WHERE id=$1", [attempt.id, verified.providerPaymentId, verified.evidenceRef]);
      await client.query("UPDATE logical_orders SET paid_version_id=$2,status='paid_pending_business' WHERE id=$1", [orderId, attempt.order_version_id]);
      const eventId = randomUUID();
      const payload = { event_id: eventId, type: 'payment.succeeded', local_order_id: orderId, logical_order_id: orderId,
        order_version_id: attempt.order_version_id, external_order_id: version.external_order_id, payment_id: verified.providerPaymentId, amount: amount.toJSON() };
      await client.query(`INSERT INTO outbox(event_id,logical_order_id,order_version_id,payment_attempt_id,type,payload,payload_hash)
        VALUES ($1,$2,$3,$4,'payment.succeeded',$5,$6)`, [eventId, orderId, attempt.order_version_id, attempt.id, JSON.stringify(payload), fingerprint(payload)]);
    });
  }
  async applyVerifiedRefund(ctx: OrderContext, orderId: string, verified: VerifiedRefund): Promise<void> {
    const amount = Money.fromJSON(verified.amount);
    externalId(verified.providerRefundId); externalId(verified.evidenceRef);
    await withLogicalOrder(this.pool, ctx, orderId, async client => {
      const attempt = await attemptRow(client, orderId, verified.attemptId);
      if (attempt.status !== 'succeeded') throw new DomainError('state_conflict');
      amount.sameCurrency(Money.fromMinor(attempt.expected_minor, attempt.currency));
      const previous = (await client.query(`SELECT * FROM refunds WHERE store_id=$1 AND provider=$2 AND provider_refund_id=$3 FOR UPDATE`, [ctx.storeId, attempt.provider, verified.providerRefundId])).rows[0];
      const providerOccurredAt: Date | null = verified.providerOccurredAt ?? previous?.provider_occurred_at ?? null;
      if (previous) {
        if (previous.logical_order_id !== orderId || previous.payment_attempt_id !== attempt.id || previous.amount_minor !== amount.minor.toString() || previous.currency !== amount.currency) throw new DomainError('idempotency_conflict');
        if (previous.status === verified.status) return;
        await client.query('UPDATE refunds SET status=$2,evidence_ref=$3,provider_occurred_at=$4 WHERE id=$1', [previous.id, verified.status, verified.evidenceRef, providerOccurredAt]);
      } else {
        await client.query(`INSERT INTO refunds(id,logical_order_id,payment_attempt_id,store_id,provider,provider_refund_id,amount_minor,currency,status,evidence_ref,provider_occurred_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [verified.id, orderId, attempt.id, ctx.storeId, attempt.provider, verified.providerRefundId, amount.minor.toString(), amount.currency, verified.status, verified.evidenceRef, providerOccurredAt]);
      }
      const refundId = previous?.id ?? verified.id;
      await client.query("INSERT INTO reconciliation_jobs(id,logical_order_id,payment_attempt_id,refund_id,kind) VALUES ($1,$2,$3,$4,'refund') ON CONFLICT DO NOTHING", [randomUUID(), orderId, attempt.id, refundId]);
      if (verified.status !== 'succeeded') return;
      const version = await versionRow(client, orderId, attempt.order_version_id);
      const eventId = randomUUID();
      const payload = { event_id: eventId, type: 'refund.succeeded', local_order_id: orderId, logical_order_id: orderId,
        order_version_id: version.id, external_order_id: version.external_order_id, payment_id: attempt.provider_payment_id,
        refund_id: verified.providerRefundId, amount: amount.toJSON(),
        ...(providerOccurredAt ? { occurred_at: providerOccurredAt.toISOString() } : {}) };
      await client.query(`INSERT INTO outbox(event_id,logical_order_id,order_version_id,payment_attempt_id,refund_id,type,payload,payload_hash)
        VALUES ($1,$2,$3,$4,$5,'refund.succeeded',$6,$7)`, [eventId, orderId, version.id, attempt.id, refundId, JSON.stringify(payload), fingerprint(payload)]);
    });
  }
  claim(ctx: ServiceContext, table: JobTable, limit: number, leaseMs: number): Promise<Lease[]> { return claimJobs(this.pool, ctx, table, limit, leaseMs); }
  retry(ctx: ServiceContext, table: JobTable, lease: Lease, nextAt: Date, code: string): Promise<void> { return retryJob(this.pool, ctx, table, lease, nextAt, code); }
  acknowledge(ctx: ServiceContext, lease: Lease, ack: PaymentAck | RefundAck): Promise<void> { return acknowledgeEvent(this.pool, ctx, lease, ack); }
  finishReconciliation(ctx: ServiceContext, lease: Lease, result: unknown): Promise<void> { return finishReconciliationJob(this.pool, ctx, lease, result); }
}
