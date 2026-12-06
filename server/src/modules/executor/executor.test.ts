import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Executor, type ExecutorConfig, type GuardedIntent, type OrdersPolicy, type PolicyRequest } from './index.js';
import { testDatabase } from './postgres-fixture.js';
import { compositeFixture, fixture } from '../plan/test-fixtures.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import type { IntentToken, OwnerContext, VersionInput } from '../../platform/persistence/ports.js';

const owner: OwnerContext = { kind: 'owner', storeId: 'store', principalId: 'guest' };
const input = { local_order_id: 'order', operation_key: 'original-key', items: [{ product_id: ' 0001 ', quantity: 2 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 };
const money = (minor: string) => ({ minor, currency: 'RUB' });
const output = () => ({ local_order_id: 'order', logical_order_id: 'order', version_id: 'V', external_order_id: ' 00/order ', integration_version_id: 'integration',
  lines: [{ product_id: ' 0001 ', name: 'Synthetic item', quantity: 2, unit_price: money('500'), line_total: money('1000') }], fulfillment: { method: 'pickup' }, total: money('1000'),
  reservation: { reservation_id: ' 00/reserve ', status: 'active', expires_at: '2100-01-01T00:00:00Z' }, prepared_at: '2026-12-03T00:00:00Z' });
const version = (id: string): VersionInput => ({ id, externalOrderId: `external-${id}`, integrationVersionId: 'integration', lines: output().lines,
  fulfillment: { method: 'pickup' }, total: money('1000'), reservationId: `reserve-${id}`, reservationExpiresAt: new Date('2100-01-01T00:00:00Z'), fingerprint: `fingerprint-${id}` });
let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, repo: PostgresPersistence, schema: string;
let server: Server, origin: string;
let journal: { path: string; body: any; auth: string | undefined }[], effects: Record<string, number>, replies: Map<string, unknown>;
let loseReply: string | undefined, replyOutput: unknown, beforeReply: (() => Promise<void>) | undefined;
let config: ExecutorConfig;
let completed: unknown[];
let replyStatus: number;
const f = compositeFixture();
function policy(): OrdersPolicy {
  return {
    async prepare(request: PolicyRequest): Promise<GuardedIntent> {
      const args = request.input as typeof input;
      const order = await repo.readOrder(request.principal as OwnerContext, args.local_order_id);
      const created = await repo.prepareIntent(request.principal as OwnerContext, order.id, { id: randomUUID(), revision: order.revision, integrationVersionId: request.integrationVersionId,
        tool: request.operation, operationKey: args.operation_key, argsFingerprint: request.argsFingerprint, scope: order.current_version_id ? 'reprepare' : 'prepare',
        ...(order.current_version_id ? { reservationVersionId: order.current_version_id } : {}), mutates: true });
      const saved = await repo.readIntent(request.principal, order.id, created.intent.id);
      return { ...saved, context: { store_id: 'store', local_order_id: order.id, logical_order_id: order.id, order_version_id: 'V', operation_key: args.operation_key, requested_ttl_seconds: args.requested_ttl_seconds } };
    },
    async authorizeRead() { throw new Error('Read not authorized by synthetic policy'); },
    // This fixture applies no order/version state. The production orders owner must
    // atomically apply its snapshot AND completion; here actual PG verifies fencing.
    async complete(request, guard, token, result) {
      await repo.finishIntent(request.principal, guard.intent.logical_order_id, token, 'completed', result);
      completed.push(result);
    },
  };
}
const executor = (options = config, orders: OrdersPolicy | undefined = policy(), persistence = repo) => new Executor(JSON.stringify(f.plan), f.context, options, persistence, orders);
async function rows() { return (await pool.query('SELECT * FROM operation_intents')).rows; }

describe('durable executor against PostgreSQL 17 and real synthetic store HTTP', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `exec_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` }); repo = new PostgresPersistence(pool);
    await pool.query("INSERT INTO principals(id,store_id,kind) VALUES ('guest','store','guest'),('other','store','guest')");
    await pool.query("INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid','hash','1','{}','digest','active')");
    await repo.createOrder(owner, 'order');
    replyStatus = 200; journal = []; effects = {}; replies = new Map(); loseReply = undefined; replyOutput = output(); beforeReply = undefined; completed = [];
    server = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const path = req.url!; journal.push({ path, body, auth: req.headers.authorization });
      const key = `${path}:${body.request_key}`;
      if (!replies.has(key)) {
        effects[path] = (effects[path] ?? 0) + 1;
        replies.set(key, path === '/estimate' ? { estimate_id: ' 000/estimate ' } : replyOutput);
      }
      if (beforeReply) await beforeReply();
      if (loseReply === path) { loseReply = undefined; res.destroy(); return; }
      res.statusCode = replyStatus; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(replies.get(key)));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config = { storeId: 'store', integrationVersionId: 'integration', serverUrl: origin, destinations: { allowlist: [{ origin, internal: { operatorPermission: 'explicit synthetic store test permission' } }], timeoutMs: 2000, maxRequestBytes: 65536, maxResponseBytes: 65536 }, authHeaders: { authorization: 'synthetic-server-auth' },
      replay: Object.fromEntries(['calculate_estimate', 'allocate_estimate'].map(name => [name, { evidence: 'synthetic store reviewed replay behavior', originalKey: true, sameResult: true, concurrentSafe: true }])) };
  });
  afterEach(async () => {
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('chains B estimate and original key on both POSTs, stores both steps and replays without HTTP', async () => {
    const result = await executor().execute('prepare_order', input, owner);
    expect(result).toEqual(output());
    expect(journal).toEqual([
      { path: '/estimate', body: { items: input.items, request_key: 'original-key' }, auth: 'synthetic-server-auth' },
      { path: '/reserve', body: { estimate_id: ' 000/estimate ', request_key: 'original-key' }, auth: 'synthetic-server-auth' },
    ]);
    const persisted = await rows(); expect(persisted).toHaveLength(1); expect(persisted[0]).toMatchObject({ status: 'completed', operation_key: input.operation_key, result: output() });
    const steps = (await pool.query('SELECT step_id,derived_key,status,result FROM operation_steps ORDER BY step_id')).rows;
    expect(steps).toEqual([
      { step_id: 'quote', derived_key: input.operation_key, status: 'completed', result: { estimate_id: ' 000/estimate ' } },
      { step_id: 'reserve', derived_key: input.operation_key, status: 'completed', result: output() },
    ]);
    expect(await executor().execute('prepare_order', structuredClone(input), owner)).toEqual(result);
    expect(journal).toHaveLength(2); expect(effects).toEqual({ '/estimate': 1, '/reserve': 1 });
    await expect(executor().execute('prepare_order', { ...input, items: [{ product_id: ' 0001 ', quantity: 3 }] }, owner)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(journal).toHaveLength(2);
  });
  it('executes store A as one validated POST with the original operation key', async () => {
    const a = compositeFixture();
    a.api.paths['/prepare'] = { post: structuredClone(a.api.paths['/estimate'].post) };
    a.api.paths['/prepare'].post.operationId = 'prepare_one';
    a.api.paths['/prepare'].post.responses = structuredClone(a.api.paths['/reserve'].post.responses);
    a.context.operationPolicy.prepare_one = { purposes: ['prepare'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic A replay guarantee' }] };
    a.plan.operations.prepare_order.steps = [structuredClone(a.plan.operations.prepare_order.steps[0])];
    a.plan.operations.prepare_order.steps[0].operation_id = 'prepare_one';
    a.plan.operations.prepare_order.output = { source: 'step', step_id: 'quote', path: '' };
    a.refresh();
    const run = () => new Executor(JSON.stringify(a.plan), a.context, config, repo, policy()).execute('prepare_order', input, owner);
    expect(await run()).toEqual(output()); expect(await run()).toEqual(output());
    expect(journal).toEqual([{ path: '/prepare', body: { items: input.items, request_key: input.operation_key }, auth: 'synthetic-server-auth' }]);
    expect(effects).toEqual({ '/prepare': 1 });
  });
  it('injects a body-only original key when the validated request has no explicit body expression', async () => {
    const implicit = compositeFixture();
    const body = implicit.api.paths['/estimate'].post.requestBody.content['application/json'].schema;
    delete body.properties.items; body.required = ['request_key'];
    delete implicit.plan.operations.prepare_order.steps[0].request.body;
    implicit.refresh();
    expect(await new Executor(JSON.stringify(implicit.plan), implicit.context, config, repo, policy()).execute('prepare_order', input, owner)).toEqual(output());
    expect(journal[0].body).toEqual({ request_key: input.operation_key });
    expect(effects).toEqual({ '/estimate': 1, '/reserve': 1 });
  });
  it('rejects a policy result missing its server-assigned version before HTTP', async () => {
    const incomplete = policy(), prepare = incomplete.prepare;
    incomplete.prepare = async request => { const guard = await prepare(request); return { ...guard, context: { ...guard.context, order_version_id: undefined } }; };
    await expect(executor(config, incomplete).execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal).toEqual([]);
  });
  it('finishes from completed durable steps after a completion crash without POST replay proof', async () => {
    const crashing = policy(); crashing.complete = async () => { throw new Error('injected completion crash'); };
    await expect(executor({ ...config, replay: {} }, crashing).execute('prepare_order', input, owner)).rejects.toBeDefined();
    expect((await rows())[0].status).toBe('unknown');
    expect(await executor({ ...config, replay: {} }).execute('prepare_order', input, owner)).toEqual(output());
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']);
  });
  it('rejects undocumented success status before using its payload for another step', async () => {
    replyStatus = 201;
    await expect(executor().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'upstream_invalid' });
    expect(journal.map(j => j.path)).toEqual(['/estimate']); expect(completed).toEqual([]);
  });
  it('recovers a lost reserve reply through proven store replay, reuses durable estimate, one reserve effect', async () => {
    loseReply = '/reserve';
    await expect(executor().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    expect((await rows())[0].status).toBe('unknown');
    expect(await executor().execute('prepare_order', input, owner)).toEqual(output());
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve', '/reserve']);
    expect(journal[2].body).toEqual({ estimate_id: ' 000/estimate ', request_key: input.operation_key });
    expect(effects).toEqual({ '/estimate': 1, '/reserve': 1 });
  });
  it('crash after effect/before step commit survives a new repository and executor', async () => {
    class CrashAfterEffect extends PostgresPersistence {
      override async saveStep(...args: Parameters<PostgresPersistence['saveStep']>) {
        if (args[3].stepId === 'reserve' && args[3].status === 'completed') throw new Error('injected crash');
        return super.saveStep(...args);
      }
    }
    await expect(executor(config, policy(), new CrashAfterEffect(pool)).execute('prepare_order', input, owner)).rejects.toBeDefined();
    repo = new PostgresPersistence(pool);
    expect(await executor().execute('prepare_order', input, owner)).toEqual(output());
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve', '/reserve']);
    expect(effects).toEqual({ '/estimate': 1, '/reserve': 1 });
  });
  it('does not blind-replay an unknown POST without complete reviewed proof', async () => {
    loseReply = '/reserve';
    await expect(executor({ ...config, replay: {} }).execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    await expect(executor({ ...config, replay: {} }).execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']); expect(effects).toEqual({ '/estimate': 1, '/reserve': 1 });
  });
  it('rejects concurrent stale fencing and never duplicates store effects', async () => {
    const results = await Promise.allSettled([executor().execute('prepare_order', input, owner), executor().execute('prepare_order', input, owner)]);
    expect(results.some(r => r.status === 'fulfilled')).toBe(true);
    expect(effects).toEqual({ '/estimate': 1, '/reserve': 1 });
    expect((await rows())[0].result).toEqual(output());
  });
  it('rejects reprepare of reserve A behind the payment barrier before any HTTP', async () => {
    await repo.saveVersion(owner, 'order', '0', version('A'));
    await repo.confirmVersion(owner, 'order', '1', 'A', 'fingerprint-A');
    await repo.beginAttempt(owner, 'order', { id: 'attempt-A', versionId: 'A', revision: '1', fingerprint: 'fingerprint-A', provider: 'synthetic', operationKey: 'pay-key-A', correlation: 'correlation-A', argsFingerprint: 'pay-args-A', total: money('1000'), minimumReserveMs: 0 });
    await expect(executor().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal).toEqual([]); expect(effects).toEqual({}); expect(await rows()).toEqual([]);
    expect((await pool.query('SELECT status,operation_key FROM payment_attempts')).rows).toEqual([{ status: 'created', operation_key: 'pay-key-A' }]);
  });
  it('rejects a late response after edit before reserve HTTP or result application', async () => {
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const hit = new Promise<void>(resolve => { entered = resolve; });
    beforeReply = async () => { entered(); await held; };
    const pending = executor().execute('prepare_order', input, owner);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'stale_version' });
    await hit;
    await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B'));
    release(); await rejected;
    expect(journal.map(j => j.path)).toEqual(['/estimate']); expect(effects).toEqual({ '/estimate': 1 });
    expect(completed).toEqual([]);
    expect((await pool.query('SELECT status,result FROM operation_steps')).rows).toEqual([{ status: 'processing', result: null }]);
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
  });
  it('has no mutation bypass when orders policy is unavailable or principal is foreign', async () => {
    const missing = new Executor(JSON.stringify(f.plan), f.context, config, repo);
    await expect(missing.execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'dependency_unavailable' });
    await expect(executor().execute('prepare_order', input, { ...owner, principalId: 'other' })).rejects.toMatchObject({ code: 'not_found' });
    expect(journal).toEqual([]); expect(await rows()).toEqual([]);
  });
  it.each([
    ['overflow', (out: any) => { out.total.minor = '9223372036854775808'; }],
    ['unknown currency', (out: any) => { out.total.currency = 'XXX'; }],
    ['mixed currency', (out: any) => { out.lines[0].unit_price.currency = 'USD'; }],
    ['inexact lines', (out: any) => { out.lines[0].line_total.minor = '999'; }],
    ['substituted product', (out: any) => { out.lines[0].product_id = 'different'; }],
    ['changed quantity', (out: any) => { out.lines[0].quantity = 1; out.lines[0].line_total.minor = '500'; }],
    ['changed fulfillment', (out: any) => { out.fulfillment.method = 'delivery'; }],
    ['foreign version', (out: any) => { out.version_id = 'foreign'; }],
    ['foreign logical order', (out: any) => { out.logical_order_id = 'foreign'; }],
  ])('does not apply %s store output', async (_label, mutate) => {
    mutate(replyOutput);
    await expect(executor().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'upstream_invalid' });
    expect(completed).toEqual([]); expect((await rows())[0].status).toBe('unknown');
  });
  it.each(['header', 'query'])('rejects model mappings into declared %s API-key credentials', async location => {
    const detail = fixture();
    detail.api.components.securitySchemes = { storeAuth: { type: 'apiKey', in: location, name: 'X-Store-Key' } };
    detail.api.paths['/products/{id}'].get.parameters.push({ name: 'X-Store-Key', in: location, schema: { type: 'string', minLength: 1 } });
    detail.plan.operations.get_product.steps[0].request[location === 'header' ? 'headers' : 'query'] = { 'X-Store-Key': { source: 'input', path: '/product_id' } };
    detail.refresh();
    expect(() => new Executor(JSON.stringify(detail.plan), detail.context, config, repo)).toThrow('invalid_plan');
    expect(journal).toEqual([]);
  });
  it('rejects unvalidated URL/auth mappings and runtime URL/auth substitution before effects', async () => {
    const malicious = structuredClone(f.plan); malicious.operations.prepare_order.steps[0].request.headers = { Authorization: { source: 'literal', value: 'model-auth' } };
    expect(() => new Executor(JSON.stringify(malicious), f.context, config, repo, policy())).toThrow();
    await expect(executor().execute('prepare_order', { ...input, url: 'http://169.254.169.254', authorization: 'model-auth' }, owner)).rejects.toMatchObject({ code: 'invalid_request' });
    const detail = fixture();
    const read = new Executor(JSON.stringify(detail.plan), detail.context, config, repo);
    for (const product_id of ['..', '../admin', '%2e%2e', 'https://evil.test', '\\metadata']) await expect(read.execute('get_product', { product_id }, owner)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(journal).toEqual([]); expect(effects).toEqual({});
  });
});
