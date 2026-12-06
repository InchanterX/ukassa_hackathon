import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { DomainError } from '../../domain/errors.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { Intent, IntentStep, IntentToken, LogicalOrder, OrderContext } from '../../platform/persistence/ports.js';
import { requireOwnerContext, requireRevision, transaction } from '../../platform/persistence/transaction.js';
import { ExecutorError } from './errors.js';
import { executionFingerprint } from './policy.js';
import type { GuardedIntent, OrdersPolicy, PolicyRequest } from './policy.js';
import { validateInput, validateOutput } from './runtime.js';

const conflict = (): never => { throw new DomainError('state_conflict'); };

async function lockOrder(client: PoolClient, ctx: OrderContext, id: string): Promise<LogicalOrder> {
  const order = (await client.query<LogicalOrder>(`SELECT * FROM logical_orders WHERE id=$1 AND store_id=$2
    AND ($3::text IS NULL OR principal_id=$3) FOR UPDATE`, [id, ctx.storeId, ctx.kind === 'owner' ? ctx.principalId : null])).rows[0];
  if (!order) throw new DomainError('not_found');
  return order;
}
async function barrier(client: PoolClient, orderId: string): Promise<void> {
  if ((await client.query(`SELECT 1 FROM payment_attempts WHERE logical_order_id=$1
    AND status IN ('created','pending','unknown','succeeded')`, [orderId])).rowCount) conflict();
}

/** Production orders authority for all executor callers. Uses the same logical-order
 * row lock as edit/confirm/begin/settlement in PostgresPersistence. SQL only: HTTP
 * starts after prepare commits and completion revalidates the original token.
 */
export class PostgresOrdersPolicy implements OrdersPolicy {
  constructor(private readonly pool: Pool) {}

  private check(request: PolicyRequest): any {
    validateInput(request.operation, request.input);
    if (request.principal.storeId !== request.storeId || request.argsFingerprint !== executionFingerprint(request.input, request.cart)) conflict();
    if (request.operation === 'deliver_event') {
      if (request.principal.kind !== 'financial-worker') conflict();
    } else requireOwnerContext(request.principal as any);
    return request.input;
  }

  private async checkCart(client: PoolClient, request: PolicyRequest): Promise<void> {
    if (!request.cart) return;
    if (request.operation !== 'prepare_order' || request.principal.kind !== 'owner') return conflict();
    const cart = (await client.query(`SELECT revision FROM carts WHERE id=$1 AND store_id=$2 AND principal_id=$3 FOR UPDATE`,
      [request.cart.cartId, request.storeId, request.principal.principalId])).rows[0];
    if (!cart || cart.revision !== request.cart.revision) throw new DomainError('stale_version');
  }

  private async guard(client: PoolClient, intent: Intent, input: any): Promise<GuardedIntent> {
    const steps = (await client.query<IntentStep>(`SELECT id,step_id AS "stepId",derived_key AS "derivedKey",
      args_fingerprint AS "argsFingerprint",status,result FROM operation_steps WHERE intent_id=$1 ORDER BY step_id`, [intent.id])).rows;
    return { intent, steps, context: {
      store_id: intent.store_id, local_order_id: intent.logical_order_id, logical_order_id: intent.logical_order_id,
      // Prepared versions do not exist yet. Their ID is durably allocated by the intent.
      order_version_id: intent.tool === 'prepare_order' ? intent.id : intent.order_version_id,
      operation_key: intent.operation_key, ...(input.requested_ttl_seconds === undefined ? {} : { requested_ttl_seconds: input.requested_ttl_seconds }),
    } };
  }

