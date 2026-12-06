import { expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import providerModule, { createPaymentProvider, fingerprintAttempt, httpsUrl, identifier, money, validatePaymentSnapshot, type PaymentAttempt, type PaymentSnapshot } from './index.js';

const input = {
  attemptId: 'attempt-A', logicalOrderId: 'order-1', orderVersionId: 'version-A',
  idempotencyKey: 'key-A', correlation: 'correlation-A', money: { minor: '120000', currency: 'RUB' },
  returnUrl: 'https://shop.example/return',
};
const attempt: PaymentAttempt = { ...input, requestFingerprint: fingerprintAttempt(input) };
const snapshot: PaymentSnapshot = {
  providerPaymentId: 'provider-A', correlation: 'correlation-A', money: { minor: '120000', currency: 'RUB' },
  status: 'pending', paymentUrl: 'https://pay.example/checkout/opaque', expiresAt: '2026-12-03T22:00:00Z',
  verification: { method: 'authenticated_read', evidenceRef: `sha256:${'a'.repeat(64)}#read-A` },
};
const options = { currencies: ['RUB'], paymentHosts: ['pay.example'] };

it('registers an unavailable provider without blocking independent application routes', async () => {
  const app = await buildApp({ publicOrigin: 'https://shop.example', port: 8080, host: '127.0.0.1' }, [providerModule]);
  try {
    expect(app.paymentProvider.capabilities()).toMatchObject({ verified: false, checkout: false, evidenceRef: null });
    expect((await app.inject({ url: '/health/live' })).statusCode).toBe(200);
  } finally { await app.close(); }
});
it('missing evidence, repeated calls, recovery and notifications cannot produce financial proof or network effects', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('must never send'));
  try {
    const provider = createPaymentProvider({ publicOrigin: 'https://shop.example' });
    expect(await provider.create(attempt)).toEqual({ kind: 'unknown', reason: 'payment_contract_unverified', sent: false });
    expect(await provider.create(attempt)).toMatchObject({ kind: 'unknown', sent: false });
    expect(await provider.reconcile(attempt)).toMatchObject({ kind: 'unresolved' });
    expect(await provider.refunds(snapshot)).toMatchObject({ verified: false, snapshots: [], complete: false });
    for (const body of [snapshot, { ...snapshot, providerPaymentId: 'foreign-payment', money: { minor: '1', currency: 'USD' } }]) {
      expect(await provider.verifyNotification({ rawBody: Buffer.from(JSON.stringify(body)), headers: { authorization: 'Bearer forged' } })).toEqual({ kind: 'rejected', reason: 'payment_contract_unverified' });
    }
    expect(await provider.verifyNotification({ rawBody: new Uint8Array(65537), headers: {} })).toMatchObject({ kind: 'rejected', reason: 'notification_too_large' });
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});
it.each(['money', 'correlation', 'orderVersionId', 'returnUrl', 'logicalOrderId', 'idempotencyKey'])('rejects changed %s against the persisted fingerprint before network', async field => {
  const network = vi.spyOn(globalThis, 'fetch');
  try {
    const changed = { ...attempt, [field]: field === 'money' ? { minor: '119999', currency: 'RUB' } : field === 'returnUrl' ? 'https://shop.example/other' : 'different' };
    await expect(createPaymentProvider({ publicOrigin: 'https://shop.example' }).create(changed)).rejects.toMatchObject({ code: 'payment_args_conflict' });
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});
it.each([
  { minor: 120000, currency: 'RUB' }, { minor: '-1', currency: 'RUB' }, { minor: '01', currency: 'RUB' },
  { minor: '1.00', currency: 'RUB' }, { minor: '9223372036854775808', currency: 'RUB' },
  { minor: '1', currency: 'USD' }, { minor: '1', currency: 'rub' }, { minor: '1', currency: 'RUB', extra: true },
])('rejects inexact, overflowing, unknown-currency or malformed Money %j', value => {
  expect(() => money(value, ['RUB'])).toThrow('invalid_payment_data');
});
it('preserves exact Money and immutable IDs', () => {
  expect(money({ minor: '9223372036854775807', currency: 'RUB' }, ['RUB'])).toEqual({ minor: '9223372036854775807', currency: 'RUB' });
  expect(identifier('Provider-ID_123:ABC')).toBe('Provider-ID_123:ABC');
  for (const value of ['', ' provider-A', 'provider-A\n', '../secret', 123]) expect(() => identifier(value)).toThrow('invalid_payment_data');
});
it.each([
  'http://pay.example/checkout', 'https://pay.example.evil/checkout', 'https://user:pass@pay.example/checkout',
  'javascript:alert(1)', 'https://pay.example:8443/checkout', 'https://pay.example/checkout#secret', 'https://pay.example\\@evil/checkout',
])('rejects unsafe payment destination %s', value => {
  expect(() => httpsUrl(value, ['pay.example'])).toThrow('invalid_payment_data');
});
it('validates ID, exact Money, correlation, status, evidence, expiry and proven destination on authenticated snapshots', () => {
  expect(validatePaymentSnapshot(snapshot, attempt, options)).toEqual(snapshot);
  const bound = { ...attempt, providerPaymentId: 'provider-A' };
  for (const patch of [
    { providerPaymentId: 'provider-B' }, { correlation: 'correlation-B' },
    { money: { minor: '120001', currency: 'RUB' } }, { money: { minor: '120000', currency: 'USD' } },
    { status: 'paid' }, { verification: { method: 'browser_redirect', evidenceRef: 'untrusted' } },
    { expiresAt: 'reservation-default' }, { expiresAt: '2026-02-31T22:00:00Z' }, { paymentUrl: 'https://evil.example/checkout' },
  ]) expect(() => validatePaymentSnapshot({ ...snapshot, ...patch } as PaymentSnapshot, bound, options)).toThrow('invalid_payment_data');
});
it('does not disclose raw sensitive input in validation diagnostics', async () => {
  const secret = 'private-cookie-or-token';
  await expect(createPaymentProvider({ publicOrigin: 'https://shop.example' }).create({ ...attempt, returnUrl: `https://${secret}@evil.example/` })).rejects.toMatchObject({ message: 'invalid_payment_data' });
});
