import { createHash } from 'node:crypto';
import type { Money } from '../../generated/store-tools.js';

/** No provider error text, input or URL is interpolated into public errors. */
export class PaymentContractError extends Error {
  constructor(public readonly code: 'invalid_payment_data' | 'payment_args_conflict') {
    super(code);
    this.name = 'PaymentContractError';
  }
}
const invalid = (): never => { throw new PaymentContractError('invalid_payment_data'); };
export function identifier(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value)) invalid();
  return value as string; // Preserve provider IDs exactly; never trim/coerce/case-fold.
}
export function money(value: unknown, currencies: readonly string[]): Money {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const item = value as Record<string, unknown>;
  if (Object.keys(item).sort().join(',') !== 'currency,minor' ||
      typeof item.minor !== 'string' || !/^(0|[1-9][0-9]*)$/.test(item.minor) ||
      item.minor.length > 19 || BigInt(item.minor) > 9223372036854775807n ||
      typeof item.currency !== 'string' || !/^[A-Z]{3}$/.test(item.currency) ||
      !currencies.includes(item.currency)) return invalid();
  return { minor: item.minor, currency: item.currency };
}
export function httpsUrl(value: unknown, allowedHosts: readonly string[]): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\\\u0000-\u001f]/.test(value)) return invalid();
  let url: URL;
  try { url = new URL(value); } catch { return invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      (url.port && url.port !== '443') || !allowedHosts.includes(url.hostname)) return invalid();
  return value;
}
export interface PaymentAttempt {
  attemptId: string;
  logicalOrderId: string;
  orderVersionId: string;
  idempotencyKey: string;
  correlation: string;
  money: Money;
  returnUrl: string;
  /** Persisted atomically with the key before any network I/O; owned by payments/PG. */
  requestFingerprint: string;
  providerPaymentId?: string;
}
export function fingerprintAttempt(attempt: Omit<PaymentAttempt, 'requestFingerprint' | 'providerPaymentId'>): string {
  // Fixed tuple avoids property order and JSON numeric/coercion ambiguity.
  return createHash('sha256').update(JSON.stringify([
    attempt.attemptId, attempt.logicalOrderId, attempt.orderVersionId,
    attempt.idempotencyKey, attempt.correlation, attempt.money.minor,
    attempt.money.currency, attempt.returnUrl,
  ])).digest('hex');
}
export function validateAttempt(attempt: PaymentAttempt, publicOrigin: string, currencies: readonly string[]): void {
  for (const id of [attempt.attemptId, attempt.logicalOrderId, attempt.orderVersionId, attempt.idempotencyKey, attempt.correlation]) identifier(id);
  if (attempt.providerPaymentId !== undefined) identifier(attempt.providerPaymentId);
  const expected = money(attempt.money, currencies);
  if (expected.minor === '0') invalid();
  const origin = new URL(publicOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== publicOrigin) invalid();
  httpsUrl(attempt.returnUrl, [origin.hostname]);
  if (new URL(attempt.returnUrl).origin !== origin.origin) invalid();
  if (attempt.requestFingerprint !== fingerprintAttempt(attempt)) throw new PaymentContractError('payment_args_conflict');
}
export interface PaymentSnapshot {
  providerPaymentId: string;
  correlation: string;
  money: Money;
  status: 'pending' | 'succeeded' | 'canceled';
  paymentUrl?: string;
  expiresAt?: string;
  verification: { method: 'authenticated_read' | 'authenticated_callback'; evidenceRef: string };
}
/** Used only after a future observed mapping authenticates the upstream result. */
export function validatePaymentSnapshot(snapshot: PaymentSnapshot, attempt: PaymentAttempt, options: {
  currencies: readonly string[]; paymentHosts: readonly string[];
}): PaymentSnapshot {
  identifier(snapshot.providerPaymentId);
  identifier(snapshot.correlation);
  if (snapshot.correlation !== attempt.correlation ||
      (attempt.providerPaymentId !== undefined && snapshot.providerPaymentId !== attempt.providerPaymentId)) invalid();
  const amount = money(snapshot.money, options.currencies);
  if (amount.minor !== attempt.money.minor || amount.currency !== attempt.money.currency ||
      !['pending', 'succeeded', 'canceled'].includes(snapshot.status)) invalid();
  if (!snapshot.verification || !['authenticated_read', 'authenticated_callback'].includes(snapshot.verification.method) ||
      !/^sha256:[a-f0-9]{64}#[A-Za-z0-9_.:-]+$/.test(snapshot.verification.evidenceRef)) invalid();
  if (snapshot.paymentUrl !== undefined) httpsUrl(snapshot.paymentUrl, options.paymentHosts);
  if (snapshot.expiresAt !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(snapshot.expiresAt) || (!Number.isFinite(Date.parse(snapshot.expiresAt)) || new Date(snapshot.expiresAt).toISOString().slice(0, 19) !== snapshot.expiresAt.slice(0, 19)))) invalid();
  return structuredClone(snapshot);
}
