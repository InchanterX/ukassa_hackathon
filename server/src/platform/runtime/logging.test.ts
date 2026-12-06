import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { installCorrelation } from './logging.js';
import type { PaymentAttempt } from '../../modules/payment-provider/validation.js';

const canaries = {
  secret: 'CANARY_SECRET', token: 'CANARY_TOKEN', cookie: 'CANARY_COOKIE',
  session_id: 'CANARY_SESSION', principal_id: 'CANARY_PRINCIPAL',
  dialogue: 'CANARY_DIALOGUE', password: 'CANARY_PASSWORD',
};
function fixture() {
  let output = '';
  const stream = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
  const app = Fastify({ disableRequestLogging: true, logger: { stream } });
  installCorrelation(app);
  return { app, logs: () => output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), raw: () => output };
}

it('joins HTTP, MCP, payment create/reconcile and outbox by immutable order/version IDs without logging payloads', async () => {
  const { app, logs, raw } = fixture();
  const snapshot = { logical_order_id: 'order-A', version_id: 'version-A', integration_version_id: 'integration-A', ...canaries };
  const execute = vi.fn(async () => snapshot);
  app.decorate('integration', { execute } as never);
  const bound = Object.freeze({ execute: vi.fn(async () => app.integration.execute('integration-A', 'prepare_order', canaries, { kind: 'owner', storeId: 'store', principalId: 'CANARY_PRINCIPAL' })) });
  app.decorate('storeTools', Object.freeze({ forAgent: () => bound, forBrowser: () => bound, forMachine: () => bound }) as never);
  const attempt = { attemptId: 'attempt-A', logicalOrderId: 'order-A', orderVersionId: 'version-A', idempotencyKey: 'CANARY_KEY', correlation: 'CANARY_CORRELATION', ...canaries } as unknown as PaymentAttempt;
  const create = vi.fn(async () => ({ kind: 'unknown', sent: false, token: 'CANARY_PROVIDER_TOKEN' }));
  const reconcile = vi.fn(async () => ({ kind: 'unresolved', token: 'CANARY_PROVIDER_TOKEN' }));
  app.decorate('paymentProvider', { create, reconcile } as never);
  app.post('/work', async request => {
    const result = await app.storeTools.forMachine(request).execute('prepare_order', request.body);
    await app.paymentProvider.create(attempt);
    return result;
  });
  // The protected report is returned through its existing authorization layer;
  // runtime must never inspect or copy it to stdout.
  app.get('/operator-report', async () => ({ ...canaries, plan: { dialogue: 'CANARY_REPORT' } }));
  try {
    const response = await app.inject({ method: 'POST', url: '/work?token=CANARY_QUERY', headers: { cookie: 'session=CANARY_COOKIE', authorization: 'Bearer CANARY_AUTH', 'mcp-session-id': 'CANARY_MCP_SESSION' }, payload: canaries });
    expect(response.json()).toEqual(snapshot);
    expect(create).toHaveBeenCalledWith(attempt);
    await app.paymentProvider.reconcile(attempt);
    const event = { event_id: 'event-A', logical_order_id: 'order-A', order_version_id: 'version-A', ...canaries };
    await app.integration.execute('integration-A', 'deliver_event', event, { kind: 'financial-worker', storeId: 'store' });
    await app.inject('/operator-report');
    const trace = logs();
    const tool = trace.find(line => line.event === 'tool.completed');
    expect(tool).toMatchObject({ transport: 'mcp', operation: 'prepare_order', request_id: expect.any(String), order_id: 'order-A', order_version_id: 'version-A', integration_version_id: 'integration-A' });
    expect(trace.find(line => line.event === 'payment.create.completed')).toMatchObject({ request_id: tool.request_id, order_id: 'order-A', order_version_id: 'version-A', attempt_id: 'attempt-A' });
    expect(trace.find(line => line.event === 'payment.reconcile.completed')).toMatchObject({ order_id: 'order-A', order_version_id: 'version-A', attempt_id: 'attempt-A' });
    const delivery = trace.find(line => line.event === 'outbox.delivery.started');
    expect(delivery).toMatchObject({ event_id: 'event-A', order_id: 'order-A', order_version_id: 'version-A', integration_version_id: 'integration-A' });
    expect(delivery).not.toHaveProperty('request_id');
    expect(trace.find(line => line.event === 'http.completed' && line.request_id === tool.request_id)).toMatchObject({ status_code: 200 });
    expect(raw()).not.toContain('CANARY_');
  } finally { await app.close(); }
});

