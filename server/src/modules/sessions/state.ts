import type { PoolClient } from 'pg';
import type { components } from '../../generated/browser-api.js';
import type { PrepareOutput } from '../../generated/store-tools.js';
import type { Identity } from '../../platform/security/primitives.js';
import { transaction } from '../../platform/persistence/transaction.js';
import type { SessionRepository } from './repository.js';

type State = components['schemas']['State'];
type Order = components['schemas']['Order'];
type Attempt = components['schemas']['Attempt'];
type Refund = components['schemas']['Refund'];
/** Payment owner supplies verified readiness; no external I/O runs under SQL locks. */
export type CheckoutReadiness = () => Promise<{ available: boolean; reason: string }>;
interface VersionRow {
  id: string; logical_order_id: string; external_order_id: string; integration_version_id: string;
  lines: PrepareOutput['lines']; fulfillment: PrepareOutput['fulfillment']; total_minor: string; currency: string;
  reservation_id: string; reservation_status: PrepareOutput['reservation']['status']; reservation_expires_at: Date;
  prepared_at: Date; store_version: string | null;
}
async function snapshot(client: PoolClient, orderId: string, versionId: string): Promise<PrepareOutput> {
  const row = (await client.query<VersionRow>(`SELECT v.*,r.status AS reservation_status FROM order_versions v
    JOIN reservations r ON (r.logical_order_id,r.order_version_id)=(v.logical_order_id,v.id)
    WHERE v.logical_order_id=$1 AND v.id=$2`, [orderId, versionId])).rows[0];
  if (!row) throw new Error('Invalid persisted order snapshot');
  return {
    local_order_id: orderId, logical_order_id: orderId, version_id: row.id, external_order_id: row.external_order_id,
    integration_version_id: row.integration_version_id, lines: row.lines, fulfillment: row.fulfillment,
    total: { minor: row.total_minor, currency: row.currency },
    reservation: { reservation_id: row.reservation_id, status: row.reservation_status, expires_at: row.reservation_expires_at.toISOString() },
    prepared_at: row.prepared_at.toISOString(), ...(row.store_version === null ? {} : { store_version: row.store_version }),
  };
}
/** An explicit projection: never serialize credential, principal, internal evidence or SQL rows. */
export async function readState(repository: SessionRepository, owner: Identity, dialogueSeconds: number, checkoutReadiness?: CheckoutReadiness): Promise<State> {
  // READ COMMITTED plus the session lock serializes dialogue recreation; a
  // separate repeatable snapshot keeps current/paid versions and money coherent.
  await transaction(repository.pool, client => repository.ensureDialogue(client, owner, dialogueSeconds));
  const projection = await transaction(repository.pool, async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const session = await repository.liveGuest(client, owner);
    const conversation = (await client.query<{ id: string }>(`SELECT id FROM conversations
      WHERE store_id=$1 AND principal_id=$2 AND expires_at>clock_timestamp() ORDER BY created_at DESC,id LIMIT 1`, [owner.storeId, owner.principalId])).rows[0];
    const messages = (await client.query<{ id: string; role: 'user' | 'assistant'; content: { text?: string; product_view?: components['schemas']['OwnerMessage']['product_view'] } | string; created_at: Date }>(`SELECT id,role,content,created_at FROM messages
      WHERE conversation_id=$1 AND role IN ('user','assistant') ORDER BY created_at,id`, [conversation.id])).rows.map(row => ({
      id: row.id, role: row.role, text: typeof row.content === 'string' ? row.content : row.content.text ?? '',
      created_at: row.created_at.toISOString(),
      ...(typeof row.content === 'object' && row.content.product_view ? { product_view: row.content.product_view } : {}),
    }));
    const cartRow = (await client.query<{ id: string; revision: string; items: State['cart']['items'] }>(`SELECT id,revision,items FROM carts
      WHERE store_id=$1 AND principal_id=$2 AND conversation_id=$3 ORDER BY id LIMIT 1`, [owner.storeId, owner.principalId, conversation.id])).rows[0];
    const revision = Number(cartRow.revision);
    if (!Number.isSafeInteger(revision)) throw new Error('Cart revision overflow');
    const rows = (await client.query<{ id: string; current_version_id: string; paid_version_id: string | null; status: Order['status'] }>(`SELECT id,current_version_id,paid_version_id,status FROM logical_orders
      WHERE store_id=$1 AND principal_id=$2 AND current_version_id IS NOT NULL ORDER BY created_at,id`, [owner.storeId, owner.principalId])).rows;
    const orders: Order[] = [];
    for (const row of rows) {
      const consent = (await client.query('SELECT 1 FROM consents WHERE logical_order_id=$1 AND order_version_id=$2 AND store_id=$3 AND principal_id=$4', [row.id, row.current_version_id, owner.storeId, owner.principalId])).rowCount;
      const attemptRow = (await client.query<{ id: string; order_version_id: string; status: Attempt['status']; expected_minor: string; currency: string; payment_url: string | null }>(`SELECT id,order_version_id,status,expected_minor,currency,payment_url
        FROM payment_attempts WHERE logical_order_id=$1 AND store_id=$2 AND principal_id=$3 ORDER BY created_at DESC,id DESC LIMIT 1`, [row.id, owner.storeId, owner.principalId])).rows[0];
      const attempt: Attempt | undefined = attemptRow ? {
        id: attemptRow.id, order_id: row.id, logical_order_id: row.id, version_id: attemptRow.order_version_id, order_version_id: attemptRow.order_version_id,
        status: attemptRow.status, amount: { minor: attemptRow.expected_minor, currency: attemptRow.currency },
        ...(attemptRow.payment_url ? { payment_url: attemptRow.payment_url } : {}),
      } : undefined;
      const refunds = (await client.query<{ id: string; provider_refund_id: string; provider_payment_id: string; amount_minor: string; currency: string; status: Refund['status']; provider_occurred_at: Date | null }>(`SELECT r.id,r.provider_refund_id,p.provider_payment_id,r.amount_minor,r.currency,r.status,r.provider_occurred_at
        FROM refunds r JOIN payment_attempts p ON (p.logical_order_id,p.id)=(r.logical_order_id,r.payment_attempt_id)
        WHERE r.logical_order_id=$1 AND r.store_id=$2 AND p.principal_id=$3 ORDER BY r.created_at,r.id`, [row.id, owner.storeId, owner.principalId])).rows.map(refund => ({
        id: refund.id, provider_refund_id: refund.provider_refund_id, payment_id: refund.provider_payment_id, order_id: row.id,
        amount: { minor: refund.amount_minor, currency: refund.currency }, status: refund.status,
        ...(refund.provider_occurred_at ? { occurred_at: refund.provider_occurred_at.toISOString() } : {}),
      }));
      const delivery = row.paid_version_id ? (await client.query<{ status: Order['delivery_status']; ack: Order['business_ack'] | null }>(`SELECT status,ack FROM outbox
        WHERE logical_order_id=$1 AND order_version_id=$2 AND type='payment.succeeded'`, [row.id, row.paid_version_id])).rows[0] : undefined;
      orders.push({
        id: row.id, logical_order_id: row.id, version_id: row.current_version_id, current_version_id: row.current_version_id,
        paid_version_id: row.paid_version_id, status: row.status, snapshot: await snapshot(client, row.id, row.current_version_id),
        consent: consent ? 'confirmed' : 'none', refunds,
        ...(attempt ? { attempt } : {}), ...(row.paid_version_id ? { paid_snapshot: await snapshot(client, row.id, row.paid_version_id) } : {}),
        ...(delivery ? { delivery_status: delivery.status, ...(delivery.ack ? { business_ack: delivery.ack } : {}) } : {}),
      });
    }
    const capabilities = (await client.query<{ capability: string; status: string; reason: string | null }>(`SELECT c.capability,c.status,c.reason
      FROM integration_capabilities c JOIN integration_versions v ON v.id=c.integration_version_id
      WHERE v.store_id=$1 AND v.status='active'`, [owner.storeId])).rows;
    // Every required store capability must be explicitly supported. Provider
    // readiness is separately owned; never advertise checkout on store evidence alone.
    const required = ['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order', 'deliver_event'];
    const available = required.every(name => capabilities.some(c => c.capability === name && c.status === 'supported'));
    const state: State = {
      session: { expires_at: session.expires_at.toISOString(), dialogue_retention_days: Math.ceil(dialogueSeconds / 86400) },
      conversation: { id: conversation.id, messages }, cart: { id: cartRow.id, revision, items: cartRow.items }, orders,
      capabilities: { checkout_available: false, checkout_reason: available ? 'Payment contract unavailable' : 'Integration unavailable', price_history: capabilities.some(c => c.capability === 'price_history' && c.status === 'supported') },
    };
    return { state, available };
  });
  if (projection.available && checkoutReadiness) {
    try {
      const readiness = await checkoutReadiness();
      projection.state.capabilities.checkout_available = readiness.available === true;
      projection.state.capabilities.checkout_reason = readiness.available === true ? '' : typeof readiness.reason === 'string' ? readiness.reason : 'Payment readiness unavailable';
    } catch { projection.state.capabilities.checkout_reason = 'Payment readiness unavailable'; }
  }
  return projection.state;
}
