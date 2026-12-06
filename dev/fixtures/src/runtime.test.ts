import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeAll, expect, it } from 'vitest';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

type Data = Record<string, any>;
const execute = promisify(execFile);
const FIXTURE_TIMEOUT = 15_000;
const FIXTURE_RESTART_TIMEOUT = 30_000;
beforeAll(async () => { await execute('npm', ['run', 'build', '--workspace', '@ukassa/fixtures'], { timeout: 30000 }); }, 40000);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
async function fixture(role: string) {
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-fixture-'));
  const socket = createServer().listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  let child: ReturnType<typeof spawn>;
  let stderr = '';
  const base = `http://127.0.0.1:${port}`;
  async function start() {
    child = spawn(process.execPath, ['dev/fixtures/dist/index.js'], { env: { ...process.env, ROLE: role, PORT: String(port), FIXTURE_STATE_PATH: join(directory, 'state.json') }, stdio: 'pipe' });
    child.stderr!.on('data', data => { stderr += data; });
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      return fetch(base + '/health').then(r => r.status).catch(() => 0);
    }, { timeout: 10000, interval: 20 }).toBe(200);
  }
  async function stop(signal: NodeJS.Signals = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null) { child.kill(signal); await once(child, 'exit'); }
  }
  cleanups.push(async () => { await stop(); await rm(directory, { recursive: true, force: true }); });
  await start();
  const post = (path: string, value: unknown, key = 'original') => fetch(base + path, { method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' }, body: JSON.stringify(value) });
  const get = async (path: string) => (await fetch(base + path)).json();
  const control = async (path: string, body: Data) => { const response = await post('/__fixtures/' + path, body); expect(response.status).toBe(200); return response.json(); };
  return { base, post, get, control, restart: async (signal: NodeJS.Signals = 'SIGKILL') => { await stop(signal); await start(); } };
}
const orderArgs = (version = 'A', items = [{ product_id: 'pizza-vegetable', quantity: 1 }, { product_id: 'kvass', quantity: 2 }]) => ({ logical_order_id: 'logical-1', version_id: version, operation_key: 'original', items, fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 });
async function prepare(f: Awaited<ReturnType<typeof fixture>>, role: string, args = orderArgs(), key = 'original') {
  const body = { ...args, operation_key: key };
  if (role === 'store-a') { const r = await f.post('/prepare', body, key); expect(r.status).toBe(200); return r.json(); }
  const estimateResponse = await f.post('/calculate', body, key); expect(estimateResponse.status).toBe(200);
  const estimate = await estimateResponse.json();
  const r = await f.post('/allocate', { estimate_key: estimate.estimate_key, operation_key: key, logical_order_id: args.logical_order_id, version_id: args.version_id }, key);
  expect(r.status).toBe(200); return r.json();
}
const event = (o: Data, id = 'event-1') => ({ event_id: id, external_order_id: o.external_order_id, type: 'payment.succeeded', payment_id: 'payment-1', amount: o.total, local_order_id: o.logical_order_id, logical_order_id: o.logical_order_id, order_version_id: o.version_id });
const paymentArgs = { attempt_id: 'attempt-A', logical_order_id: 'logical-1', order_version_id: 'A', correlation: 'correlation-A', amount: { minor: '110000', currency: 'RUB' } };
const ajv = new Ajv({ strict: false }); addFormats(ajv);
async function schema(name: string) {
  const contract = JSON.parse(await readFile(`dev/fixtures/openapi/${name}.json`, 'utf8'));
  return (value: any, schemaName: string) => {
    const validate = ajv.compile({ ...contract.components.schemas[schemaName], components: contract.components });
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
  };
}
for (const role of ['store-a', 'store-b']) {
  it(`${role}: original estimate/key binding, replay/conflict, event dedup, stock accounting and restart`, async () => {
    const f = await fixture(role), valid = await schema(role);
    const first = await prepare(f, role); valid(first, 'StoreOrder');
    expect(first).toMatchObject({ estimate_key: 'estimate-1', operation_key: 'original', total: { minor: '110000', currency: 'RUB' }, reservation_id: 'reserve-1' });
    expect(await prepare(f, role)).toEqual(first);
    const changed = await f.post(role === 'store-a' ? '/prepare' : '/calculate', { ...orderArgs(), items: [{ product_id: 'kvass', quantity: 3 }] });
    expect(changed.status).toBe(409);
    if (role === 'store-b') {
      expect((await f.post('/allocate', { estimate_key: first.estimate_key, operation_key: 'other', logical_order_id: 'logical-1', version_id: 'A' }, 'other')).status).toBe(409);
      expect((await f.post('/allocate', { operation_key: 'missing', logical_order_id: 'logical-1', version_id: 'A' }, 'missing')).status).toBe(400);
    }
    const input = event(first);
    const ack = await (await f.post('/events', input, 'event-key')).json(); valid(ack, 'BusinessAck');
    expect(ack).toEqual({ event_id: 'event-1', result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' });
    expect(await (await f.post('/events', input, 'retry-key')).json()).toMatchObject({ result: 'already_processed', reservation_status: 'committed' });
    expect((await f.post('/events', { ...input, payment_id: 'other' }, 'bad-event')).status).toBe(409);
    expect((await f.post('/cancel', { external_order_id: first.external_order_id, operation_key: 'cancel', reason: 'test' }, 'cancel')).status).toBe(409);
    await f.restart();
    expect(await prepare(f, role)).toEqual(first);
    const state = await f.get('/__fixtures/state');
    expect(state.counters).toMatchObject({ reserve: 1, stock: 1, stock_units: 3, fulfillment: 1, delivery: 1 });
    expect(state.inventory.kvass).toEqual({ available: 18, reserved: 0, committed: 2 });
    const requests = state.journal.filter((j: Data) => j.action === 'effect' && ['/prepare', '/calculate', '/allocate'].includes(j.path));
    expect(requests.map((j: Data) => j.key)).toEqual(role === 'store-a' ? ['original'] : ['original', 'original']);
    expect(requests.at(-1)).toMatchObject({ logical_order_id: 'logical-1', version_id: 'A', reservation_id: 'reserve-1', estimate_key: 'estimate-1' });
  }, FIXTURE_RESTART_TIMEOUT);
  it(`${role}: refusal vs expiry, separate RefundAck, contradictory and lost acknowledgement`, async () => {
    const f = await fixture(role), valid = await schema(role);
    const order = await prepare(f, role);
    await f.control('faults', { cannot_fulfill: true });
    const ack = await (await f.post('/events', event(order), 'refused')).json(); valid(ack, 'BusinessAck');
    expect(ack).toMatchObject({ fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released', reason: 'synthetic_unavailable' });
    const refund = { ...event(order, 'refund-event'), type: 'refund.succeeded', refund_id: 'external-refund', amount: { minor: '10000', currency: 'RUB' } };
    const refundAck = await (await f.post('/events', refund, 'refund')).json(); valid(refundAck, 'RefundAck');
    expect(refundAck).toEqual({ event_id: 'refund-event', result: 'processed' });
    await f.control('reset', {});
    const second = await prepare(f, role);
    await f.control('time', { now: '2026-01-01T14:00:00Z' });
    expect(await (await f.post('/events', event(second), 'expired')).json()).toMatchObject({ fulfillment_outcome: 'cannot_fulfill', reservation_status: 'expired', reason: 'reserve_expired' });
    expect((await f.get('/__fixtures/state')).counters).toMatchObject({ stock: 0, release: 1, delivery: 1 });
    await f.control('reset', {});
    const third = await prepare(f, role);
    await f.control('faults', { lost_ack: true });
    await expect(f.post('/events', event(third), 'lost')).rejects.toThrow();
    await f.control('faults', { contradictory_ack: true });
    const malformed = await (await f.post('/events', event(third), 'retry')).json();
    expect(malformed).toMatchObject({ fulfillment_outcome: 'fulfilled', reservation_status: 'released' });
    await f.control('faults', {});
    expect(await (await f.post('/events', event(third), 'valid')).json()).toMatchObject({ result: 'already_processed', reservation_status: 'committed' });
    expect((await f.get('/__fixtures/state')).counters).toMatchObject({ stock: 1, delivery: 1 });
  }, FIXTURE_TIMEOUT);
  it(`${role}: cancel only releases once, catalog metadata/flag cases, both requests and price drift`, async () => {
    const f = await fixture(role);
    const seed = await f.get('/__fixtures/seed');
    const catalog = await f.get(role === 'store-a' ? '/products' : '/catalog');
    expect((catalog.products ?? catalog.items)).toHaveLength(8);
    for (const scenario of seed.scenarios) {
      await f.control('reset', {});
      const args = { ...orderArgs(scenario.id, scenario.items), fulfillment: { method: scenario.fulfillment } };
      const order = await prepare(f, role, args);
      expect(order.total.minor).toBe(scenario.expected_total_minor);
      const cancel = { external_order_id: order.external_order_id, operation_key: 'cancel', reason: 'test' };
      expect(await (await f.post('/cancel', cancel, 'cancel')).json()).toMatchObject({ canceled: true, reservation_status: 'released' });
      await f.post('/cancel', { ...cancel, operation_key: 'cancel2' }, 'cancel2');
      expect((await f.get('/__fixtures/state')).counters).toMatchObject({ release: 1, stock: 0 });
    }
    const prefix = role === 'store-a' ? '/products' : '/catalog';
    expect((await f.get(prefix + '/pizza-vegetable')).product).toMatchObject({ image_url: expect.any(String), characteristics: expect.any(Array) });
    expect((await f.get(prefix + '/kvass')).product).not.toHaveProperty('image_url');
    expect((await f.get(prefix + '/unknown-ingredients')).product.ingredients).toBeNull();
    expect((await f.get(prefix + '/mushroom')).product.ingredients).toContain('грибы');
    expect((await fetch(f.base + prefix + '/pizza-vegetable/history')).status).toBe(200);
    expect((await fetch(f.base + prefix + '/kvass/history')).status).toBe(404);
    await f.control('features', { priceHistory: { enabled: false } });
    expect((await fetch(f.base + prefix + '/pizza-vegetable/history')).status).toBe(404);
    await f.control('reset', {});
    await f.control('faults', { price_before_consent: true });
    const changed = await prepare(f, role); expect(changed.total.minor).toBe('140000');
    await f.control('faults', { price_after_consent: true });
    expect(await f.get('/orders/' + changed.external_order_id)).toMatchObject({ total: { minor: '150000' }, store_version: 'store-1-price-drift' });
  }, FIXTURE_TIMEOUT);
  it(`${role}: each mutating prepare step recovers a lost reply after restart with its original estimate and key`, async () => {
    const f = await fixture(role);
    const firstPath = role === 'store-a' ? '/prepare' : '/calculate';
    await f.control('faults', { lost_reply: true });
    await expect(f.post(firstPath, orderArgs())).rejects.toThrow();
    await f.restart();
    const held = await f.get('/__fixtures/state');
    expect(held.counters).toMatchObject({ reserve: role === 'store-a' ? 1 : 0, stock: 0 });
    expect(Object.keys(held.estimates)).toEqual(['estimate-1']);
    expect((await f.post(firstPath, { ...orderArgs(), fulfillment: { method: 'delivery' } })).status).toBe(409);
    await f.control('faults', {});
    const recovered = await (await f.post(firstPath, orderArgs())).json();
    expect(recovered).toEqual(held.keys[`${firstPath}:original`].result);
    expect(recovered).toMatchObject({ estimate_key: 'estimate-1', operation_key: 'original', total: { minor: '110000', currency: 'RUB' } });
    if (role === 'store-b') {
      const allocation = { estimate_key: recovered.estimate_key, operation_key: 'original', logical_order_id: 'logical-1', version_id: 'A' };
      await f.control('faults', { lost_reply: true });
      await expect(f.post('/allocate', allocation)).rejects.toThrow();
      await f.restart();
      const allocated = await f.get('/__fixtures/state');
      expect(allocated.counters.reserve).toBe(1);
      expect((await f.post('/allocate', { ...allocation, version_id: 'B' })).status).toBe(409);
      await f.control('faults', {});
      expect(await (await f.post('/allocate', allocation)).json()).toEqual(allocated.keys['/allocate:original'].result);
    }
    const state = await f.get('/__fixtures/state');
    expect(state.counters).toMatchObject({ reserve: 1, release: 0, stock: 0, delivery: 0 });
    expect(state.inventory.kvass).toEqual({ available: 18, reserved: 2, committed: 0 });
    expect(Object.keys(state.estimates)).toEqual(['estimate-1']);
    expect(state.journal.filter((entry: Data) => entry.action === 'effect').map((entry: Data) => [entry.path, entry.key, entry.estimate_key]))
      .toEqual(role === 'store-a' ? [['/prepare', 'original', 'estimate-1']] : [['/calculate', 'original', 'estimate-1'], ['/allocate', 'original', 'estimate-1']]);
  }, FIXTURE_RESTART_TIMEOUT);
}
it('synthetic model supports both changed intents, structured output, tool calling and scripted generation', async () => {
  const f = await fixture('model');
  await f.control('seed', { scenario_id: 'pizza-pickup' });
  const seed = await f.get('/__fixtures/seed');
  for (const scenario of seed.scenarios) {
    const request = { model: 'synthetic', messages: [{ role: 'user', content: scenario.request }], response_format: { type: 'json_object' } };
    const completion = await (await f.post('/v1/chat/completions', request)).json();
    expect(JSON.parse(completion.choices[0].message.content)).toEqual({ items: scenario.items, budget_minor: scenario.budget_minor, currency: 'RUB', fulfillment: { method: scenario.fulfillment }, excluded_ingredients: scenario.excluded_ingredients });
    const toolResult = await (await f.post('/v1/chat/completions', { ...request, response_format: undefined, tools: [{ type: 'function', function: { name: 'get_product' } }] })).json();
    expect(toolResult.choices[0].message.tool_calls[0].function).toEqual({ name: 'get_product', arguments: JSON.stringify({ product_id: scenario.items[0].product_id }) });
  }
  const plan = JSON.parse(await readFile('dev/fixtures/data/store-b.plan.json', 'utf8'));
  await f.control('model', { messages: [{ role: 'assistant', content: JSON.stringify(plan) }] });
  const scripted = await (await f.post('/v1/chat/completions', { model: 'synthetic', messages: [{ role: 'user', content: 'generate fixture B plan' }], response_format: { type: 'json_object' } })).json();
  expect(JSON.parse(scripted.choices[0].message.content)).toEqual(plan);
  expect((await f.get('/__fixtures/state')).counters.model).toBe(5);
}, FIXTURE_TIMEOUT);
it('synthetic payment official MCP transport: create/replay/conflict/status and external full/partial/duplicate refunds', async () => {
  const f = await fixture('payment-mcp');
  const client = new Client({ name: 'fixture-contract-test', version: '1.0.0' });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.base + '/mcp')));
  const tools = await client.listTools();
  expect(tools.tools.map(tool => tool.name)).toEqual(['synthetic_create_payment', 'synthetic_get_payment', 'synthetic_list_refunds']);
  const args = { ...paymentArgs, operation_key: 'provider-original' };
  const create = () => client.callTool({ name: 'synthetic_create_payment', arguments: args });
  const first = await create(); expect(first.isError).not.toBe(true);
  expect(first.structuredContent).toMatchObject({ id: 'payment-1', correlation: 'correlation-A', amount: { minor: '110000' }, profile: 'synthetic-internal-only' });
  expect((await create()).structuredContent).toEqual(first.structuredContent);
  expect((await client.callTool({ name: 'synthetic_create_payment', arguments: { ...args, amount: { minor: '1', currency: 'RUB' } } })).isError).toBe(true);
  expect((await client.callTool({ name: 'synthetic_get_payment', arguments: { correlation: 'correlation-A' } })).structuredContent).toEqual(first.structuredContent);
  const partial = { payment_id: 'payment-1', refund_id: 'refund-external-1', amount: { minor: '30000', currency: 'RUB' } };
  const r1 = await (await f.post('/refunds', partial, 'refund-1')).json();
  expect(r1).toMatchObject({ id: 'refund-external-1', amount: { minor: '30000' } });
  expect(await (await f.post('/refunds', partial, 'refund-duplicate')).json()).toEqual(r1);
  expect((await f.post('/refunds', { ...partial, amount: { minor: '40000', currency: 'RUB' } }, 'refund-changed')).status).toBe(409);
  await f.control('faults', { full_refund: true });
  expect(await (await f.post('/refunds', { ...partial, refund_id: 'refund-external-2' }, 'refund-full')).json()).toMatchObject({ amount: { minor: '80000' } });
  await f.control('faults', {});
  expect((await f.post('/refunds', { ...partial, refund_id: 'refund-external-3' }, 'refund-over')).status).toBe(409);
  const refunds = await client.callTool({ name: 'synthetic_list_refunds', arguments: { payment_id: 'payment-1' } });
  expect(refunds.structuredContent).toMatchObject({ complete: true, refunds: [{ id: 'refund-external-1' }, { id: 'refund-external-2' }] });
  await f.restart();
  expect((await f.get('/__fixtures/state')).counters).toMatchObject({ provider: 1, refund: 2, refunded_minor: '110000' });
}, FIXTURE_RESTART_TIMEOUT);
it('provider lost reply and missed/forged callbacks reconcile without a second effect', async () => {
  const f = await fixture('payment-mcp');
  await f.control('faults', { lost_reply: true, missed_callback: true });
  await expect(f.post('/payments', paymentArgs, 'provider-key')).rejects.toThrow();
  expect((await f.get('/callbacks')).notifications).toEqual([]);
  await f.restart();
  const found = await f.get('/payments?correlation=correlation-A');
  expect(found.payments).toHaveLength(1);
  expect(found.payments[0]).toMatchObject({ id: 'payment-1', order_version_id: 'A' });
  await f.control('faults', { forged_callback: true });
  const other = { ...paymentArgs, correlation: 'correlation-B', attempt_id: 'attempt-B', order_version_id: 'B' };
  await f.post('/payments', other, 'provider-other');
  const notification = (await f.get('/callbacks')).notifications[0];
  expect(notification.marker).toBe('forged');
  expect((await f.post('/callbacks/verify', notification, 'verify-forged')).status).toBe(403);
  const valid = { ...notification, marker: 'synthetic:payment-2' };
  expect(await (await f.post('/callbacks/verify', valid, 'verify-valid')).json()).toMatchObject({ verified: true, snapshot: { id: 'payment-2', correlation: 'correlation-B' } });
  await f.control('faults', { partial_refund: true });
  expect(await (await f.post('/refunds', { payment_id: 'payment-1', refund_id: 'partial' }, 'partial')).json()).toMatchObject({ amount: { minor: '55000' } });
  expect((await f.get('/__fixtures/state')).counters).toMatchObject({ provider: 2, refund: 1 });
}, FIXTURE_RESTART_TIMEOUT);
it('barriers durably hold late A result while B is prepared, then expose original correlation/reserve IDs', async () => {
  const p = await fixture('payment-mcp'), s = await fixture('store-a');
  const a = await prepare(s, 'store-a');
  await p.control('barriers', { id: 'late-A', path: '/payments', key: 'provider-A', phase: 'after_effect', hide_until_release: true });
  await p.control('faults', { lost_reply: true, missed_callback: true });
  const pending = p.post('/payments', { ...paymentArgs, reservation_id: a.reservation_id }, 'provider-A').catch(() => null);
  await expect.poll(async () => (await p.get('/__fixtures/state')).barriers['late-A'].status).toBe('waiting');
  expect((await p.get('/payments?correlation=correlation-A')).payments).toEqual([]);
  const b = await prepare(s, 'store-a', orderArgs('B', [{ product_id: 'mors', quantity: 3 }]), 'edit-B');
  expect(b.version_id).toBe('B');
  // App confirm/begin denial is asserted by consumer tests, not fabricated by this fixture.
  const held = await p.get('/__fixtures/state');
  expect(held.counters.provider).toBe(1);
  expect(held.barriers['late-A'].requests[0].result).toMatchObject({ order_version_id: 'A', reservation_id: 'reserve-1' });
  await p.control('barriers/late-A/release', {}); await pending;
  const late = (await p.get('/payments?correlation=correlation-A')).payments[0];
  expect(late).toMatchObject({ order_version_id: 'A', reservation_id: 'reserve-1' });
  await s.post('/events', event(a), 'paid-A');
  expect(await s.get('/orders/' + a.external_order_id)).toMatchObject({ reservation_status: 'committed', version_id: 'A' });
  expect(await s.get('/orders/' + b.external_order_id)).toMatchObject({ reservation_status: 'active', version_id: 'B' });
  expect((await s.get('/__fixtures/state')).counters).toMatchObject({ reserve: 2, stock: 1 });
}, FIXTURE_TIMEOUT);
it.each(['store-a', 'store-b'])('%s: before-effect barrier makes tab/replica replay and fresh-key same-version conflicts deterministic', async role => {
  const f = await fixture(role);
  let path = '/prepare', body: Data = orderArgs(), contender: Data = { ...orderArgs(), operation_key: 'replica' };
  if (role === 'store-b') {
    const estimate = await (await f.post('/calculate', orderArgs())).json();
    const other = await (await f.post('/calculate', contender, 'replica')).json();
    path = '/allocate';
    body = { estimate_key: estimate.estimate_key, operation_key: 'original', logical_order_id: 'logical-1', version_id: 'A' };
    contender = { ...body, estimate_key: other.estimate_key, operation_key: 'replica' };
  }
  await f.control('barriers', { id: 'race', path, phase: 'before_effect' });
  const first = f.post(path, body);
  const replay = f.post(path, body);
  // Establish the two identical arrivals before admitting the competing key.
  await expect.poll(async () => (await f.get('/__fixtures/state')).barriers.race.arrivals).toBe(2);
  const changed = f.post(path, contender, 'replica');
  await expect.poll(async () => (await f.get('/__fixtures/state')).barriers.race.arrivals).toBe(3);
  expect((await f.get('/__fixtures/state')).counters.reserve).toBe(0);
  await f.control('barriers/race/release', {});
  const [a, b, conflict] = await Promise.all([first, replay, changed]);
  expect(a.status).toBe(200); expect(b.status).toBe(200); expect(conflict.status).toBe(409);
  expect(await a.json()).toEqual(await b.json());
  expect((await f.get('/__fixtures/state')).counters.reserve).toBe(1);
}, FIXTURE_TIMEOUT);
it('A/B schemas and fixture mapping plans cover every operation with original idempotency and separate typed acknowledgements', async () => {
  const planSchema = JSON.parse(await readFile('contracts/integration-plan.schema.json', 'utf8'));
  const validatePlan = ajv.compile(planSchema);
  for (const role of ['store-a', 'store-b']) {
    const plan = JSON.parse(await readFile(`dev/fixtures/data/${role}.plan.json`, 'utf8'));
    expect(validatePlan(plan), JSON.stringify(validatePlan.errors)).toBe(true);
    const spec = JSON.parse(await readFile(`dev/fixtures/openapi/${role}.json`, 'utf8'));
    const operations = Object.values(spec.paths).flatMap((path: any) => Object.entries(path).map(([method, op]: any) => ({ method, ...op })));
    for (const operation of Object.values(plan.operations) as Data[]) {
      for (const step of operation.steps) {
        const op = operations.find(op => op.operationId === step.operation_id)!;
        expect(op).toBeDefined();
        if (op.method === 'post') {
          expect(step.idempotency).toEqual({ location: 'header', field: 'Idempotency-Key', value: { source: 'context', name: 'operation_key' } });
          expect(op.requestBody.content['application/json'].schema.$ref).toMatch(/^#\/components\/schemas\//);
        }
      }
    }
    expect(plan.operations.deliver_event.refund_output.fields).toHaveProperty('event_id');
    expect(Object.keys(plan.operations.deliver_event.refund_output.fields)).toEqual(['event_id', 'result']);
  }
});
it('fresh A estimates are distinct and malformed identifiers cannot mutate inherited objects', async () => {
  const f = await fixture('store-a');
  const first = await prepare(f, 'store-a');
  const second = await prepare(f, 'store-a', orderArgs('B'), 'version-B');
  expect([first.estimate_key, second.estimate_key]).toEqual(['estimate-1', 'estimate-2']);
  expect((await f.post('/cancel', { external_order_id: '__proto__', operation_key: 'bad', reason: 'test' }, 'bad')).status).toBe(404);
  expect((await f.post('/cancel', { external_order_id: 'constructor', operation_key: 'bad2', reason: 'test' }, 'bad2')).status).toBe(404);
  const third = await prepare(f, 'store-a', orderArgs('C'), 'version-C');
  expect(third.reservation_status).toBe('active');
  expect((await f.get('/__fixtures/state')).inventory.kvass).toEqual({ available: 14, reserved: 6, committed: 0 });
}, FIXTURE_TIMEOUT);
it('fault-adjusted refunds preserve original-request replay across fault changes and restart', async () => {
  const f = await fixture('payment-mcp');
  await f.post('/payments', paymentArgs, 'payment');
  await f.control('faults', { full_refund: true });
  const input = { payment_id: 'payment-1', refund_id: '__proto__', amount: { minor: '10000', currency: 'RUB' } };
  const full = await (await f.post('/refunds', input, 'first')).json();
  expect(full).toMatchObject({ id: '__proto__', amount: { minor: '110000' } });
  await f.control('faults', {}); await f.restart();
  expect(await (await f.post('/refunds', input, 'duplicate')).json()).toEqual(full);
  expect((await f.post('/refunds', { ...input, amount: { minor: '20000', currency: 'RUB' } }, 'conflict')).status).toBe(409);
  expect((await f.get('/__fixtures/state')).counters).toMatchObject({ provider: 1, refund: 1, refunded_minor: '110000' });
}, FIXTURE_RESTART_TIMEOUT);
it('outage is retryable without effects, and reset fences requests waiting before an effect', async () => {
  const f = await fixture('store-b');
  await f.control('faults', { outage: true });
  expect((await f.post('/calculate', orderArgs())).status).toBe(503);
  expect((await f.get('/__fixtures/state')).counters).toMatchObject({ reserve: 0, stock: 0 });
  await f.control('faults', {});
  const order = await prepare(f, 'store-b');
  await f.control('faults', { outage: true });
  expect((await f.post('/events', event(order), 'outage')).status).toBe(503);
  expect((await f.get('/__fixtures/state')).counters).toMatchObject({ reserve: 1, stock: 0, delivery: 0 });
  expect((await f.get('/__fixtures/state')).journal.filter((j: Data) => j.action === 'received' && j.key === 'outage')).toHaveLength(1);
  await f.control('faults', {});
  await f.control('barriers', { id: 'reset-race', path: '/calculate', phase: 'before_effect' });
  const blocked = f.post('/calculate', { ...orderArgs('B'), operation_key: 'blocked' }, 'blocked');
  await expect.poll(async () => (await f.get('/__fixtures/state')).barriers['reset-race'].status).toBe('waiting');
  await f.control('reset', {});
  expect((await blocked).status).toBe(409);
  expect((await f.get('/__fixtures/state')).counters.reserve).toBe(0);
}, FIXTURE_TIMEOUT);
it.each(['SIGKILL', 'SIGTERM'] as NodeJS.Signals[])('after-effect barrier survives %s and release recovers original result without creation', async signal => {
  const f = await fixture('payment-mcp');
  await f.control('barriers', { id: 'restart', path: '/payments', phase: 'after_effect', hide_until_release: true });
  const pending = f.post('/payments', paymentArgs, 'original').catch(() => null);
  await expect.poll(async () => (await f.get('/__fixtures/state')).barriers.restart.status).toBe('waiting');
  await f.restart(signal); await pending;
  expect(await f.get('/payments?correlation=correlation-A')).toMatchObject({ payments: [], complete: false });
  expect((await f.get('/__fixtures/state')).barriers.restart.requests[0].result).toMatchObject({ id: 'payment-1', order_version_id: 'A' });
  await f.control('barriers/restart/release', {});
  expect((await f.get('/payments?correlation=correlation-A')).payments[0]).toMatchObject({ id: 'payment-1', order_version_id: 'A' });
  expect(await (await f.post('/payments', paymentArgs, 'original')).json()).toMatchObject({ id: 'payment-1' });
  expect((await f.get('/__fixtures/state')).counters.provider).toBe(1);
}, FIXTURE_RESTART_TIMEOUT);
// A small JSON-expression interpreter validates these static fixture plans only;
// it is not the application's executor or evidence of its policy enforcement.
function expression(expr: Data, input: Data, context: Data, steps: Data, item?: any): any {
  const pointer = (value: any, path: string) => path === '' ? value : path.slice(1).split('/').reduce((value: any, field: string) => value?.[field.replaceAll('~1', '/').replaceAll('~0', '~')], value);
  if (expr.source === 'input') return pointer(input, expr.path);
  if (expr.source === 'context') return context[expr.name];
  if (expr.source === 'literal') return expr.value;
  if (expr.source === 'step') return pointer(steps[expr.step_id], expr.path);
  if (expr.source === 'item') return pointer(item, expr.path);
  if (expr.source === 'map') return expression(expr.items, input, context, steps).map((value: any) => expression(expr.project, input, context, steps, value));
  if (expr.source === 'object') return Object.fromEntries(Object.entries(expr.fields).map(([field, value]) => [field, expression(value as Data, input, context, steps, item)]).filter(([, value]) => value !== undefined));
  throw new Error('Unsupported fixture expression');
}
for (const role of ['store-a', 'store-b']) {
  it(`${role}: all static operation mappings produce normative schema outputs with worked totals and typed acknowledgements`, async () => {
    const f = await fixture(role);
    const plan = JSON.parse(await readFile(`dev/fixtures/data/${role}.plan.json`, 'utf8'));
    const specBytes = await readFile(`dev/fixtures/openapi/${role}.json`, 'utf8');
    const { createHash } = await import('node:crypto');
    expect(plan.openapi_sha256).toBe(createHash('sha256').update(specBytes).digest('hex'));
    const spec = JSON.parse(specBytes);
    const routes = Object.entries(spec.paths).flatMap(([path, methods]: any) => Object.entries(methods).map(([method, op]: any) => ({ path, method, ...op })));
    const normalized = JSON.parse(await readFile('contracts/store-tools.schema.json', 'utf8'));
    const context = { logical_order_id: 'mapping-logical', order_version_id: 'mapping-version', operation_key: 'mapping-key', requested_ttl_seconds: 7200 };
    async function run(name: string, input: Data, outputSchema: string, refund = false) {
      const op = plan.operations[name], results: Data = {};
      for (const step of op.steps) {
        const route = routes.find(route => route.operationId === step.operation_id)!;
        let path = route.path;
        for (const [field, expr] of Object.entries(step.request.path ?? {})) path = path.replace(`{${field}}`, encodeURIComponent(expression(expr as Data, input, context, results)));
        const response = route.method === 'post' ? await f.post(path, expression(step.request.body, input, context, results), expression(step.idempotency.value, input, context, results)) : await fetch(f.base + path);
        expect(response.status).toBe(200);
        results[step.id] = await response.json();
      }
      const output = expression(refund ? op.refund_output : op.output, input, context, results);
      const validate = ajv.compile({ $defs: normalized.$defs, $ref: `#/$defs/${outputSchema}` });
      expect(validate(output), JSON.stringify(validate.errors)).toBe(true);
      return output;
    }
    const search = await run('search_products', { query: 'овощи', limit: 100 }, 'SearchOutput');
    expect(search.products.find((p: Data) => p.product_id === 'pizza-vegetable').ingredients).not.toContain('грибы');
    expect(search.products.find((p: Data) => p.product_id === 'unknown-ingredients').ingredients).toBeNull();
    expect((await run('get_product', { product_id: 'soup-vegetable' }, 'ProductOutput')).product.characteristics[0]).toEqual({ name: 'Масса', value: 300, unit: 'g', value_type: 'number' });
    const prepared = await run('prepare_order', { items: [{ product_id: 'soup-vegetable', quantity: 2 }, { product_id: 'mors', quantity: 3 }], fulfillment: { method: 'delivery' } }, 'PrepareOutput');
    expect(prepared).toMatchObject({ total: { minor: '150000', currency: 'RUB' }, logical_order_id: 'mapping-logical', version_id: 'mapping-version', reservation: { reservation_id: 'reserve-1', status: 'active' } });
    const read = await run('get_order', { external_order_id: prepared.external_order_id }, 'OrderOutput');
    expect(read.total).toEqual(prepared.total);
    const input = { event_id: 'mapped-event', type: 'payment.succeeded', payment_id: 'mapped-payment', amount: prepared.total, local_order_id: prepared.logical_order_id, logical_order_id: prepared.logical_order_id, order_version_id: prepared.version_id, external_order_id: prepared.external_order_id };
    expect(await run('deliver_event', input, 'BusinessAck')).toMatchObject({ fulfillment_outcome: 'fulfilled', reservation_status: 'committed' });
    context.operation_key = 'mapped-retry';
    expect(await run('deliver_event', input, 'BusinessAck')).toMatchObject({ result: 'already_processed', reservation_status: 'committed' });
    context.operation_key = 'mapped-refund';
    expect(await run('deliver_event', { ...input, event_id: 'refund-mapped', type: 'refund.succeeded', refund_id: 'mapped-refund', amount: { minor: '10000', currency: 'RUB' } }, 'RefundAck', true)).toEqual({ event_id: 'refund-mapped', result: 'processed' });
    expect((await run('price_history', { product_id: 'soup-vegetable' }, 'PriceHistory')).points).toHaveLength(2);
    await f.control('reset', {});
    const unpaid = await run('prepare_order', { items: [{ product_id: 'kvass', quantity: 2 }], fulfillment: { method: 'pickup' } }, 'PrepareOutput');
    context.operation_key = 'mapped-cancel';
    expect(await run('cancel_order', { external_order_id: unpaid.external_order_id, reason: 'test' }, 'CancelOutput')).toMatchObject({ canceled: true, reservation_status: 'released' });
    for (const [fault, status, reason] of [['cannot_fulfill', 'released', 'synthetic_unavailable'], ['reserve_expired', 'expired', 'reserve_expired']]) {
      await f.control('reset', {});
      context.operation_key = 'prepare-refusal';
      const refused = await run('prepare_order', { items: [{ product_id: 'kvass', quantity: 2 }], fulfillment: { method: 'pickup' } }, 'PrepareOutput');
      await f.control('faults', { [fault]: true });
      context.operation_key = 'deliver-refusal';
      const refusedInput = { ...input, event_id: 'refused-event', amount: refused.total, external_order_id: refused.external_order_id };
      expect(await run('deliver_event', refusedInput, 'BusinessAck')).toMatchObject({ fulfillment_outcome: 'cannot_fulfill', reservation_status: status, reason });
      context.operation_key = 'retry-refusal';
      expect(await run('deliver_event', refusedInput, 'BusinessAck')).toMatchObject({ result: 'already_processed', reservation_status: status, reason });
      expect((await f.get('/__fixtures/state')).counters).toMatchObject({ delivery: 1, stock: 0 });
    }
  }, FIXTURE_TIMEOUT);
}
it('both OpenAPI profiles reject incomplete/contradictory payment acks and keep refund acks separate', async () => {
  const cases: [Data, boolean][] = [
    [{ result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' }, true],
    [{ result: 'already_processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' }, true],
    [{ result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released', reason: 'unavailable' }, true],
    [{ result: 'already_processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'expired', reason: 'expired' }, true],
    [{ result: 'processed' }, false],
    [{ result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'released' }, false],
    [{ result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'active' }, false],
    [{ result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released' }, false],
    [{ result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'committed', reason: 'unavailable' }, false],
    [{ result: 'processed', fulfillment_outcome: 'unknown', reservation_status: 'active' }, false],
  ];
  for (const role of ['store-a', 'store-b']) {
    const spec = JSON.parse(await readFile(`dev/fixtures/openapi/${role}.json`, 'utf8'));
    const business = ajv.compile({ ...spec.components.schemas.BusinessAck, components: spec.components });
    const refund = ajv.compile({ ...spec.components.schemas.RefundAck, components: spec.components });
    for (const [ack, expected] of cases) expect(business({ event_id: 'event-1', ...ack })).toBe(expected);
    expect(refund({ event_id: 'refund-1', result: 'processed' })).toBe(true);
    expect(refund({ event_id: 'refund-1', result: 'already_processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' })).toBe(false);
  }
});