it('keeps concurrent request metadata isolated and preserves errors without serializing them', async () => {
  const { app, logs, raw } = fixture();
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const error = new Error('CANARY_ERROR');
  app.decorate('integration', { async execute(_version: unknown, _op: unknown, input: unknown) {
    if (input === 'fail') throw error;
    if (input === 'slow') { started(); await wait; }
    return { logical_order_id: input, integration_version_id: 'integration-A', ...canaries };
  } } as never);
  app.get('/:order', async request => app.integration.execute('integration-A', 'get_order', (request.params as { order: string }).order, { kind: 'owner', storeId: 'store', principalId: 'guest' }));
  try {
    const slow = app.inject('/slow');
    const pending = slow.then(response => response);
    await entered;
    await app.inject('/fast');
    release();
    await pending;
    await expect(app.integration.execute('integration-A', 'get_order', 'fail', { kind: 'owner', storeId: 'store', principalId: 'guest' })).rejects.toBe(error);
    const completed = logs().filter(line => line.event === 'http.completed');
    expect(completed.map(line => line.order_id)).toEqual(['fast', 'slow']);
    expect(new Set(completed.map(line => line.request_id)).size).toBe(2);
    expect(raw()).not.toContain('CANARY_');
  } finally { release(); await app.close(); }
});

it('logs a failed durable delivery using only its technical identifiers', async () => {
  const { app, logs, raw } = fixture();
  const error = new Error('CANARY_ERROR_WITH_CREDENTIALS');
  app.decorate('integration', { execute: async () => { throw error; } } as never);
  try {
    await app.ready();
    await expect(app.integration.execute('integration-A', 'deliver_event', { event_id: 'event-A', logical_order_id: 'order-A', order_version_id: 'version-A', ...canaries }, { kind: 'financial-worker', storeId: 'store' })).rejects.toBe(error);
    expect(logs().map(line => ({ event: line.event, event_id: line.event_id }))).toEqual([
      { event: 'outbox.delivery.started', event_id: 'event-A' }, { event: 'outbox.delivery.failed', event_id: 'event-A' },
    ]);
    expect(raw()).not.toContain('CANARY_');
  } finally { await app.close(); }
});

it('projects only successful order/attempt response identifiers, including original A while current is B', async () => {
  const { app, logs, raw } = fixture();
  const order = { logical_order_id: 'order-A', version_id: 'version-B', snapshot: { integration_version_id: 'integration-B', ...canaries },
    attempt: { id: 'attempt-A', logical_order_id: 'order-A', order_version_id: 'version-A', ...canaries }, ...canaries };
  app.get('/api/orders/:order_id', async (_request, reply) => {
    return reply.send(order);
  });
  app.post('/api/orders/:order_id/payment', async (_request, reply) => reply.code(403).send({ ...order, logical_order_id: 'CANARY_FORBIDDEN_ORDER' }));
  try {
    expect((await app.inject('/api/orders/order-A')).json()).toEqual(order);
    await app.inject({ method: 'POST', url: '/api/orders/foreign/payment' });
    const correlated = logs().filter(line => line.event === 'http.order.completed');
    expect(correlated).toHaveLength(1);
    expect(correlated[0]).toMatchObject({ order_id: 'order-A', order_version_id: 'version-B', integration_version_id: 'integration-B', request_id: expect.any(String) });
    const attempt = logs().find(line => line.event === 'http.attempt.completed');
    expect(attempt).toMatchObject({ order_id: 'order-A', order_version_id: 'version-A', attempt_id: 'attempt-A', request_id: correlated[0].request_id });
    expect(attempt).not.toHaveProperty('integration_version_id');
    expect(raw()).not.toContain('CANARY_');
  } finally { await app.close(); }
});

it('records provider attempt identifiers before a lost reply and preserves the private error', async () => {
  const { app, logs, raw } = fixture();
  const error = new Error('CANARY_PROVIDER_ERROR');
  let release!: () => void;
  const pending = new Promise<never>((_resolve, reject) => { release = () => reject(error); });
  app.decorate('paymentProvider', { create: () => pending, reconcile: async () => { throw error; } } as never);
  const attempt = { attemptId: 'attempt-A', logicalOrderId: 'order-A', orderVersionId: 'version-A', idempotencyKey: 'CANARY_KEY', correlation: 'CANARY_CORRELATION', ...canaries } as unknown as PaymentAttempt;
  try {
    await app.ready();
    const outcome = app.paymentProvider.create(attempt);
    expect(logs().map(line => line.event)).toEqual(['payment.create.started']);
    expect(logs()[0]).toMatchObject({ order_id: 'order-A', order_version_id: 'version-A', attempt_id: 'attempt-A' });
    const failed = expect(outcome).rejects.toBe(error);
    release();
    await failed;
    await expect(app.paymentProvider.reconcile(attempt)).rejects.toBe(error);
    expect(logs().map(line => line.event)).toEqual(['payment.create.started', 'payment.create.failed', 'payment.reconcile.started', 'payment.reconcile.failed']);
    expect(raw()).not.toContain('CANARY_');
  } finally { release(); await app.close(); }
});
