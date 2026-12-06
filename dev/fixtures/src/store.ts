import { canonical, Failure, money, requireValue, rub, state, textId, type Data } from './state.js';

export function productView(p: Data): Data {
  const { id, stock, history, ...details } = p;
  return { ...details, product_id: id, availability: state.inventory[id].available > 0 ? 'available' : 'unavailable', url: `https://store.fixture.invalid/products/${id}` };
}
export function products(): Data[] { return state.seed.products.map(productView); }
function price(p: Data): Data {
  return rub(money(p.price) + (state.faults.price_before_consent ? 10000n : 0n));
}
function quote(body: Data, key: string): Data {
  requireValue(Array.isArray(body.items) && body.items.length > 0 && body.items.length <= 100, 'items_required');
  requireValue(textId(body.logical_order_id) && textId(body.version_id), 'order_context_required');
  requireValue(body.fulfillment && ['pickup', 'delivery'].includes(body.fulfillment.method), 'invalid_fulfillment');
  requireValue(Number.isInteger(body.requested_ttl_seconds) && body.requested_ttl_seconds > 0 && body.requested_ttl_seconds <= 86400, 'invalid_ttl');
  const seen = new Set();
  const lines = body.items.map((item: Data) => {
    requireValue(textId(item.product_id) && !seen.has(item.product_id) && Number.isInteger(item.quantity) && item.quantity > 0 && item.quantity <= 1000, 'invalid_item');
    seen.add(item.product_id);
    requireValue(item.variant_id === undefined, 'unknown_variant');
    const p = state.seed.products.find((p: Data) => p.id === item.product_id);
    requireValue(p, 'product_not_found', 404);
    requireValue(state.inventory[p.id].available >= item.quantity, 'insufficient_stock', 409);
    const unit = price(p);
    return { product_id: p.id, name: p.name, quantity: item.quantity, unit_price: unit, line_total: rub(money(unit) * BigInt(item.quantity)), ingredients: p.ingredients };
  });
  const fee = state.seed.fulfillment[body.fulfillment.method];
  const total = rub(lines.reduce((sum: bigint, line: Data) => sum + money(line.line_total), money(fee)));
  return { estimate_key: `estimate-${Object.keys(state.estimates).length + 1}`, operation_key: key,
    logical_order_id: body.logical_order_id, version_id: body.version_id, lines, fulfillment: body.fulfillment,
    delivery_fee: fee, total, requested_ttl_seconds: body.requested_ttl_seconds, calculated_at: state.now };
}
export function expire() {
  for (const order of Object.values(state.orders) as Data[]) {
    if (order.reservation_status === 'active' && (state.faults.reserve_expired || Date.parse(order.expires_at) <= Date.parse(state.now))) release(order, 'expired');
  }
}
function release(order: Data, status: string) {
  if (order.reservation_status === 'active') {
    for (const line of order.lines) {
      const inventory = state.inventory[line.product_id];
      inventory.available += line.quantity; inventory.reserved -= line.quantity;
    }
    state.counters.release++;
  }
  order.reservation_status = status;
}
export function getOrder(id: string): Data {
  expire();
  const order = state.orders[id];
  requireValue(order, 'not_found', 404);
  const result = structuredClone(order);
  if (state.faults.price_after_consent) {
    result.total = rub(money(order.total) + 10000n);
    result.delivery_fee = rub(money(order.delivery_fee) + 10000n);
    result.store_version = `${order.store_version}-price-drift`;
  }
  return { ...result, checked_at: state.now };
}
export function storeMutation(path: string, body: Data, key: string): Data {
  expire();
  if (body.operation_key !== undefined) requireValue(body.operation_key === key, 'operation_key_mismatch', 409);
  if (path === '/calculate' || path === '/prepare') {
    requireValue(body.operation_key === key, 'operation_key_mismatch', 409);
    const estimate = quote(body, key);
    state.estimates[estimate.estimate_key] = { ...estimate, input: structuredClone(body) };
    if (path === '/calculate') return estimate;
    // A computes and reserves in one call; B transports the resulting key on allocate.
    return allocate(estimate);
  }
  if (path === '/allocate') {
    requireValue(textId(body.estimate_key), 'estimate_key_required');
    const estimate = state.estimates[body.estimate_key];
    requireValue(estimate && estimate.operation_key === key && body.operation_key === key, 'estimate_or_key_mismatch', 409);
    requireValue(body.logical_order_id === estimate.logical_order_id && body.version_id === estimate.version_id, 'estimate_context_mismatch', 409);
    return allocate(estimate);
  }
  const id = body.external_order_id;
  const order = state.orders[id];
  requireValue(order, 'not_found', 404);
  if (path === '/cancel') {
    requireValue(textId(body.reason), 'reason_required');
    requireValue(order.reservation_status !== 'committed', 'already_committed', 409);
    requireValue(order.reservation_status !== 'expired', 'reserve_expired', 409);
    release(order, 'released');
    order.store_status = 'canceled';
    return { external_order_id: id, canceled: true, reservation_status: order.reservation_status };
  }
  requireValue(path === '/events' && textId(body.event_id) && textId(body.payment_id), 'invalid_event');
  requireValue(body.local_order_id === order.logical_order_id && body.logical_order_id === order.logical_order_id && body.order_version_id === order.version_id, 'event_context_mismatch', 409);
  requireValue(['payment.succeeded', 'refund.succeeded'].includes(body.type), 'unsupported_event');
  money(body.amount);
  const prior = state.events[body.event_id];
  if (prior) {
    requireValue(prior.fingerprint === canonical(body), 'event_conflict', 409);
    return { ...prior.result, result: 'already_processed' };
  }
  let result: Data;
  if (body.type === 'refund.succeeded') {
    requireValue(textId(body.refund_id), 'refund_id_required');
    const previous = Object.values(state.events).find((event: any) => event.input.type === body.type && event.input.refund_id === body.refund_id) as Data | undefined;
    if (previous) {
      requireValue(previous.input.payment_id === body.payment_id && canonical(previous.input.amount) === canonical(body.amount) && previous.input.external_order_id === id, 'refund_conflict', 409);
      result = { event_id: body.event_id, result: 'already_processed' };
    } else result = { event_id: body.event_id, result: 'processed' };
  } else {
    requireValue(canonical(body.amount) === canonical(order.total), 'event_amount_mismatch', 409);
    if (order.payment_id) requireValue(order.payment_id === body.payment_id, 'payment_conflict', 409);
    const fulfilled = order.reservation_status === 'committed' || (order.reservation_status === 'active' && !state.faults.cannot_fulfill);
    if (fulfilled && order.reservation_status !== 'committed') {
      for (const line of order.lines) {
        state.inventory[line.product_id].reserved -= line.quantity;
        state.inventory[line.product_id].committed += line.quantity;
        state.counters.stock_units += line.quantity;
      }
      order.reservation_status = 'committed'; state.counters.stock++; state.counters.fulfillment++;
    } else if (!fulfilled && order.reservation_status === 'active') release(order, 'released');
    order.payment_id = body.payment_id;
    order.store_status = fulfilled ? 'fulfilled' : 'cannot_fulfill';
    result = { event_id: body.event_id, result: 'processed', fulfillment_outcome: order.store_status, reservation_status: order.reservation_status,
      ...(!fulfilled ? { reason: order.reservation_status === 'expired' ? 'reserve_expired' : 'synthetic_unavailable' } : {}) };
  }
  state.events[body.event_id] = { fingerprint: canonical(body), input: structuredClone(body), result: structuredClone(result), reservation_id: order.reservation_id };
  state.counters.delivery++;
  return result;
}
function allocate(estimate: Data): Data {
  for (const line of estimate.lines) requireValue(state.inventory[line.product_id].available >= line.quantity, 'insufficient_stock', 409);
  // Immutable version cannot accidentally acquire a second reserve under a fresh key.
  requireValue(!Object.values(state.orders).some((o: any) => o.logical_order_id === estimate.logical_order_id && o.version_id === estimate.version_id), 'version_already_reserved', 409);
  for (const line of estimate.lines) { state.inventory[line.product_id].available -= line.quantity; state.inventory[line.product_id].reserved += line.quantity; }
  state.counters.reserve++;
  const id = `order-${state.counters.reserve}`;
  const { requested_ttl_seconds, input, ...snapshot } = estimate;
  const result = { ...snapshot, external_order_id: id, local_order_id: estimate.logical_order_id,
    reservation_id: `reserve-${state.counters.reserve}`, reservation_status: 'active', store_status: 'reserved',
    expires_at: new Date(Date.parse(state.now) + requested_ttl_seconds * 1000).toISOString(), prepared_at: state.now, store_version: `store-${state.counters.reserve}` };
  state.orders[id] = result;
  return result;
}
