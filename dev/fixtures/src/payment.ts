/** Deliberately invented INTERNAL profile. No claim about YooKassa MCP fields/auth. */
import { canonical, money, requireValue, rub, state, textId, type Data } from './state.js';
function notify(kind: string, value: Data) {
  if (state.faults.missed_callback) return;
  state.counters.callback++;
  state.callbacks.push({ notification_id: `notification-${state.counters.callback}`, type: kind, id: value.id,
    correlation: value.correlation, amount: value.amount,
    // Test marker only, never a production signature/authentication scheme.
    marker: state.faults.forged_callback ? 'forged' : `synthetic:${value.id}` });
}
export function paymentMutation(path: string, body: Data, key: string): Data {
  if (path === '/callbacks/verify') {
    const value = body.type === 'payment.succeeded' ? state.payments[body.id] : body.type === 'refund.succeeded' ? state.refunds[body.id] : null;
    requireValue(value && body.marker === `synthetic:${value.id}` && body.correlation === value.correlation && canonical(body.amount) === canonical(value.amount), 'forged_notification', 403);
    return { verified: true, snapshot: structuredClone(value), profile: 'synthetic-internal-only' };
  }
  if (path === '/payments') {
    requireValue(textId(body.attempt_id) && textId(body.logical_order_id) && textId(body.order_version_id) && textId(body.correlation), 'attempt_context_required');
    requireValue(money(body.amount) > 0n, 'positive_amount_required');
    requireValue(!Object.values(state.payments).some((p: any) => p.correlation === body.correlation || p.attempt_id === body.attempt_id), 'attempt_conflict', 409);
    state.counters.provider++;
    const id = `payment-${state.counters.provider}`;
    const result = { ...structuredClone(body), id, operation_key: key, status: state.faults.payment_pending ? 'pending' : 'succeeded',
      payment_url: `https://payment.fixture.invalid/pay/${id}`, created_at: state.now,
      expires_at: new Date(Date.parse(state.now) + 3600000).toISOString(), profile: 'synthetic-internal-only' };
    state.payments[id] = result;
    if (result.status === 'succeeded') notify('payment.succeeded', result);
    return result;
  }
  if (path === '/payments/settle') {
    const payment = state.payments[body.payment_id];
    requireValue(payment, 'not_found', 404);
    if (payment.status !== 'succeeded') { payment.status = 'succeeded'; notify('payment.succeeded', payment); }
    return structuredClone(payment);
  }
  requireValue(path === '/refunds', 'unsupported_operation', 404);
  const payment = state.payments[body.payment_id];
  requireValue(payment && payment.status === 'succeeded', 'succeeded_payment_required', 409);
  requireValue(textId(body.refund_id), 'refund_id_required');
  const prior = state.refunds[body.refund_id];
  if (prior) {
    requireValue(state.refund_inputs[body.refund_id] === canonical(body), 'refund_conflict', 409);
    return structuredClone(prior);
  }
  const refunded = Object.values(state.refunds).filter((r: any) => r.payment_id === payment.id).reduce((sum: bigint, r: any) => sum + money(r.amount), 0n);
  const remaining = money(payment.amount) - refunded;
  const amount = state.faults.full_refund ? rub(remaining) : state.faults.partial_refund ? rub(remaining / 2n) : body.amount;
  const minor = money(amount);
  requireValue(minor > 0n && minor <= remaining, 'refund_cap_exceeded', 409);
  const result = { id: body.refund_id, payment_id: payment.id, correlation: payment.correlation, amount, status: 'succeeded', occurred_at: state.now, profile: 'synthetic-internal-only' };
  state.refunds[result.id] = result;
  state.refund_inputs[result.id] = canonical(body);
  state.counters.refund++;
  state.counters.refunded_minor = String(BigInt(state.counters.refunded_minor) + minor);
  notify('refund.succeeded', result);
  return result;
}
export function visiblePayments(): Data[] {
  const hidden = new Set(Object.values(state.barriers).filter((b: any) => b.hide_until_release && b.phase === 'after_effect' && b.status !== 'released').flatMap((b: any) => (b.requests ?? []).map((r: any) => r.result?.id)));
  return (Object.values(state.payments) as Data[]).filter(payment => !hidden.has(payment.id));
}
