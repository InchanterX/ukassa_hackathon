import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { GUEST_COOKIE, credentialHash } from '../../platform/security/primitives.js';
import { SessionRepository } from '../sessions/repository.js';
import { createSessionsModule } from '../sessions/index.js';
import { createExecutorModule } from '../executor/index.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { createIntegrationModule, type ReviewedPolicy } from '../integration/index.js';
import { canonicalPlan, sha256, validatePlan } from '../plan/index.js';
import { compositeFixture, obj, str } from '../plan/test-fixtures.js';
import { createMcpModule } from '../mcp/index.js';
import { createStoreModule } from './index.js';
import type { BoundStoreTools } from '../executor/service.js';

const origin = 'https://app.test';
const config = { publicOrigin: origin, port: 8080, host: '127.0.0.1' };
const stamp = '2026-12-04T00:00:00Z';
const money = { minor: '9007199254740993', currency: 'RUB' };
const baseProduct = () => ({ product_id: '001', name: 'Pizza without mushrooms', price: money,
  availability: 'available', url: 'https://store.test/p/001',
  characteristics: [{ name: 'weight', value: 500, unit: 'g', value_type: 'number' }],
  variants: [{ variant_id: 'large', name: 'Large', price: money, availability: 'available' }] });
const prepareInput = { operation_key: 'purchase-key', items: [{ product_id: '001', variant_id: 'large', quantity: 1 }],
  fulfillment: { method: 'delivery', details: { address: 'Synthetic address' } }, requested_ttl_seconds: 7200 };
type Data = Record<string, any>;
let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, schema: string;
let app: Awaited<ReturnType<typeof buildApp>> | undefined, server: Server, url: string;
let sessions: SessionRepository, guest: Awaited<ReturnType<SessionRepository['create']>>, other: typeof guest;
let f: ReturnType<typeof compositeFixture>, policy: ReviewedPolicy, source: { openapi: Buffer; docs: Buffer };
let journal: { path: string; query: Record<string, string>; body: Data; key?: string }[], effects: Map<string, number>, replies: Map<string, Data>;
let malformed: string | undefined, agent: BoundStoreTools | undefined, clients: Client[];
let savedOrder: Data | undefined;
let catalogue: (body: Data) => Data;
let variantDetail: Data | undefined;
let responseGate: { path: string; wait: () => Promise<void>; release: () => void } | undefined;