  async prepare(supplied: PolicyRequest): Promise<GuardedIntent> {
    const request = structuredClone(supplied), input = this.check(request);
    if (!['prepare_order', 'cancel_order', 'deliver_event'].includes(request.operation)) conflict();
    const key = request.operation === 'deliver_event' ? input.event_id : input.operation_key;
    return transaction(this.pool, async client => {
      // Serialize the scoped key even before a first order has an identity. This
      // lock never substitutes for the shared logical-order lock below.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['executor-key', request.storeId, request.integrationVersionId, request.operation, key])]);
      const previous = (await client.query<Intent>(`SELECT * FROM operation_intents
        WHERE store_id=$1 AND integration_version_id=$2 AND tool=$3 AND operation_key=$4`,
      [request.storeId, request.integrationVersionId, request.operation, key])).rows[0];
      if (previous) {
        await lockOrder(client, request.principal, previous.logical_order_id);
        if (previous.args_fingerprint !== request.argsFingerprint || input.local_order_id !== undefined && input.local_order_id !== previous.logical_order_id) throw new DomainError('idempotency_conflict');
        // Completion/fencing also takes the order lock, but not the key lock.
        // Reload after acquiring it so a waiting duplicate sees the saved result.
        const latest = (await client.query<Intent>('SELECT * FROM operation_intents WHERE id=$1', [previous.id])).rows[0];
        if (latest.status !== 'completed') await this.checkCart(client, request);
        return this.guard(client, latest, input);
      }

      let order: LogicalOrder;
      let versionId: string | null = null, reservationVersionId: string | null = null;
      let scope: Intent['scope'] = 'prepare';
      if (request.operation === 'prepare_order') {
        if (input.local_order_id) order = await lockOrder(client, request.principal, input.local_order_id);
        else {
          const owner = request.principal;
          if (owner.kind !== 'owner') return conflict();
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['executor-first-order', owner.storeId, owner.principalId])]);
          // Omitting an ID must never mint another order to evade a payment barrier.
          // Further independent purchases require explicit orders-owner authorization.
          if ((await client.query('SELECT 1 FROM logical_orders WHERE store_id=$1 AND principal_id=$2', [owner.storeId, owner.principalId])).rowCount) conflict();
          order = (await client.query<LogicalOrder>('INSERT INTO logical_orders(id,store_id,principal_id) VALUES ($1,$2,$3) RETURNING *', [randomUUID(), owner.storeId, owner.principalId])).rows[0];
        }
        if (order.status === 'canceled') conflict();
        await barrier(client, order.id);
        if (order.current_version_id) {
          scope = 'reprepare'; reservationVersionId = order.current_version_id;
          await this.version(client, order.id, reservationVersionId, request.integrationVersionId);
          if (!(await client.query(`SELECT 1 FROM reservations WHERE logical_order_id=$1 AND order_version_id=$2 AND status IN ('active','expired')`, [order.id, reservationVersionId])).rowCount) conflict();
        }
      } else if (request.operation === 'cancel_order') {
        const target = await this.externalTarget(client, request, input.external_order_id);
        order = await lockOrder(client, request.principal, target.logical_order_id);
        if (order.current_version_id !== target.id || order.status === 'canceled') conflict();
        await barrier(client, order.id);
        if (!(await client.query(`SELECT 1 FROM reservations WHERE logical_order_id=$1 AND order_version_id=$2 AND status IN ('active','expired')`, [order.id, target.id])).rowCount) conflict();
        versionId = target.id; reservationVersionId = target.id; scope = 'cancel';
      } else {
        order = await lockOrder(client, request.principal, input.logical_order_id);
        const event = (await client.query('SELECT * FROM outbox WHERE event_id=$1 AND logical_order_id=$2', [input.event_id, order.id])).rows[0];
        if (!event || fingerprint(event.payload) !== fingerprint(input) || event.payload_hash !== fingerprint(input)) conflict();
        await this.version(client, order.id, event.order_version_id, request.integrationVersionId);
        if (order.paid_version_id !== event.order_version_id) conflict();
        versionId = event.order_version_id; reservationVersionId = versionId; scope = 'payment';
      }
      await this.checkCart(client, request);
      // A new key cannot turn an unresolved mutation into a fresh effect.
      if ((await client.query(`SELECT 1 FROM operation_intents WHERE logical_order_id=$1 AND mutates
        AND status IN ('prepared','processing','unknown')`, [order.id])).rowCount) conflict();
      const revision = (await client.query<{ revision: string }>('UPDATE logical_orders SET revision=revision+1 WHERE id=$1 RETURNING revision', [order.id])).rows[0].revision;
      const intent = (await client.query<Intent>(`INSERT INTO operation_intents(id,logical_order_id,order_version_id,reservation_version_id,
        store_id,integration_version_id,tool,operation_key,args_fingerprint,scope,mutates,revision)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11) RETURNING *`,
      [randomUUID(), order.id, versionId, reservationVersionId, request.storeId, request.integrationVersionId, request.operation, key, request.argsFingerprint, scope, revision])).rows[0];
      return this.guard(client, intent, input);
    });
  }

  private async version(client: PoolClient, orderId: string, versionId: string, integrationId: string) {
    const version = (await client.query('SELECT * FROM order_versions WHERE logical_order_id=$1 AND id=$2 AND integration_version_id=$3', [orderId, versionId, integrationId])).rows[0];
    if (!version) throw new DomainError('not_found');
    return version;
  }
  private async externalTarget(client: PoolClient, request: PolicyRequest, externalId: string) {
    const ctx = request.principal;
    if (ctx.kind !== 'owner') return conflict();
    const target = (await client.query(`SELECT v.* FROM order_versions v JOIN logical_orders o ON o.id=v.logical_order_id
      WHERE o.store_id=$1 AND o.principal_id=$2 AND v.integration_version_id=$3 AND v.external_order_id=$4
      ORDER BY (v.id=o.current_version_id) DESC,v.prepared_at DESC,v.id LIMIT 1`, [ctx.storeId, ctx.principalId, request.integrationVersionId, externalId])).rows[0];
    if (!target) throw new DomainError('not_found');
    return target;
  }

  async authorizeRead(supplied: PolicyRequest): Promise<Readonly<Record<string, unknown>>> {
    const request = structuredClone(supplied), input = this.check(request);
    if (request.operation !== 'get_order') conflict();
    return transaction(this.pool, async client => {
      const version = await this.externalTarget(client, request, input.external_order_id);
      await lockOrder(client, request.principal, version.logical_order_id);
      return { store_id: request.storeId, local_order_id: version.logical_order_id, logical_order_id: version.logical_order_id, order_version_id: version.id };
    });
  }

  async complete(supplied: PolicyRequest, suppliedGuard: GuardedIntent, suppliedToken: IntentToken, suppliedResult: unknown): Promise<void> {
    const request = structuredClone(supplied), input = this.check(request);
    const guard = structuredClone(suppliedGuard), token = structuredClone(suppliedToken), result = structuredClone(suppliedResult) as any;
    await transaction(this.pool, async client => {
      const order = await lockOrder(client, request.principal, guard.intent.logical_order_id);
      const intent = (await client.query<Intent>('SELECT * FROM operation_intents WHERE logical_order_id=$1 AND id=$2 FOR UPDATE', [order.id, token.id])).rows[0];
      if (!intent || guard.intent.id !== token.id || intent.revision !== token.revision || intent.fence !== token.fence || intent.status !== 'processing') throw new DomainError('stale_version');
      requireRevision(order, token.revision);
      await this.checkCart(client, request);
      if (intent.store_id !== request.storeId || intent.integration_version_id !== request.integrationVersionId || intent.tool !== request.operation || intent.args_fingerprint !== request.argsFingerprint
        || intent.operation_key !== (request.operation === 'deliver_event' ? input.event_id : input.operation_key)) conflict();
      const original = await this.guard(client, intent, input);
      validateOutput(request.operation, result, input, original.context, request.integrationVersionId);
      if (!original.steps.length || original.steps.some(step => step.status !== 'completed' || step.derivedKey !== intent.operation_key)) conflict();

      if (intent.tool === 'prepare_order') {
        await barrier(client, order.id);
        if (order.current_version_id !== intent.reservation_version_id || order.status === 'canceled') throw new DomainError('stale_version');
        if (!(await client.query('SELECT 1 WHERE $1::timestamptz>clock_timestamp()', [result.reservation.expires_at])).rowCount) throw new ExecutorError('upstream_invalid');
        await client.query(`INSERT INTO order_versions(id,logical_order_id,store_id,external_order_id,integration_version_id,
          lines,fulfillment,total_minor,currency,store_version,reservation_id,reservation_expires_at,fingerprint,prepared_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [intent.id, order.id, intent.store_id, result.external_order_id, intent.integration_version_id, JSON.stringify(result.lines), JSON.stringify(result.fulfillment),
          result.total.minor, result.total.currency, result.store_version ?? null, result.reservation.reservation_id, result.reservation.expires_at, fingerprint(result), result.prepared_at]);
        await client.query('INSERT INTO reservations(logical_order_id,order_version_id,reservation_id,expires_at) VALUES ($1,$2,$3,$4)', [order.id, intent.id, result.reservation.reservation_id, result.reservation.expires_at]);
        await client.query(`UPDATE logical_orders SET current_version_id=$2,revision=revision+1,
          status=CASE WHEN paid_version_id IS NULL THEN 'awaiting_confirmation'::order_state ELSE status END WHERE id=$1`, [order.id, intent.id]);
      } else if (intent.tool === 'cancel_order') {
        await barrier(client, order.id);
        const version = await this.version(client, order.id, intent.order_version_id!, intent.integration_version_id);
        if (order.current_version_id !== version.id || version.external_order_id !== input.external_order_id || intent.reservation_version_id !== version.id) throw new DomainError('stale_version');
        const released = await client.query(`UPDATE reservations SET status='released',updated_at=clock_timestamp() WHERE logical_order_id=$1 AND order_version_id=$2 AND status IN ('active','expired')`, [order.id, version.id]);
        if (released.rowCount !== 1) conflict();
        await client.query("UPDATE logical_orders SET status='canceled',revision=revision+1 WHERE id=$1", [order.id]);
      } else if (intent.tool !== 'deliver_event') conflict();
      // Event acknowledgement/state application is separately lease-fenced by the
      // existing outbox repository; recording an HTTP result cannot acknowledge it.
      await client.query("UPDATE operation_intents SET status='completed',result=$2 WHERE id=$1", [intent.id, JSON.stringify(result)]);
    });
  }
}
