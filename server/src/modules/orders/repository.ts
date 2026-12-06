import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { components } from '../../generated/browser-api.js';
import type { PrepareInput, PrepareOutput, Product } from '../../generated/store-tools.js';
import { DomainError } from '../../domain/errors.js';
import { fingerprint } from '../../domain/fingerprint.js';
import { Money } from '../../domain/money.js';
import type { LogicalOrder, OwnerContext } from '../../platform/persistence/ports.js';
import { requireRevision, transaction, withLogicalOrder } from '../../platform/persistence/transaction.js';
import type { SessionRepository } from '../sessions/repository.js';
import type { Identity } from '../../platform/security/primitives.js';
import { OrdersError, itemKey, requestPolicy, verifySnapshot, type RequestPolicy } from './policy.js';

type Cart = components['schemas']['Cart'];
export type CartSelection = { selected_snapshot_id: string; quantity: number; request_item_id?: string };
export const ownerContext = (owner: Identity): OwnerContext => ({ kind: 'owner', storeId: owner.storeId, principalId: owner.principalId });
export interface VersionProof { policy: RequestPolicy; products: Product[]; checkout_block: string | null; consent_verified: boolean; cart_id: string | null; cart_revision: string | null }
export const canConsent = (proof?: Pick<VersionProof, 'checkout_block'>): boolean => !!proof && !proof.checkout_block;
/** An immutable edited request, NOT a PrepareOutput or evidence of a reserve. */
export interface UnpreparedVersion {
  logical_order_id: string; version_id: string; previous_version_id: string | null;
  cart_id: string; cart_revision: string; policy: RequestPolicy; preparation_required: true;
}
export interface SavedOrder { order: LogicalOrder; snapshot: PrepareOutput; fingerprint: string; proof?: VersionProof; decision?: 'confirm' | 'decline' }
export interface Preparation { order_id: string; cart_id: string; cart_revision: string; input: PrepareInput; policy: RequestPolicy; request_fingerprint: string; result_version_id: string | null }
const conflict = (): never => { throw new DomainError('state_conflict'); };
const stale = (): never => { throw new DomainError('stale_version'); };

/** SQL-only order authority. The logical-order row is always locked before its
 * cart/consent/intent/reservation children, matching the shared persistence port.
 */