function pauseResponse(path: string) {
  let arrived!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { arrived = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  responseGate = { path, wait: async () => { arrived(); await resume; }, release };
  return { entered, release };
}

function fixture(profile: 'A' | 'B') {
  const f = compositeFixture();
  const input = (path: string) => ({ source: 'input', path });
  const ctx = (name: string) => ({ source: 'context', name });
  const ref = (step_id: string, path = '') => ({ source: 'step', step_id, path });
  f.api.paths['/catalogue'] = { get: { operationId: 'find', parameters: [
    { name: 'q', in: 'query', required: true, schema: str },
    { name: 'limit', in: 'query', required: true, schema: { type: 'integer', minimum: 1, maximum: 100 } },
  ],
  responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/SearchOutput' } } } } } } };
  f.context.operationPolicy.find = { purposes: ['search'] };
  f.plan.operations.search_products = { steps: [{ id: 'find', operation_id: 'find', request: { query: {
    q: input('/query'), limit: input('/limit'),
  } } }], output: ref('find') };
  f.plan.capabilities.search_products = { enabled: true, depends_on: [] };
  f.api.paths['/history/{id}'] = { get: { operationId: 'history', parameters: [{ name: 'id', in: 'path', required: true, schema: str }],
    responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/PriceHistory' } } } } } } };
  f.context.operationPolicy.history = { purposes: ['history'] };
  f.plan.operations.price_history = { steps: [{ id: 'history', operation_id: 'history', request: { path: { id: input('/product_id') } } }], output: ref('history') };
  f.plan.capabilities.price_history = { enabled: true, depends_on: [] };
  const first = f.plan.operations.prepare_order.steps[0];
  Object.assign(first.request.body.fields, { fulfillment: input('/fulfillment'), requested_ttl_seconds: ctx('requested_ttl_seconds'),
    logical_order_id: ctx('logical_order_id'), version_id: ctx('order_version_id') });
  const bodySchema = f.api.paths['/estimate'].post.requestBody.content['application/json'].schema;
  Object.assign(bodySchema.properties, { fulfillment: { $ref: '#/components/schemas/Fulfillment' },
    requested_ttl_seconds: { type: 'integer', minimum: 1 }, logical_order_id: str, version_id: str });
  bodySchema.required = Object.keys(bodySchema.properties);
  f.plan.operations.prepare_order.output = { source: 'object', fields: {
    ...Object.fromEntries(['external_order_id', 'lines', 'fulfillment', 'total', 'reservation', 'prepared_at', 'store_version'].map(k => [k, ref('reserve', '/' + k)])),
    local_order_id: ctx('local_order_id'), logical_order_id: ctx('logical_order_id'), version_id: ctx('order_version_id'),
    integration_version_id: { source: 'literal', value: 'integration' },
  } };
  f.api.components.schemas.PrepareOutput.required.push('store_version');
  if (profile === 'A') {
    f.api.paths['/prepare'] = { post: { ...structuredClone(f.api.paths['/estimate'].post), operationId: 'prepare_one',
      responses: structuredClone(f.api.paths['/reserve'].post.responses) } };
    f.context.operationPolicy.prepare_one = { purposes: ['prepare'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic A replay proof' }] };
    f.plan.operations.prepare_order.steps = [{ ...structuredClone(first), id: 'reserve', operation_id: 'prepare_one' }];
  }
  f.api.paths['/order'] = { get: { operationId: 'order', parameters: [{ name: 'id', in: 'query', required: true, schema: str }],
    responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderOutput' } } } } } } };
  f.context.operationPolicy.order = { purposes: ['get'] };
  f.plan.operations.get_order = { steps: [{ id: 'read', operation_id: 'order', request: { query: { id: input('/external_order_id') } } }], output: ref('read') };
  f.plan.capabilities.get_order = { enabled: true, depends_on: [] };
  f.api.paths['/cancel'] = { post: { operationId: 'cancel', requestBody: { required: true,
    content: { 'application/json': { schema: obj({ external_order_id: str, reason: str, request_key: str }) } } },
  responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/CancelOutput' } } } } } } };
  f.context.operationPolicy.cancel = { purposes: ['cancel'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic cancel replay' }] };
  f.plan.operations.cancel_order = { steps: [{ id: 'cancel', operation_id: 'cancel',
    idempotency: { location: 'body', field: 'request_key', value: ctx('operation_key') },
    request: { body: { source: 'object', fields: { external_order_id: input('/external_order_id'), reason: input('/reason') } } } }], output: ref('cancel') };
  f.plan.capabilities.cancel_order = { enabled: true, depends_on: [] };
  f.event(); f.refresh();
  return f;
}

async function setupApp(enabled = true, supportedFilters = ['available']) {
  const options = { pool, storeId: 'store', redis: { eval: async () => 1 }, env: {} };
  const execution = { replay: Object.fromEntries(['calculate_estimate', 'allocate_estimate', 'prepare_one', 'cancel'].map(name => [name,
    { evidence: 'synthetic reviewed replay', originalKey: true as const, sameResult: true as const, concurrentSafe: true as const }])) };
  app = await buildApp(config, [createExecutorModule(options), createIntegrationModule({ ...options, execution,
    policy: async () => policy, fetch: async () => source }), createMcpModule(options), createSessionsModule(options),
  createStoreModule({ ...options, execution, supportedFilters, priceHistoryEnabled: enabled, resultTtlSeconds: 300 }),
  { name: 'agent-consumer', async register(server) {
    server.get('/api/agent-probe', request => { agent = server.storeTools.forAgent(request); return { bound: true }; });
  } }]);
}

async function activate(profile: 'A' | 'B' = 'B', amend?: (fixture: ReturnType<typeof compositeFixture>) => void) {
  f = fixture(profile); amend?.(f); f.refresh(); source = { openapi: Buffer.from(f.context.openapi), docs: Buffer.from(f.context.docs!) };
  policy = { openapi_sha256: sha256(source.openapi), docs_sha256: sha256(source.docs), operationPolicy: f.context.operationPolicy, dependencies: f.context.dependencies };
  const service = app!.integration;
  const sources = { store_api_url: url, openapi_url: url + '/openapi', docs_urls: [url + '/docs'], allowed_api_urls: [url], allowed_source_urls: [url], allow_internal_addresses: true };
  await service.configure(sources);
  const state = await service.refresh();
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.diagnostics).toEqual([]);
  const evidence = { ...report, source: { openapi: source.openapi.toString('base64'), docs: source.docs.toString('base64'), config: sources }, policy };
  const candidate = await service.repository.save('integration', state, f.plan, evidence, sha256(canonicalPlan(policy)));
  await service.activate({ version_id: candidate.version_id, openapi_hash: candidate.openapi_hash, plan_digest: candidate.plan_digest });
}

async function issued(owner = guest) {
  const response = await app!.inject({ method: 'POST', url: '/api/session/mcp-tokens', headers: { cookie: `${GUEST_COOKIE}=${owner.token}`, origin }, payload: {} });
  expect(response.statusCode).toBe(201);
  expect(response.json()).toEqual({ token: expect.stringMatching(/^m_/), expires_at: owner.identity.expiresAt.toISOString(), scope: 'store:buyer' });
  return response.json().token as string;
}
async function connect(token: string) {
  if (!app!.server.listening) await app!.listen({ port: 0, host: '127.0.0.1' });
  const client = new Client({ name: 'standard-store-client', version: '1' }); clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', app!.listeningOrigin), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
const search = (client: Client, args: Data = {}) => client.callTool({ name: 'search_products', arguments: { query: 'pizza', limit: 1, ...args } });
const data = (result: any): Data => { expect(result.isError, result.content?.[0]?.text).not.toBe(true); expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent); return result.structuredContent; };
const code = (result: any, expected: string) => { expect(result.isError).toBe(true); expect(JSON.parse(result.content[0].text).error).toMatchObject({ code: expected, request_id: expect.any(String), retryable: expect.any(Boolean) }); };
const get = (path: string, owner = guest) => app!.inject({ method: 'GET', url: path, headers: { cookie: `${GUEST_COOKIE}=${owner.token}` } });

describe('normalized store and standard bearer HTTP MCP, PostgreSQL 17', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    clients = []; malformed = undefined; agent = undefined; savedOrder = undefined;
    schema = `store_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    sessions = new SessionRepository(pool, 'store'); guest = await sessions.create('guest', 3600, 3600); other = await sessions.create('guest', 3600, 3600);
    journal = []; effects = new Map(); replies = new Map();
    variantDetail = undefined;
    responseGate = undefined;
    catalogue = () => ({ result_id: 'upstream-must-not-be-trusted', products: [baseProduct(), { ...baseProduct(), product_id: '002' }], expires_at: '2100-01-01T00:00:00Z' });
    server = createServer(async (req, res) => {
      const target = new URL(req.url!, 'http://synthetic.invalid');
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      journal.push({ path: target.pathname, query: Object.fromEntries(target.searchParams), body, key: body.request_key });
      let output: Data;
      if (target.pathname === '/catalogue') output = catalogue(body);
      else if (target.pathname === '/products/001') output = { product: variantDetail ?? baseProduct(), checked_at: stamp };
      else if (target.pathname === '/history/001') output = { product_id: '001', points: [{ date: malformed === 'date' ? '2026-02-30T00:00:00Z' : stamp,
        price: { ...money, ...(malformed === 'history-currency' ? { currency: 'USD' } : {}) } }] };
      else if (target.pathname === '/order') output = { ...savedOrder!, store_status: 'reserved', checked_at: stamp };
      else {
        const key = `${target.pathname}:${body.request_key}`;
        if (!replies.has(key)) {
          effects.set(target.pathname, (effects.get(target.pathname) ?? 0) + 1);
          output = target.pathname === '/estimate' ? { estimate_id: ' 00/estimate ' }
            : target.pathname === '/cancel' ? { external_order_id: body.external_order_id, canceled: true, reservation_status: 'released' }
            : { local_order_id: 'ignored', logical_order_id: 'ignored', version_id: 'ignored', integration_version_id: 'integration',
              external_order_id: ' 00/order ', lines: [{ product_id: '001', variant_id: 'large', name: 'Store confirmed pizza', quantity: 1, unit_price: money, line_total: money, ingredients: null }],
              fulfillment: prepareInput.fulfillment, total: money,
              reservation: { reservation_id: ' 00/reserve ', status: 'active', expires_at: '2100-01-01T00:00:00Z' }, prepared_at: stamp, store_version: ' 007 ' };
          replies.set(key, output);
          if (['/reserve', '/prepare'].includes(target.pathname)) {
            const { local_order_id, logical_order_id, version_id, integration_version_id, prepared_at, ...order } = output;
            savedOrder = order;
          }
        }
        output = structuredClone(replies.get(key)!);
      }
      if (malformed === 'currency' && output.product) output.product.price = { ...money, currency: 'ZZZ' };
      if (malformed === 'shape' && output.product) output.product = { product_id: '001' };
      if (malformed === 'uri' && output.product) output.product.url = 'https://[v7.a]';
      if (malformed === 'unsafe-url' && output.product) output.product.image_url = 'javascript:alert(1)';
      if (malformed === 'characteristic' && output.product) output.product.characteristics[0].value_type = 'boolean';
      if (responseGate?.path === target.pathname) await responseGate.wait();
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(output));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await setupApp();
  });
  afterEach(async () => {
    responseGate?.release();
    await Promise.all(clients.map(client => client.close()));
    await app?.close(); app = undefined;
    server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    vi.restoreAllMocks();
  });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  // Each profile exercises a full SDK session and multiple durable HTTP effects.
  // Allow for the one-CPU component runner without changing per-request limits.
  for (const profile of ['A', 'B'] as const) it(`${profile}: initializes, lists exactly five typed tools, calls all five and deduplicates reserves/cancel`, async () => {
    await activate(profile); const token = await issued(); const client = await connect(token);
    const listed = await client.listTools();
    expect(listed.tools.map(t => t.name)).toEqual(['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order']);
    expect(listed.tools.every(t => t.inputSchema.type === 'object' && t.outputSchema?.type === 'object')).toBe(true);
    const first = data(await search(client, { filters: { available: true } }));
    expect(first).toMatchObject({ result_id: expect.not.stringContaining('upstream'), products: [{ ...baseProduct(), ingredients: null }] });
    expect(Date.parse(first.expires_at) - Date.now()).toBeGreaterThan(290000);
    const second = data(await search(client, { filters: { available: true }, cursor: first.next_cursor }));
    expect(second.next_cursor).toBeUndefined();
    expect(second.products[0].product_id).toBe('002');
    expect(second.expires_at).toBe(first.expires_at);
    expect(journal.map(j => j.query)).toEqual([{ q: 'pizza', limit: '100' }]);
    const base = data(await client.callTool({ name: 'get_product', arguments: { product_id: '001' } }));
    expect(base.product.characteristics).toEqual(baseProduct().characteristics);
    const detail = data(await client.callTool({ name: 'get_product', arguments: { product_id: '001', variant_id: 'large' } }));
    expect(detail.product).toMatchObject({ variant_id: 'large', ingredients: null, variants: baseProduct().variants });
    expect(detail.product.characteristics).toBeUndefined();
    const prepared = data(await client.callTool({ name: 'prepare_order', arguments: prepareInput }));
    expect(prepared.local_order_id).toBe(prepared.logical_order_id);
    expect(prepared).toMatchObject({ total: money, external_order_id: ' 00/order ', reservation: { reservation_id: ' 00/reserve ', status: 'active' }, store_version: ' 007 ' });
    expect((await pool.query('SELECT logical_order_id FROM order_versions WHERE id=$1', [prepared.version_id])).rows).toEqual([{ logical_order_id: prepared.local_order_id }]);
    expect(data(await client.callTool({ name: 'prepare_order', arguments: prepareInput }))).toEqual(prepared);
    code(await client.callTool({ name: 'prepare_order', arguments: { ...prepareInput, requested_ttl_seconds: 60 } }), 'idempotency_conflict');
    const mutations = journal.filter(j => ['/estimate', '/reserve', '/prepare'].includes(j.path));
    expect(mutations.map(j => j.path)).toEqual(profile === 'A' ? ['/prepare'] : ['/estimate', '/reserve']);
    expect(mutations[0].body).toEqual({ request_key: 'purchase-key', items: prepareInput.items, fulfillment: prepareInput.fulfillment,
      requested_ttl_seconds: 7200, logical_order_id: prepared.local_order_id, version_id: prepared.version_id });
    if (profile === 'B') expect(mutations[1].body).toEqual({ estimate_id: ' 00/estimate ', request_key: 'purchase-key' });
    expect(data(await client.callTool({ name: 'get_order', arguments: { external_order_id: prepared.external_order_id } }))).toMatchObject({ ...savedOrder!, checked_at: stamp, store_status: 'reserved' });
    const cancel = { external_order_id: prepared.external_order_id, operation_key: 'cancel-key', reason: 'Buyer cancellation' };
    expect(data(await client.callTool({ name: 'cancel_order', arguments: cancel }))).toEqual({ external_order_id: ' 00/order ', canceled: true, reservation_status: 'released' });
    data(await client.callTool({ name: 'cancel_order', arguments: cancel }));
    expect([...effects]).toEqual(profile === 'A' ? [['/prepare', 1], ['/cancel', 1]] : [['/estimate', 1], ['/reserve', 1], ['/cancel', 1]]);
    expect((await pool.query('SELECT status FROM reservations')).rows).toEqual([{ status: 'released' }]);
    code(await client.callTool({ name: 'deliver_event', arguments: {} }), 'unsupported_capability');
    code(await client.callTool({ name: 'price_history', arguments: { product_id: '001' } }), 'unsupported_capability');
    expect((await pool.query('SELECT credential_hash FROM mcp_credentials')).rows).toEqual([{ credential_hash: credentialHash(token) }]);
  }, 15000);

  it('rejects foreign results/products/cursors and unmapped search filters before HTTP; retains selected detail independently', async () => {
    await activate(); const client = await connect(await issued()); const foreign = await connect(await issued(other));
    const result = data(await search(client)); const path = `/api/results/${result.result_id}`;
    expect((await get(path)).json()).toEqual(result); expect((await get(path, other)).statusCode).toBe(404);
    const count = journal.length;
    code(await foreign.callTool({ name: 'get_product', arguments: { product_id: '001' } }), 'not_found');
    code(await search(foreign, { cursor: result.next_cursor }), 'not_found');
    code(await search(client, { filters: { unknown: true } }), 'unsupported_capability');
    code(await search(client, { query: 'different', cursor: result.next_cursor }), 'invalid_request');
    expect(journal).toHaveLength(count);
    const detail = data(await client.callTool({ name: 'get_product', arguments: { product_id: '001' } }));
    const snapshots = (await pool.query('SELECT detail FROM selected_snapshots')).rows;
    expect(snapshots).toEqual([{ detail: { ...detail, integration_version_id: 'integration' } }]);
    await pool.query('UPDATE tool_results SET expires_at=clock_timestamp()-interval \'1 second\'');
    expect((await get(path)).statusCode).toBe(404);
    code(await search(client, { cursor: result.next_cursor }), 'not_found');
    expect((await pool.query('SELECT detail FROM selected_snapshots')).rows).toEqual(snapshots);
    data(await client.callTool({ name: 'get_product', arguments: { product_id: '001' } }));
    await Promise.all(clients.map(client => client.close())); clients = []; await app!.close(); await setupApp();
    expect((await get(path)).statusCode).toBe(404);
    expect((await pool.query('SELECT count(*)::int AS n FROM selected_snapshots')).rows[0].n).toBe(2);
  });

  it('applies query and availability to bounded browse responses when upstream has no query parameter', async () => {
    catalogue = () => ({ result_id: 'store-result', products: [baseProduct(), { ...baseProduct(), product_id: '002', name: 'Soup' }], expires_at: '2100-01-01T00:00:00Z' });
    await activate('A', f => {
      f.api.paths['/catalogue'].get.parameters = f.api.paths['/catalogue'].get.parameters.filter((p: Data) => p.name !== 'q');
      delete f.plan.operations.search_products.steps[0].request.query.q;
    });
    const client = await connect(await issued());
    expect(data(await search(client, { query: 'PIZZA', filters: { available: true } })).products.map((p: Data) => p.product_id)).toEqual(['001']);
    const empty = data(await search(client, { query: 'absent' }));
    expect(empty.products).toEqual([]); expect(empty.next_cursor).toBeUndefined();
    expect(data(await search(client, { filters: { available: false } })).products).toEqual([]);
    const count = journal.length;
    code(await search(client, { filters: { available: 'true' } }), 'invalid_request');
    code(await search(client, { limit: 0 }), 'invalid_request');
    expect(journal).toHaveLength(count);
  });

  // Test the store/integration boundary for optional argument forwarding. The
  // shared validator currently rejects direct optional-field projections, and
  // its HTTP executor does not frame GET bodies; these are separate prerequisites.
  const wholeSearch = (f: ReturnType<typeof compositeFixture>) => {
    f.api.paths['/catalogue'].get.requestBody = { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/SearchInput' } } } };
    f.plan.operations.search_products.steps[0].request.body = { source: 'input', path: '' };
  };

  it('retains integration paging/filter bindings behind owner cursors across restart without extending TTL', async () => {
    await app!.close(); await setupApp(true, ['available', 'category']);
    catalogue = body => ({ result_id: 'store-result', products: body.cursor ? [{ ...baseProduct(), product_id: '003' }] : [baseProduct(), { ...baseProduct(), product_id: '002' }],
      ...(body.cursor ? {} : { next_cursor: ' private/store-cursor ' }), expires_at: '2100-01-01T00:00:00Z' });
    await activate('B', wholeSearch); const client = await connect(await issued());
    const calls: unknown[] = [];
    const stubSearch = () => vi.spyOn(app!.integration, 'execute').mockImplementation(async (_id, operation, input) => {
      expect(operation).toBe('search_products'); calls.push(structuredClone(input)); return catalogue(input as Data);
    });
    stubSearch();
    const args = { filters: { category: 'food', available: true } };
    const first = data(await search(client, args));
    expect(first.products.map((p: Data) => p.product_id)).toEqual(['001']);
    expect(first.next_cursor).not.toContain('store-cursor');
    const second = data(await search(client, { ...args, cursor: first.next_cursor }));
    expect(second.products.map((p: Data) => p.product_id)).toEqual(['002']);
    expect(calls).toHaveLength(1);
    expect(second.expires_at).toBe(first.expires_at);
    code(await search(client, { ...args, filters: { ...args.filters, category: 'changed' }, cursor: second.next_cursor }), 'invalid_request');
    await client.close(); clients = []; await app!.close(); await setupApp(true, ['available', 'category']);
    stubSearch();
    const resumed = await connect(await issued());
    const third = data(await search(resumed, { ...args, cursor: second.next_cursor }));
    expect(third.products.map((p: Data) => p.product_id)).toEqual(['003']);
    expect(third.expires_at).toBe(first.expires_at); expect(third.next_cursor).toBeUndefined();
    expect(calls).toEqual([{ query: 'pizza', limit: 100, filters: args.filters },
      { query: 'pizza', limit: 100, filters: args.filters, cursor: ' private/store-cursor ' }]);
    const outsider = await connect(await issued(other)); const count = calls.length;
    code(await search(outsider, { ...args, cursor: second.next_cursor }), 'not_found');
    await pool.query("UPDATE tool_results SET expires_at=clock_timestamp()-interval '1 second'");
    code(await search(resumed, { ...args, cursor: second.next_cursor }), 'not_found');
    expect(calls).toHaveLength(count);
  });

  it('rejects unconsumed custom filters and upstream cursors rather than silently dropping them', async () => {
    await app!.close(); await setupApp(true, ['available', 'category']);
    await activate(); const client = await connect(await issued());
    code(await search(client, { filters: { category: 'food' } }), 'unsupported_capability');
    expect(journal).toHaveLength(0);
    catalogue = () => ({ result_id: 'store-result', products: [], next_cursor: 'unmapped', expires_at: '2100-01-01T00:00:00Z' });
    code(await search(client), 'unsupported_capability');
    expect((await pool.query('SELECT id FROM tool_results')).rows).toEqual([]);
  });

  it('forwards variant to the integration boundary and preserves its explicitly confirmed composition and characteristics', async () => {
    variantDetail = { ...baseProduct(), variant_id: 'large', ingredients: ['mushrooms'] };
    await activate('B', f => {
      f.api.paths['/products/{id}'].get.requestBody = { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ProductInput' } } } };
      f.plan.operations.get_product.steps[0].request.body = { source: 'input', path: '' };
    });
    const client = await connect(await issued()); data(await search(client));
    const execute = vi.spyOn(app!.integration, 'execute').mockResolvedValue({ product: variantDetail, checked_at: stamp });
    const detail = data(await client.callTool({ name: 'get_product', arguments: { product_id: '001', variant_id: 'large' } }));
    expect(detail.product).toEqual(variantDetail);
    expect(execute.mock.calls.map(call => call[2])).toEqual([{ product_id: '001', variant_id: 'large' }]);
    code(await client.callTool({ name: 'get_product', arguments: { product_id: '001', variant_id: 'foreign' } }), 'not_found');
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await pool.query('SELECT variant_id,detail FROM selected_snapshots')).rows).toEqual([{ variant_id: 'large', detail: { ...detail, integration_version_id: 'integration' } }]);
  });

  it('checks history membership, flag, capability, dates and result currency without adding a buyer tool', async () => {
    await activate(); const client = await connect(await issued()); const result = data(await search(client));
    const path = `/api/results/${result.result_id}/products/001/price-history`;
    expect((await get(path)).json()).toEqual({ product_id: '001', points: [{ date: stamp, price: money }] });
    const count = journal.length;
    expect((await get(path, other)).statusCode).toBe(404);
    expect((await get(`/api/results/${result.result_id}/products/foreign/price-history`)).statusCode).toBe(404);
    expect(journal).toHaveLength(count);
    await Promise.all(clients.map(client => client.close())); clients = []; await app!.close(); await setupApp(false);
    expect((await get(path)).json().error.code).toBe('unsupported_capability'); expect(journal).toHaveLength(count);
    await app!.close(); await setupApp();
    await pool.query("UPDATE integration_capabilities SET status='unsupported' WHERE capability='price_history'");
    expect((await get(path)).json().error.code).toBe('unsupported_capability'); expect(journal).toHaveLength(count);
    await pool.query("UPDATE integration_capabilities SET status='supported' WHERE capability='price_history'");
    malformed = 'date'; expect((await get(path)).json().error.code).toBe('upstream_invalid');
    expect((await pool.query("SELECT capability FROM integration_capabilities WHERE status='suspended' ORDER BY capability")).rows).toEqual([{ capability: 'price_history' }]);
    await pool.query("UPDATE integration_capabilities SET status='supported' WHERE capability='price_history'");
    malformed = 'history-currency'; expect((await get(path)).json().error.code).toBe('upstream_invalid');
  });

  for (const fault of ['currency', 'shape', 'uri', 'unsafe-url', 'characteristic']) it(`suspends malformed ${fault} detail and dependent preparation, preserving unknown ingredients`, async () => {
    await activate(); const client = await connect(await issued()); data(await search(client)); malformed = fault;
    code(await client.callTool({ name: 'get_product', arguments: { product_id: '001' } }), 'upstream_invalid');
    expect((await pool.query('SELECT id FROM selected_snapshots')).rows).toEqual([]);
    expect((await pool.query("SELECT capability FROM integration_capabilities WHERE status='suspended' ORDER BY capability")).rows).toEqual([{ capability: 'get_product' }, { capability: 'prepare_order' }]);
    expect((await pool.query("SELECT status FROM integration_capabilities WHERE capability='search_products'")).rows[0].status).toBe('supported');
  });

  it('rechecks result expiry after detail/history HTTP before saving or returning personal data', async () => {
    await activate(); const client = await connect(await issued()); const result = data(await search(client));
    const detailGate = pauseResponse('/products/001');
    const detail = client.callTool({ name: 'get_product', arguments: { product_id: '001' } });
    await detailGate.entered;
    try { await pool.query("UPDATE tool_results SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [result.result_id]); }
    finally { detailGate.release(); }
    code(await detail, 'not_found');
    expect((await pool.query('SELECT id FROM selected_snapshots')).rows).toEqual([]);
    const next = data(await search(client));
    const historyGate = pauseResponse('/history/001');
    const history = get(`/api/results/${next.result_id}/products/001/price-history`).then(response => response);
    await historyGate.entered;
    try { await pool.query("UPDATE tool_results SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [next.result_id]); }
    finally { historyGate.release(); }
    expect((await history).json().error.code).toBe('not_found');
  });

  it('enforces expiry/revocation on standard initialize/list/call; cookie and other-store bearer never replace authority', async () => {
    await activate(); const token = await issued(); const client = await connect(token); data(await search(client));
    const rpc = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };
    const cookieOnly = await app!.inject({ method: 'POST', url: '/mcp', headers: { cookie: `${GUEST_COOKIE}=${guest.token}` }, payload: rpc });
    expect(cookieOnly.statusCode).toBe(401);
    const foreignRepo = new SessionRepository(pool, 'other-store'); const foreignGuest = await foreignRepo.create('guest', 3600, 3600);
    await expect(connect((await foreignRepo.issueMachine(foreignGuest.identity)).token)).rejects.toThrow();
    await pool.query('UPDATE mcp_credentials SET expires_at=issued_at+interval \'1 millisecond\' WHERE credential_hash=$1', [credentialHash(token)]);
    await expect(client.listTools()).rejects.toThrow(); await expect(search(client)).rejects.toThrow(); await expect(connect(token)).rejects.toThrow();
    const fresh = await issued(); const next = await connect(fresh);
    const credentialId = (await pool.query('SELECT id FROM mcp_credentials WHERE credential_hash=$1', [credentialHash(fresh)])).rows[0].id;
    await sessions.revokeMachine(guest.identity, credentialId);
    await expect(next.listTools()).rejects.toThrow(); await expect(search(next)).rejects.toThrow(); await expect(connect(fresh)).rejects.toThrow();
    const logoutToken = await issued(); const logoutClient = await connect(logoutToken);
    const logout = await app!.inject({ method: 'POST', url: '/api/session/logout', headers: { origin, cookie: `${GUEST_COOKIE}=${guest.token}` } });
    expect(logout.statusCode).toBe(204);
    await expect(logoutClient.listTools()).rejects.toThrow(); await expect(connect(logoutToken)).rejects.toThrow();
    expect((await pool.query('SELECT result FROM tool_results')).rows.map(r => JSON.stringify(r))).not.toContain(token);
  });

  it('shares the financial barrier with browser/agent, including prepare without local ID and foreign external orders', async () => {
    await activate(); const client = await connect(await issued());
    const prepared = data(await client.callTool({ name: 'prepare_order', arguments: prepareInput }));
    const foreign = await connect(await issued(other)); const count = journal.length;
    code(await foreign.callTool({ name: 'get_order', arguments: { external_order_id: prepared.external_order_id } }), 'not_found');
    code(await foreign.callTool({ name: 'cancel_order', arguments: { external_order_id: prepared.external_order_id, operation_key: 'foreign', reason: 'No' } }), 'not_found');
    const persisted = (await pool.query('SELECT fingerprint FROM order_versions WHERE id=$1', [prepared.version_id])).rows[0];
    const persistence = new PostgresPersistence(pool); const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    const order = await persistence.readOrder(owner, prepared.local_order_id);
    await persistence.confirmVersion(owner, order.id, order.revision, prepared.version_id, persisted.fingerprint);
    await persistence.beginAttempt(owner, order.id, { id: 'attempt', versionId: prepared.version_id, revision: order.revision, fingerprint: persisted.fingerprint,
      provider: 'synthetic', operationKey: 'pay', correlation: 'correlation', argsFingerprint: 'pay-args', total: money, minimumReserveMs: 0 });
    for (const args of [{ ...prepareInput, operation_key: 'new-key' }, { ...prepareInput, local_order_id: order.id, operation_key: 'new-key' }]) {
      code(await client.callTool({ name: 'prepare_order', arguments: args }), 'state_conflict');
    }
    code(await client.callTool({ name: 'cancel_order', arguments: { external_order_id: prepared.external_order_id, operation_key: 'cancel', reason: 'No' } }), 'state_conflict');
    await get('/api/agent-probe');
    await expect(agent!.execute('prepare_order', { ...prepareInput, local_order_id: order.id, operation_key: 'agent' })).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal).toHaveLength(count);
    expect((await pool.query('SELECT id FROM logical_orders')).rows).toEqual([{ id: order.id }]);
    expect((await pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'created' }]);
  });
});
