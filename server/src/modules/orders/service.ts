import type { components } from '../../generated/browser-api.js';
import type { OrderOutput, PrepareOutput, Product, ProductOutput } from '../../generated/store-tools.js';
import { DomainError } from '../../domain/errors.js';
import type { AttemptInput } from '../../platform/persistence/ports.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { withLogicalOrder } from '../../platform/persistence/transaction.js';
import type { Identity } from '../../platform/security/primitives.js';
import type { SecurityRuntime } from '../../platform/security/runtime.js';
import type { BoundStoreTools } from '../executor/service.js';
import { validateOutput } from '../executor/runtime.js';
import { readState } from '../sessions/state.js';
import { canConsent, OrdersRepository, ownerContext, type CartSelection, type SavedOrder } from './repository.js';
import { OrdersError, productComposition, requestPolicy, verifyProducts, verifySnapshot, verifyUnchanged, type RequestPolicy } from './policy.js';

type PrepareRequest = components['schemas']['PrepareRequest'];
type Order = components['schemas']['Order'];
export interface OrdersTools {
  /** All tools are already bound to the authenticated owner by the transport. */
  bind(cart?: { cartId: string; revision: string; requestFingerprint: string }): BoundStoreTools;
}
export interface OrdersOptions { requestedTtlSeconds: number }

/** Policy and orchestration only. The existing executor owns durable mutation
 * intents, step results and HTTP; PostgresPersistence owns the payment insertion.
 * Nothing in this module creates a provider payment or infers payment success.
 */