export class OrdersRepository {
  readonly pool: Pool;
  constructor(readonly sessions: SessionRepository) { this.pool = sessions.pool; }
  async install(): Promise<void> {
    // Co-located schema, following IntegrationRepository.install. Root migrations
    // are scaffold-owned. Serialize installs with the existing migration lock.
    await transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(1743394241)');
      await client.query(`CREATE TABLE IF NOT EXISTS orders_cart_bindings (
        cart_id text PRIMARY KEY REFERENCES carts(id) ON DELETE CASCADE,
        logical_order_id text NOT NULL REFERENCES logical_orders(id), policy jsonb NOT NULL);
        CREATE TABLE IF NOT EXISTS orders_version_proofs (
        logical_order_id text NOT NULL, version_id text PRIMARY KEY, policy jsonb NOT NULL, products jsonb NOT NULL,
        cart_id text REFERENCES carts(id) ON DELETE SET NULL, cart_revision bigint, checkout_block text,
        FOREIGN KEY (logical_order_id,version_id) REFERENCES order_versions(logical_order_id,id));
        ALTER TABLE orders_version_proofs ADD COLUMN IF NOT EXISTS consent_verified boolean NOT NULL DEFAULT false;
        CREATE TABLE IF NOT EXISTS orders_cart_drafts (
        version_id text PRIMARY KEY, logical_order_id text NOT NULL REFERENCES logical_orders(id),
        previous_version_id text, cart_id text NOT NULL, cart_revision bigint NOT NULL,
        policy jsonb NOT NULL, UNIQUE(cart_id,cart_revision),
        FOREIGN KEY(logical_order_id,previous_version_id) REFERENCES order_versions(logical_order_id,id));
        DROP TRIGGER IF EXISTS orders_immutable_draft ON orders_cart_drafts;
        CREATE TRIGGER orders_immutable_draft BEFORE UPDATE OR DELETE ON orders_cart_drafts FOR EACH ROW EXECUTE FUNCTION immutable_record();
        CREATE TABLE IF NOT EXISTS orders_decisions (
        sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, logical_order_id text NOT NULL, version_id text NOT NULL,
        decision text NOT NULL CHECK(decision IN ('confirm','decline')), decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        FOREIGN KEY (logical_order_id,version_id) REFERENCES order_versions(logical_order_id,id));
        CREATE TABLE IF NOT EXISTS orders_preparations (
        store_id text NOT NULL, principal_id text NOT NULL, operation_key text NOT NULL, order_id text NOT NULL,
        cart_id text NOT NULL, cart_revision bigint NOT NULL, input jsonb NOT NULL, policy jsonb NOT NULL,
        request_fingerprint text NOT NULL, result_version_id text,
        PRIMARY KEY(store_id,principal_id,operation_key),
        FOREIGN KEY(store_id,principal_id,order_id) REFERENCES logical_orders(store_id,principal_id,id),
        FOREIGN KEY(order_id,result_version_id) REFERENCES order_versions(logical_order_id,id));
        CREATE TABLE IF NOT EXISTS orders_purchase_requests (
        store_id text NOT NULL, principal_id text NOT NULL, operation_key text NOT NULL, cart_id text NOT NULL,
        logical_order_id text NOT NULL REFERENCES logical_orders(id), cart_revision bigint NOT NULL, PRIMARY KEY(store_id,principal_id,operation_key));
        CREATE OR REPLACE FUNCTION orders_guard_begin() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE proof orders_version_proofs; decision text;
        BEGIN
          SELECT * INTO proof FROM orders_version_proofs WHERE logical_order_id=NEW.logical_order_id AND version_id=NEW.order_version_id;
          IF EXISTS (SELECT 1 FROM orders_cart_drafts d JOIN carts c ON (c.id,c.revision)=(d.cart_id,d.cart_revision)
            JOIN orders_cart_bindings b ON (b.cart_id,b.logical_order_id)=(d.cart_id,d.logical_order_id)
            WHERE d.logical_order_id=NEW.logical_order_id AND d.previous_version_id=NEW.order_version_id) THEN
            RAISE EXCEPTION 'checkout requires preparation' USING ERRCODE='23514';
          END IF;
          IF proof.version_id IS NULL OR proof.checkout_block IS NOT NULL THEN RAISE EXCEPTION 'checkout requires preparation' USING ERRCODE='23514'; END IF;
          SELECT d.decision INTO decision FROM orders_decisions d WHERE d.logical_order_id=NEW.logical_order_id AND d.version_id=NEW.order_version_id ORDER BY sequence DESC LIMIT 1;
          IF decision IS DISTINCT FROM 'confirm' THEN RAISE EXCEPTION 'checkout requires consent' USING ERRCODE='23514'; END IF;
          IF proof.cart_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM carts WHERE id=proof.cart_id AND revision=proof.cart_revision) THEN
            RAISE EXCEPTION 'checkout cart changed' USING ERRCODE='23514';
          END IF;
          RETURN NEW;
        END $$;
        DROP TRIGGER IF EXISTS orders_checkout_guard ON payment_attempts;
        CREATE TRIGGER orders_checkout_guard BEFORE INSERT ON payment_attempts FOR EACH ROW EXECUTE FUNCTION orders_guard_begin();
        DROP TRIGGER IF EXISTS orders_immutable_decision ON orders_decisions;
        CREATE TRIGGER orders_immutable_decision BEFORE UPDATE OR DELETE ON orders_decisions FOR EACH ROW EXECUTE FUNCTION immutable_record();`);
    });
  }
  async active(client: Pool | PoolClient, owner: Identity, integrationId?: string): Promise<string> {
    const active = (await client.query<{ id: string }>(`SELECT id FROM integration_versions v WHERE store_id=$1 AND status='active'
      AND ($2::text IS NULL OR id=$2) AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['get_product','prepare_order','get_order']) required(name)
      WHERE NOT EXISTS(SELECT 1 FROM integration_capabilities c WHERE c.integration_version_id=v.id AND c.capability=required.name AND c.status='supported'))`,
    [owner.storeId, integrationId ?? null])).rows[0];
    if (!active) throw new OrdersError('integration_inactive', 'dependency_unavailable');
    return active.id;
  }
  async noBarrier(client: PoolClient, orderId: string): Promise<void> {
    if ((await client.query(`SELECT 1 FROM payment_attempts WHERE logical_order_id=$1 AND status IN ('created','pending','unknown','succeeded')`, [orderId])).rowCount) conflict();
  }
  async noMutation(client: PoolClient, orderId: string): Promise<void> {
    if ((await client.query(`SELECT 1 FROM operation_intents WHERE logical_order_id=$1 AND mutates AND status IN ('prepared','processing','unknown')`, [orderId])).rowCount) conflict();
  }
  private async cart(client: PoolClient, owner: Identity, cartId: string, revision?: string) {
    const cart = (await client.query<{ id: string; revision: string; items: Cart['items']; conversation_id: string }>(`SELECT c.* FROM carts c
      JOIN conversations d ON (d.store_id,d.principal_id,d.id)=(c.store_id,c.principal_id,c.conversation_id)
      WHERE c.id=$1 AND c.store_id=$2 AND c.principal_id=$3 AND d.expires_at>clock_timestamp() FOR UPDATE OF c`,
    [cartId, owner.storeId, owner.principalId])).rows[0];
    if (!cart) throw new DomainError('not_found');
    if (revision !== undefined && cart.revision !== revision) stale();
    return cart;
  }
  private async binding(owner: Identity, cartId: string) {
    await this.sessions.assertOwned(owner, 'cart', cartId);
    const row = (await this.pool.query<{ logical_order_id: string; policy: RequestPolicy }>(`SELECT b.* FROM orders_cart_bindings b
      JOIN carts c ON c.id=b.cart_id WHERE c.id=$1 AND c.store_id=$2 AND c.principal_id=$3`, [cartId, owner.storeId, owner.principalId])).rows[0];
    if (!row) throw new OrdersError('request_incomplete');
    return row;
  }
  /** Explicit standalone intent is idempotent. Merely omitting a local order ID
   * can never allocate another purchase to evade an existing payment barrier.
   */
  async startPurchase(owner: Identity, cartId: string, revision: number, intent: { kind: 'new_purchase'; operation_key: string }): Promise<string> {
    if (intent?.kind !== 'new_purchase' || typeof intent.operation_key !== 'string' || !intent.operation_key || !Number.isSafeInteger(revision) || revision < 0) conflict();
    return transaction(this.pool, async client => {
      await this.sessions.liveGuest(client, owner);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['orders-owner', owner.storeId, owner.principalId])]);
      const previous = (await client.query('SELECT * FROM orders_purchase_requests WHERE store_id=$1 AND principal_id=$2 AND operation_key=$3', [owner.storeId, owner.principalId, intent.operation_key])).rows[0];
      if (previous) { if (previous.cart_id !== cartId || previous.cart_revision !== String(revision)) throw new DomainError('idempotency_conflict'); return previous.logical_order_id as string; }
      const bound = (await client.query('SELECT logical_order_id FROM orders_cart_bindings WHERE cart_id=$1', [cartId])).rows[0];
      if (bound) {
        const original = (await client.query('SELECT id FROM logical_orders WHERE id=$1 AND store_id=$2 AND principal_id=$3 FOR UPDATE', [bound.logical_order_id, owner.storeId, owner.principalId])).rows[0];
        if (!original) throw new DomainError('not_found');
        await this.noMutation(client, original.id);
      }
      const id = randomUUID();
      await client.query('INSERT INTO logical_orders(id,store_id,principal_id) VALUES ($1,$2,$3)', [id, owner.storeId, owner.principalId]);
      const cart = await this.cart(client, owner, cartId, String(revision));
      // A standalone purchase starts empty and needs a new request and consent.
      await client.query('DELETE FROM orders_cart_bindings WHERE cart_id=$1', [cart.id]);
      await client.query('INSERT INTO orders_cart_bindings(cart_id,logical_order_id,policy) VALUES ($1,$2,$3)', [cart.id, id, '{}']);
      await client.query('UPDATE carts SET items=\'[]\',fulfillment=NULL,revision=revision+1 WHERE id=$1', [cart.id]);
      await client.query('INSERT INTO orders_purchase_requests VALUES ($1,$2,$3,$4,$5,$6)', [owner.storeId, owner.principalId, intent.operation_key, cart.id, id, revision]);
      return id;
    });
  }
  async editCart(owner: Identity, cartId: string, revision: number, selections: CartSelection[], suppliedPolicy: RequestPolicy): Promise<Cart> {
    const policy = requestPolicy(suppliedPolicy);
    if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(selections) || selections.length !== policy.items.length
      || selections.some(s => !s || typeof s.selected_snapshot_id !== 'string' || !Number.isInteger(s.quantity) || s.quantity < 1 || s.quantity > 1000)) throw new OrdersError('request_incomplete', 'invalid_request');
    if (policy.constraint_version === 1
      ? selections.some(selection => !policy.items.some(item => item.request_item_id === selection.request_item_id))
        || new Set(selections.map(selection => selection.request_item_id)).size !== selections.length
      : selections.some(selection => selection.request_item_id !== undefined)) {
      throw new OrdersError('request_incomplete', 'invalid_request');
    }
    return transaction(this.pool, async client => {
      await this.sessions.liveGuest(client, owner);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['orders-owner', owner.storeId, owner.principalId])]);
      let bound = (await client.query<{ logical_order_id: string }>('SELECT logical_order_id FROM orders_cart_bindings WHERE cart_id=$1', [cartId])).rows[0];
      if (!bound) {
        if ((await client.query('SELECT 1 FROM logical_orders WHERE store_id=$1 AND principal_id=$2', [owner.storeId, owner.principalId])).rowCount) conflict();
        const id = randomUUID();
        await client.query('INSERT INTO logical_orders(id,store_id,principal_id) VALUES ($1,$2,$3)', [id, owner.storeId, owner.principalId]);
        bound = { logical_order_id: id };
      }
      const order = (await client.query<LogicalOrder>('SELECT * FROM logical_orders WHERE id=$1 AND store_id=$2 AND principal_id=$3 FOR UPDATE', [bound.logical_order_id, owner.storeId, owner.principalId])).rows[0];
      if (!order) throw new DomainError('not_found');
      if (order.status === 'canceled') conflict();
      await this.noMutation(client, order.id);
      const cart = await this.cart(client, owner, cartId, String(revision));
      const integration = await this.active(client, owner);
      const items: Cart['items'] = [];
      for (const selection of selections) {
        const row = (await client.query<{ detail: { product: Product; integration_version_id: string } }>(`SELECT detail FROM selected_snapshots
          WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND conversation_id=$4`, [selection.selected_snapshot_id, owner.storeId, owner.principalId, cart.conversation_id])).rows[0];
        if (!row || row.detail.integration_version_id !== integration) throw new DomainError('not_found');
        const product = row.detail.product;
        Money.fromJSON(product.price);
        if (policy.constraint_version === 1) {
          const item = policy.items.find(item => item.request_item_id === selection.request_item_id)!;
          if (itemKey(item) !== itemKey(product) || item.quantity !== selection.quantity) throw new OrdersError('items_changed');
        }
        items.push({ product_id: product.product_id, ...(product.variant_id === undefined ? {} : { variant_id: product.variant_id }),
          selected_snapshot_id: selection.selected_snapshot_id, name: product.name, quantity: selection.quantity, unit_price: product.price });
      }
      if (new Set(items.map(itemKey)).size !== items.length || policy.items.some(item => !items.some(i => itemKey(i) === itemKey(item) && i.quantity === item.quantity))) throw new OrdersError('items_changed');
      await this.draft(client, order, cart.id, (BigInt(cart.revision) + 1n).toString(), policy);
      await client.query(`INSERT INTO orders_cart_bindings(cart_id,logical_order_id,policy) VALUES ($1,$2,$3)
        ON CONFLICT(cart_id) DO UPDATE SET policy=EXCLUDED.policy`, [cart.id, order.id, JSON.stringify(policy)]);
      const updated = (await client.query('UPDATE carts SET items=$2,fulfillment=$3,revision=revision+1 WHERE id=$1 RETURNING revision', [cart.id, JSON.stringify(items), JSON.stringify(policy.fulfillment)])).rows[0];
      return { id: cart.id, revision: Number(updated.revision), items };
    });
  }
  private async draft(client: PoolClient, order: LogicalOrder, cartId: string, revision: string, policy: RequestPolicy) {
    // B is only a request. A remains the last prepared immutable version; do not
    // clone its lines, Money, fulfillment, proof or reservation under a new ID.
    await client.query(`INSERT INTO orders_cart_drafts(version_id,logical_order_id,previous_version_id,cart_id,cart_revision,policy)
      VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), order.id, order.current_version_id, cartId, revision, JSON.stringify(policy)]);
    // Preserve awaiting_payment/paid states and all children of attempt A.
    await client.query('UPDATE logical_orders SET revision=revision+1 WHERE id=$1', [order.id]);
  }
  async pendingLocked(client: PoolClient, order: LogicalOrder): Promise<UnpreparedVersion | undefined> {
    const row = (await client.query<Omit<UnpreparedVersion, 'preparation_required'>>(`SELECT d.logical_order_id,d.version_id,d.previous_version_id,d.cart_id,d.cart_revision,d.policy FROM orders_cart_drafts d
      JOIN carts c ON (c.id,c.revision)=(d.cart_id,d.cart_revision)
      JOIN orders_cart_bindings b ON (b.cart_id,b.logical_order_id)=(d.cart_id,d.logical_order_id)
      WHERE d.logical_order_id=$1 AND d.previous_version_id IS NOT DISTINCT FROM $2::text`, [order.id, order.current_version_id])).rows[0];
    return row ? { ...row, preparation_required: true } : undefined;
  }
  async pendingVersion(owner: Identity, orderId: string): Promise<UnpreparedVersion | undefined> {
    return withLogicalOrder(this.pool, ownerContext(owner), orderId, async (client, order) => {
      await this.sessions.liveGuest(client, owner);
      return this.pendingLocked(client, order);
    });
  }
  async hasPending(owner: Identity): Promise<boolean> {
    return !!(await this.pool.query(`SELECT 1 FROM orders_cart_drafts d
      JOIN logical_orders o ON o.id=d.logical_order_id
      JOIN carts c ON (c.id,c.revision)=(d.cart_id,d.cart_revision)
      JOIN orders_cart_bindings b ON (b.cart_id,b.logical_order_id)=(d.cart_id,d.logical_order_id)
      WHERE o.store_id=$1 AND o.principal_id=$2 AND d.previous_version_id IS NOT DISTINCT FROM o.current_version_id LIMIT 1`,
    [owner.storeId, owner.principalId])).rowCount;
  }
  async read(owner: Identity, orderId: string): Promise<SavedOrder> {
    return withLogicalOrder(this.pool, ownerContext(owner), orderId, async (client, order) => {
      await this.sessions.liveGuest(client, owner);
      return this.readLocked(client, order);
    });
  }
  async readLocked(client: PoolClient, order: LogicalOrder): Promise<SavedOrder> {
    const row = (await client.query(`SELECT v.*,r.status AS reservation_status FROM order_versions v
      JOIN reservations r ON (r.logical_order_id,r.order_version_id)=(v.logical_order_id,v.id) WHERE v.logical_order_id=$1 AND v.id=$2`, [order.id, order.current_version_id])).rows[0];
    if (!row) throw new DomainError('not_found');
    const proof = (await client.query<VersionProof>('SELECT * FROM orders_version_proofs WHERE logical_order_id=$1 AND version_id=$2', [order.id, row.id])).rows[0];
    const decision = (await client.query<{ decision: 'confirm' | 'decline' }>('SELECT decision FROM orders_decisions WHERE logical_order_id=$1 AND version_id=$2 ORDER BY sequence DESC LIMIT 1', [order.id, row.id])).rows[0]?.decision;
    return { order, fingerprint: row.fingerprint, proof, decision, snapshot: {
      local_order_id: order.id, logical_order_id: order.id, version_id: row.id, external_order_id: row.external_order_id, integration_version_id: row.integration_version_id,
      lines: row.lines, fulfillment: row.fulfillment, total: { minor: row.total_minor, currency: row.currency },
      reservation: { reservation_id: row.reservation_id, status: row.reservation_status, expires_at: row.reservation_expires_at.toISOString() },
      prepared_at: row.prepared_at.toISOString(), ...(row.store_version === null ? {} : { store_version: row.store_version }),
    } };
  }
  async preflight(owner: Identity, cartId: string, revision: number, operationKey: string, fulfillment: PrepareInput['fulfillment'], ttl: number, localOrderId?: string): Promise<Preparation> {
    const requestFingerprint = fingerprint({ cartId, revision, operationKey, fulfillment, localOrderId: localOrderId ?? null });
    const prior = (await this.pool.query<Preparation>('SELECT * FROM orders_preparations WHERE store_id=$1 AND principal_id=$2 AND operation_key=$3', [owner.storeId, owner.principalId, operationKey])).rows[0];
    if (prior) {
      await this.sessions.liveGuest(this.pool, owner);
      if (prior.request_fingerprint !== requestFingerprint) throw new DomainError('idempotency_conflict');
      if (!prior.result_version_id) await withLogicalOrder(this.pool, ownerContext(owner), prior.order_id, async (client, order) => {
        await this.noBarrier(client, order.id);
        await this.cart(client, owner, prior.cart_id, prior.cart_revision);
        const binding = (await client.query('SELECT logical_order_id FROM orders_cart_bindings WHERE cart_id=$1', [prior.cart_id])).rows[0];
        if (binding?.logical_order_id !== order.id) stale();
      });
      return prior;
    }
    const bound = await this.binding(owner, cartId);
    if (localOrderId !== undefined && localOrderId !== bound.logical_order_id) conflict();
    return withLogicalOrder(this.pool, ownerContext(owner), bound.logical_order_id, async (client, order) => {
      await this.sessions.liveGuest(client, owner);
      const replay = (await client.query<Preparation>('SELECT * FROM orders_preparations WHERE store_id=$1 AND principal_id=$2 AND operation_key=$3', [owner.storeId, owner.principalId, operationKey])).rows[0];
      if (replay) { if (replay.request_fingerprint !== requestFingerprint) throw new DomainError('idempotency_conflict'); return replay; }
      await this.noBarrier(client, order.id); await this.noMutation(client, order.id);
      if (order.status === 'canceled') conflict();
      const cart = await this.cart(client, owner, cartId, String(revision));
      const latest = (await client.query('SELECT * FROM orders_cart_bindings WHERE cart_id=$1', [cart.id])).rows[0];
      if (latest?.logical_order_id !== order.id) stale();
      const policy = requestPolicy(latest.policy);
      if (fingerprint(fulfillment) !== fingerprint(policy.fulfillment)) throw new OrdersError('fulfillment_changed');
      if (!cart.items.length || policy.items.some(item => !cart.items.some(i => itemKey(i) === itemKey(item) && i.quantity === item.quantity))) throw new OrdersError('items_changed');
      await this.active(client, owner);
      const input: PrepareInput = { local_order_id: order.id, operation_key: operationKey, items: policy.items.map(({ product_id, variant_id, quantity }) => ({
        product_id, ...(variant_id === undefined ? {} : { variant_id }), quantity,
      })) as PrepareInput['items'], fulfillment, requested_ttl_seconds: ttl };
      return (await client.query<Preparation>(`INSERT INTO orders_preparations(store_id,principal_id,operation_key,order_id,cart_id,cart_revision,input,policy,request_fingerprint)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [owner.storeId, owner.principalId, operationKey, order.id, cart.id, cart.revision, JSON.stringify(input), JSON.stringify(policy), requestFingerprint])).rows[0];
    });
  }
  /** Register proof only for an already durable executor-produced immutable version.
   * SQL races against cart edits/current switches are rejected after external I/O.
   */
  async prepared(owner: Identity, prep: Preparation, snapshot: PrepareOutput, products: Product[]): Promise<void> {
    verifySnapshot(requestPolicy(prep.policy), snapshot, products, Date.now());
    await withLogicalOrder(this.pool, ownerContext(owner), prep.order_id, async (client, order) => {
      await this.sessions.liveGuest(client, owner);
      if (order.current_version_id !== snapshot.version_id || snapshot.logical_order_id !== order.id || snapshot.local_order_id !== order.id) stale();
      await this.cart(client, owner, prep.cart_id, prep.cart_revision);
      const saved = await this.readLocked(client, order);
      const normalized = (value: PrepareOutput) => ({ ...value, prepared_at: new Date(value.prepared_at).toISOString(),
        reservation: { ...value.reservation, expires_at: new Date(value.reservation.expires_at).toISOString() } });
      if (fingerprint(normalized(saved.snapshot)) !== fingerprint(normalized(snapshot))) stale();
      await this.active(client, owner, snapshot.integration_version_id);
      await client.query(`INSERT INTO orders_version_proofs(logical_order_id,version_id,policy,products,cart_id,cart_revision)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(version_id) DO NOTHING`, [order.id, snapshot.version_id, JSON.stringify(prep.policy), JSON.stringify(products), prep.cart_id, prep.cart_revision]);
      await client.query('UPDATE orders_preparations SET result_version_id=$4 WHERE store_id=$1 AND principal_id=$2 AND operation_key=$3', [owner.storeId, owner.principalId, prep.input.operation_key, snapshot.version_id]);
    });
  }
  async block(owner: Identity, saved: SavedOrder, reason: string): Promise<void> {
    await withLogicalOrder(this.pool, ownerContext(owner), saved.order.id, async (client, order) => {
      await this.sessions.liveGuest(client, owner);
      if (order.current_version_id !== saved.snapshot.version_id || order.revision !== saved.order.revision
        || order.paid_version_id !== saved.order.paid_version_id || order.status !== saved.order.status) return;
      await client.query("UPDATE logical_orders SET revision=revision+1,status=CASE WHEN paid_version_id IS NOT NULL OR EXISTS (SELECT 1 FROM payment_attempts WHERE logical_order_id=$1 AND status IN ('created','pending','unknown','succeeded')) THEN status ELSE 'awaiting_confirmation'::order_state END WHERE id=$1", [order.id]);
      await client.query("UPDATE reservations SET status='expired' WHERE logical_order_id=$1 AND order_version_id=$2 AND status='active' AND expires_at<=clock_timestamp()", [order.id, saved.snapshot.version_id]);
      await client.query('UPDATE orders_version_proofs SET checkout_block=$3,consent_verified=false WHERE logical_order_id=$1 AND version_id=$2', [order.id, saved.snapshot.version_id, reason]);
    });
  }
  async consent(owner: Identity, saved: SavedOrder, decision: 'confirm' | 'decline'): Promise<void> {
    await withLogicalOrder(this.pool, ownerContext(owner), saved.order.id, async (client, order) => {
      await this.sessions.liveGuest(client, owner);
      requireRevision(order, saved.order.revision);
      if (order.paid_version_id !== saved.order.paid_version_id || order.status !== saved.order.status) stale();
      if (order.current_version_id !== saved.snapshot.version_id || order.status === 'canceled') stale();
      await this.noMutation(client, order.id);
      if (await this.pendingLocked(client, order)) throw new OrdersError('reprepare_required');
      if (decision === 'confirm') {
        const latest = await this.readLocked(client, order);
        if (!latest.proof || !canConsent(latest.proof)) throw new OrdersError('confirmation_required');
        if (latest.proof.cart_id) await this.cart(client, owner, latest.proof.cart_id, latest.proof.cart_revision!);
        await this.active(client, owner, latest.snapshot.integration_version_id);
        if (!(await client.query(`SELECT 1 FROM reservations WHERE logical_order_id=$1 AND order_version_id=$2 AND status='active' AND expires_at>clock_timestamp()`, [order.id, latest.snapshot.version_id])).rowCount) throw new OrdersError('reservation_invalid');
        await client.query(`INSERT INTO consents(id,logical_order_id,order_version_id,store_id,principal_id,fingerprint)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(logical_order_id,order_version_id) DO NOTHING`, [randomUUID(), order.id, latest.snapshot.version_id, owner.storeId, owner.principalId, latest.fingerprint]);
      }
      await client.query('INSERT INTO orders_decisions(logical_order_id,version_id,decision) VALUES ($1,$2,$3)', [order.id, saved.snapshot.version_id, decision]);
      // Revision also fences a concurrent revalidation/confirm/decline.
      await client.query(`UPDATE logical_orders SET revision=revision+1,status=CASE WHEN paid_version_id IS NOT NULL OR EXISTS (SELECT 1 FROM payment_attempts WHERE logical_order_id=$1 AND status IN ('created','pending','unknown','succeeded')) THEN status
        WHEN $2='confirm' THEN 'awaiting_payment'::order_state ELSE 'awaiting_confirmation'::order_state END WHERE id=$1`, [order.id, decision]);
    });
  }
}