export class OrdersService {
  readonly repository: OrdersRepository;
  readonly persistence: PostgresPersistence;
  constructor(private readonly security: SecurityRuntime, readonly options: OrdersOptions = { requestedTtlSeconds: 7200 }) {
    if (!Number.isSafeInteger(options.requestedTtlSeconds) || options.requestedTtlSeconds < 1 || options.requestedTtlSeconds > 86400) throw new Error('Invalid reservation TTL');
    this.repository = new OrdersRepository(security.repository);
    this.persistence = new PostgresPersistence(this.repository.pool);
  }
  editCart(owner: Identity, cartId: string, revision: number, selections: CartSelection[], policy: RequestPolicy) {
    return this.repository.editCart(owner, cartId, revision, selections, policy);
  }
  /** Server-only request B; never use its display cart as checkout evidence. */
  pendingVersion(owner: Identity, orderId: string) {
    return this.repository.pendingVersion(owner, orderId);
  }
  startPurchase(owner: Identity, cartId: string, revision: number, intent: { kind: 'new_purchase'; operation_key: string }) {
    return this.repository.startPurchase(owner, cartId, revision, intent);
  }
  private async products(policy: RequestPolicy, tools: BoundStoreTools, integrationId: string, signal?: AbortSignal): Promise<Product[]> {
    const products: Product[] = [];
    for (const item of policy.items) {
      const input = { product_id: item.product_id, ...(item.variant_id === undefined ? {} : { variant_id: item.variant_id }) };
      const value = await tools.execute('get_product', input, signal) as ProductOutput;
      validateOutput('get_product', value, input, {}, integrationId);
      products.push(structuredClone(value.product));
    }
    verifyProducts(policy, products);
    return products;
  }
  async prepare(owner: Identity, input: PrepareRequest, tools: OrdersTools, signal?: AbortSignal): Promise<Order> {
    const prep = await this.repository.preflight(owner, input.cart_id, input.cart_revision, input.operation_key, input.fulfillment, this.options.requestedTtlSeconds, input.local_order_id);
    // Browser key replay returns authoritative CURRENT/PAID state, not an old
    // result dressed up as current. It does not refresh or mutate any reserve.
    if (prep.result_version_id) return this.view(owner, prep.order_id);
    const integration = await this.repository.active(this.repository.pool, owner);
    const products = await this.products(prep.policy, tools.bind(), integration, signal);
    const cart = { cartId: prep.cart_id, revision: prep.cart_revision, requestFingerprint: prep.request_fingerprint };
    const result = await tools.bind(cart).execute('prepare_order', prep.input, signal) as PrepareOutput;
    validateOutput('prepare_order', result, prep.input, { local_order_id: prep.order_id, logical_order_id: prep.order_id, order_version_id: result.version_id }, integration);
    verifySnapshot(prep.policy, result, products, Date.now());
    await this.repository.prepared(owner, prep, result, products);
    return this.view(owner, prep.order_id);
  }
  private async checkLocal(owner: Identity, orderId: string, versionId: string, payment: boolean): Promise<SavedOrder> {
    return withLogicalOrder(this.repository.pool, ownerContext(owner), orderId, async (client, order) => {
      await this.security.repository.liveGuest(client, owner);
      const draft = await this.repository.pendingLocked(client, order);
      if (draft?.version_id === versionId) throw new OrdersError('reprepare_required');
      if (order.current_version_id !== versionId || order.status === 'canceled') throw new DomainError('stale_version');
      // An edited request has no store snapshot and cannot authorize consent or
      // payment, including an old A button. Check under the logical-order lock.
      await this.repository.noMutation(client, orderId);
      if (draft) throw new OrdersError('reprepare_required');
      if (payment) await this.repository.noBarrier(client, orderId);
      const saved = await this.repository.readLocked(client, order);
      if (!saved.proof) throw new OrdersError('reprepare_required');
      if (payment && saved.proof.checkout_block) throw new OrdersError('reprepare_required');
      if (!payment && !canConsent(saved.proof)) throw new OrdersError('reprepare_required');
      if (payment && saved.decision !== 'confirm') throw new OrdersError('confirmation_required');
      if (payment && !(await client.query('SELECT 1 FROM consents WHERE logical_order_id=$1 AND order_version_id=$2 AND store_id=$3 AND principal_id=$4 AND fingerprint=$5', [order.id, versionId, owner.storeId, owner.principalId, saved.fingerprint])).rowCount) throw new OrdersError('confirmation_required');
      if (saved.proof.cart_id && !(await client.query('SELECT 1 FROM carts WHERE id=$1 AND revision=$2 AND store_id=$3 AND principal_id=$4', [saved.proof.cart_id, saved.proof.cart_revision, owner.storeId, owner.principalId])).rowCount) throw new DomainError('stale_version');
      await this.repository.active(client, owner, saved.snapshot.integration_version_id);
      return saved;
    });
  }
  /** Compatibility port: the five store tools cannot quote a separate edited
   * request without preparing its reserve. Never certify B using A's get_order.
   */
  async verifyForConsent(owner: Identity, orderId: string, versionId: string, _tools: BoundStoreTools, _signal?: AbortSignal): Promise<Order> {
    return withLogicalOrder(this.repository.pool, ownerContext(owner), orderId, async (client, order) => {
      await this.security.repository.liveGuest(client, owner);
      await this.repository.noMutation(client, orderId);
      const draft = await this.repository.pendingLocked(client, order);
      if (versionId !== (draft?.version_id ?? order.current_version_id)) throw new DomainError('stale_version');
      throw new OrdersError('reprepare_required');
    });
  }
  private async checkStore(owner: Identity, saved: SavedOrder, tools: BoundStoreTools, minimumReserveMs: number, signal?: AbortSignal): Promise<Product[]> {
    const policy = requestPolicy(saved.proof!.policy);
    try {
      verifySnapshot(policy, saved.snapshot, saved.proof!.products, Date.now() + minimumReserveMs);
      const input = { external_order_id: saved.snapshot.external_order_id };
      const current = await tools.execute('get_order', input, signal) as OrderOutput;
      validateOutput('get_order', current, input, {}, saved.snapshot.integration_version_id);
      verifyUnchanged(saved.snapshot, current);
      const products = await this.products(policy, tools, saved.snapshot.integration_version_id, signal);
      verifySnapshot(policy, current, products, Date.now() + minimumReserveMs);
      // Missing get_order ingredients cannot hide product drift.
      if (productComposition(products) !== productComposition(saved.proof!.products)) throw new OrdersError('store_changed');
      return products;
    } catch (error) {
      if (error instanceof OrdersError || error instanceof DomainError) await this.repository.block(owner, saved, error.message);
      throw error;
    }
  }
  /** Both pre-consent and pre-payment checks fetch current composition and order
   * outside SQL. A stale/expired version is permanently blocked until reprepare.
   * Consumers must use beginAttempt below, or the shared persistence CAS with the
   * returned original revision/fingerprint/Money; never substitute current later.
   */
  async revalidate(owner: Identity, orderId: string, versionId: string, tools: BoundStoreTools, payment = true, minimumReserveMs = 0, signal?: AbortSignal): Promise<SavedOrder> {
    if (!Number.isSafeInteger(minimumReserveMs) || minimumReserveMs < 0) throw new OrdersError('reservation_invalid');
    const saved = await this.checkLocal(owner, orderId, versionId, payment);
    const policy = requestPolicy(saved.proof!.policy);
    await this.checkStore(owner, saved, tools, minimumReserveMs, signal);
    // The logical guard is reacquired AFTER external I/O. Consent/edit/cancel,
    // integration drift and intent revision changes cannot accept a late reply.
    const latest = await this.checkLocal(owner, orderId, versionId, payment);
    if (latest.order.revision !== saved.order.revision || latest.order.paid_version_id !== saved.order.paid_version_id
      || latest.order.status !== saved.order.status || latest.fingerprint !== saved.fingerprint) throw new DomainError('stale_version');
    verifySnapshot(policy, latest.snapshot, latest.proof!.products, Date.now() + minimumReserveMs);
    return latest;
  }
  async consent(owner: Identity, orderId: string, versionId: string, decision: 'confirm' | 'decline', tools: BoundStoreTools, signal?: AbortSignal): Promise<Order> {
    if (!['confirm', 'decline'].includes(decision)) throw new OrdersError('request_incomplete', 'invalid_request');
    let saved: SavedOrder;
    if (decision === 'confirm') saved = await this.revalidate(owner, orderId, versionId, tools, false, 0, signal);
    else {
      saved = await this.repository.read(owner, orderId);
      if (saved.snapshot.version_id !== versionId) throw new DomainError('stale_version');
    }
    await this.repository.consent(owner, saved, decision);
    return this.view(owner, orderId);
  }
  async beginAttempt(owner: Identity, orderId: string, input: Omit<AttemptInput, 'revision' | 'fingerprint' | 'total'>, tools: BoundStoreTools, signal?: AbortSignal) {
    await this.security.repository.liveGuest(this.repository.pool, owner);
    const prior = (await this.repository.pool.query(`SELECT a.expected_minor,a.currency,v.fingerprint FROM payment_attempts a
      JOIN order_versions v ON (v.logical_order_id,v.id)=(a.logical_order_id,a.order_version_id)
      WHERE a.logical_order_id=$1 AND a.store_id=$2 AND a.principal_id=$3 AND a.provider=$4 AND a.operation_key=$5`,
    [orderId, owner.storeId, owner.principalId, input.provider, input.operationKey])).rows[0];
    if (prior) return this.persistence.beginAttempt(ownerContext(owner), orderId, { ...input, revision: '', fingerprint: prior.fingerprint, total: { minor: prior.expected_minor, currency: prior.currency } });
    const saved = await this.revalidate(owner, orderId, input.versionId, tools, true, input.minimumReserveMs, signal);
    return this.persistence.beginAttempt(ownerContext(owner), orderId, { ...input, revision: saved.order.revision, fingerprint: saved.fingerprint, total: saved.snapshot.total });
  }
  async cancel(owner: Identity, orderId: string, input: { operation_key: string; reason: string }, tools: BoundStoreTools, signal?: AbortSignal): Promise<Order> {
    const saved = await withLogicalOrder(this.repository.pool, ownerContext(owner), orderId, async (client, order) => {
      await this.security.repository.liveGuest(client, owner);
      await this.repository.noBarrier(client, orderId); await this.repository.noMutation(client, orderId);
      if (await this.repository.pendingLocked(client, order)) throw new OrdersError('reprepare_required');
      return this.repository.readLocked(client, order);
    });
    // Executor persists/fences cancellation and rechecks the barrier before HTTP.
    await tools.execute('cancel_order', { ...input, external_order_id: saved.snapshot.external_order_id }, signal);
    return this.view(owner, orderId);
  }
  async project(owner: Identity, orders: Order[]): Promise<Order[]> {
    await this.security.repository.liveGuest(this.repository.pool, owner);
    const guards = (await this.repository.pool.query<{ id: string; version_id: string; checkout_block: string | null; consent_verified: boolean; has_proof: boolean; decision: 'confirm' | 'decline' | null }>(`SELECT o.id,o.current_version_id AS version_id,p.checkout_block,p.consent_verified,p.version_id IS NOT NULL AS has_proof,
      (SELECT d.decision FROM orders_decisions d WHERE d.logical_order_id=o.id AND d.version_id=o.current_version_id ORDER BY sequence DESC LIMIT 1) AS decision
      FROM logical_orders o LEFT JOIN orders_version_proofs p ON (p.logical_order_id,p.version_id)=(o.id,o.current_version_id)
      WHERE o.store_id=$1 AND o.principal_id=$2`, [owner.storeId, owner.principalId])).rows;
    return Promise.all(orders.map(async order => {
      const guard = guards.find(g => g.id === order.id && g.version_id === order.version_id);
      const pending = await this.repository.pendingVersion(owner, order.id);
      return { ...order, consent: pending ? 'none' : guard?.decision === 'decline' ? 'declined' : guard?.has_proof && canConsent(guard) && guard.decision === 'confirm' ? 'confirmed' : 'none' };
    }));
  }
  async projectState(owner: Identity, state: components['schemas']['State']): Promise<components['schemas']['State']> {
    const orders = await this.project(owner, state.orders);
    const pending = await Promise.all(orders.map(order => this.repository.pendingVersion(owner, order.id)));
    // Order has no unprepared wire variant. Retain financial history A under A's
    // original IDs, hide idle historical cards, and expose B in the saved cart.
    return { ...state, orders: orders.filter((order, i) => !pending[i] || order.attempt || order.paid_version_id),
      capabilities: await this.repository.hasPending(owner) ? { ...state.capabilities, checkout_available: false, checkout_reason: 'reprepare_required' } : state.capabilities };
  }
  async view(owner: Identity, orderId: string): Promise<Order> {
    await this.security.repository.assertOwned(owner, 'order', orderId);
    const state = await readState(this.security.repository, owner, this.security.dialogueSeconds, this.security.checkoutReadiness);
    const order = (await this.project(owner, state.orders)).find(order => order.id === orderId);
    if (!order) throw new DomainError('not_found');
    if (!order.attempt && !order.paid_version_id && await this.pendingVersion(owner, orderId)) throw new OrdersError('reprepare_required');
    return order;
  }
}
