import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.js';
import { credential, credentialHash, GUEST_COOKIE } from '../../platform/security/primitives.js';
import { createExecutorModule } from './entrypoints.js';
import type { BoundStoreTools } from './service.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPostgresExecutor, Executor, PostgresOrdersPolicy, type ExecutorConfig, type PolicyRequest } from './index.js';
import { canonicalPlan, sha256 } from '../plan/index.js';
import { compositeFixture, obj, original, str } from '../plan/test-fixtures.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import type { OwnerContext, VersionInput } from '../../platform/persistence/ports.js';
import { fingerprint } from '../../domain/fingerprint.js';
import { testDatabase } from './postgres-fixture.js';

const owner: OwnerContext = { kind: 'owner', storeId: 'store', principalId: 'guest' };
const worker = { kind: 'financial-worker', storeId: 'store' } as const;
const money = { minor: '1000', currency: 'RUB' };
const input = { local_order_id: 'order', operation_key: 'original-key', items: [{ product_id: ' 001 ', quantity: 2 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 };
const snapshot = () => ({ local_order_id: 'ignored', logical_order_id: 'ignored', version_id: 'ignored', integration_version_id: 'integration', external_order_id: ' 00/order ',
  lines: [{ product_id: ' 001 ', name: 'Synthetic item', quantity: 2, unit_price: { ...money, minor: '500' }, line_total: money }], fulfillment: input.fulfillment, total: money,
  reservation: { reservation_id: ' 00/reserve ', status: 'active', expires_at: '2100-01-01T00:00:00Z' }, prepared_at: '2026-12-03T00:00:00Z' });
const version = (id: string): VersionInput => ({ id, externalOrderId: `external-${id}`, integrationVersionId: 'integration', lines: snapshot().lines,
  fulfillment: input.fulfillment, total: money, reservationId: `reserve-${id}`, reservationExpiresAt: new Date('2100-01-01T00:00:00Z'), fingerprint: `fingerprint-${id}` });
let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, repo: PostgresPersistence, schema: string;
let server: Server, config: ExecutorConfig, f: ReturnType<typeof compositeFixture>;
let journal: { path: string; key?: string; body: any }[], effects: Map<string, number>, replies: Map<string, unknown>;
let beforeReply: ((path: string) => Promise<void>) | undefined, lostReply: boolean;
const request = (args = input): PolicyRequest => ({ operation: 'prepare_order', input: args, argsFingerprint: sha256(canonicalPlan(args)), storeId: 'store', integrationVersionId: 'integration', principal: owner });
const run = () => createPostgresExecutor(JSON.stringify(f.plan), f.context, config, pool);
const intents = async () => (await pool.query('SELECT * FROM operation_intents ORDER BY created_at,id')).rows;
async function seedA() {
  await repo.saveVersion(owner, 'order', '0', version('A'));
  await repo.confirmVersion(owner, 'order', '1', 'A', 'fingerprint-A');
  await repo.beginAttempt(owner, 'order', { id: 'attempt-A', versionId: 'A', revision: '1', fingerprint: 'fingerprint-A', provider: 'synthetic', operationKey: 'pay-key-A', correlation: 'correlation-A', argsFingerprint: 'pay-args-A', total: money, minimumReserveMs: 0 });
}

describe('production shared orders policy with PostgreSQL 17 and HTTP', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `policy_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` }); repo = new PostgresPersistence(pool);
    await pool.query("INSERT INTO principals(id,store_id,kind) VALUES ('guest','store','guest'),('other','store','guest')");
    await repo.createOrder(owner, 'order');
    f = compositeFixture();
    // Real normalized plans inject local identities from the committed server context.
    f.plan.operations.prepare_order.output = { source: 'object', fields: Object.fromEntries(Object.keys(snapshot()).map(key => [key,
      ['local_order_id', 'logical_order_id', 'version_id'].includes(key) ? { source: 'context', name: key === 'version_id' ? 'order_version_id' : key } : { source: 'step', step_id: 'reserve', path: `/${key}` }])) };
    f.api.paths['/cancel'] = { post: { operationId: 'cancel', requestBody: { required: true, content: { 'application/json': { schema: obj({ external_order_id: str, reason: str, request_key: str }) } } }, responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/CancelOutput' } } } } } } };
    f.context.operationPolicy.cancel = { purposes: ['cancel'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic cancel replay' }] };
    f.plan.operations.cancel_order = { steps: [{ id: 'cancel', operation_id: 'cancel', idempotency: { location: 'body', field: 'request_key', value: original }, request: { body: { source: 'input', path: '' } } }], output: { source: 'step', step_id: 'cancel', path: '' } };
    // operation_key is bound by the executor as request_key, not sent as an extra field.
    f.plan.operations.cancel_order.steps[0].request.body = { source: 'object', fields: { external_order_id: { source: 'input', path: '/external_order_id' }, reason: { source: 'input', path: '/reason' } } };
    f.plan.capabilities.cancel_order = { enabled: true, depends_on: [] };
    f.api.paths['/order'] = { get: { operationId: 'order', parameters: [{ name: 'external_order_id', in: 'query', required: true, schema: str }], responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderOutput' } } } } } } };
    f.context.operationPolicy.order = { purposes: ['get'] };
    f.plan.operations.get_order = { steps: [{ id: 'read', operation_id: 'order', request: { query: { external_order_id: { source: 'input', path: '/external_order_id' } } } }], output: { source: 'step', step_id: 'read', path: '' } };
    f.plan.capabilities.get_order = { enabled: true, depends_on: [] }; f.event(); f.refresh();
    await pool.query("INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid',$1,'1',$2,$3,'active')", [sha256(f.context.openapi), JSON.stringify(f.plan), sha256(canonicalPlan(f.plan))]);
    journal = []; effects = new Map(); replies = new Map(); beforeReply = undefined; lostReply = false;
    server = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const path = new URL(req.url!, 'http://synthetic.invalid').pathname;
      const key = `${path}:${body.request_key ?? req.headers['idempotency-key'] ?? ''}`;
      journal.push({ path, key, body });
      if (!replies.has(key)) {
        effects.set(path, (effects.get(path) ?? 0) + 1);
        const out = snapshot();
        replies.set(key, path === '/estimate' ? { estimate_id: ' 00/estimate ' } : path === '/cancel' ? { external_order_id: body.external_order_id, canceled: true, reservation_status: 'released' } : path === '/events' ? { payment: { event_id: body.event_id, result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' }, refund: { event_id: body.event_id, result: 'processed' } } : path === '/order' ? { external_order_id: out.external_order_id, lines: out.lines, fulfillment: out.fulfillment, total: out.total, reservation: out.reservation, store_status: 'reserved', checked_at: out.prepared_at } : out);
      }
      if (beforeReply) await beforeReply(path);
      if (lostReply && path === '/reserve') { lostReply = false; res.destroy(); return; }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(replies.get(key)));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config = { storeId: 'store', integrationVersionId: 'integration', serverUrl: origin, destinations: { allowlist: [{ origin, internal: { operatorPermission: 'explicit synthetic store test permission' } }], timeoutMs: 2000, maxRequestBytes: 65536, maxResponseBytes: 65536 },
      replay: Object.fromEntries(['calculate_estimate', 'allocate_estimate'].map(name => [name, { evidence: 'synthetic reviewed replay', originalKey: true, sameResult: true, concurrentSafe: true }])) };
  });
  afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('atomically saves immutable snapshot, reservation and result; restart replay makes no HTTP', async () => {
    const result = await run().execute('prepare_order', input, owner) as any;
    const intent = (await intents())[0];
    expect(result).toEqual({ ...snapshot(), local_order_id: 'order', logical_order_id: 'order', version_id: intent.id });
    expect(await repo.readOrder(owner, 'order')).toMatchObject({ current_version_id: intent.id, revision: '2', paid_version_id: null, status: 'awaiting_confirmation' });
    expect((await pool.query('SELECT id,external_order_id,lines,total_minor,currency,fingerprint FROM order_versions')).rows).toEqual([{ id: intent.id, external_order_id: ' 00/order ', lines: snapshot().lines, total_minor: '1000', currency: 'RUB', fingerprint: fingerprint(result) }]);
    expect((await pool.query('SELECT order_version_id,reservation_id,status FROM reservations')).rows).toEqual([{ order_version_id: intent.id, reservation_id: ' 00/reserve ', status: 'active' }]);
    expect(intent).toMatchObject({ status: 'completed', result, operation_key: input.operation_key });
    expect(await run().execute('prepare_order', input, owner)).toEqual(result);
    await expect(run().execute('prepare_order', { ...input, requested_ttl_seconds: 30 }, owner)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(journal.map(j => j.body)).toEqual([{ items: input.items, request_key: input.operation_key }, { estimate_id: ' 00/estimate ', request_key: input.operation_key }]);
  });

  it('recovers lost reply using persisted estimate and original identity, one reserve effect', async () => {
    lostReply = true;
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    const intent = (await intents())[0];
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
    const result = await run().execute('prepare_order', input, owner) as any;
    expect(result.version_id).toBe(intent.id);
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve', '/reserve']);
    expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
  });

  it('executes A through the same production policy as one POST and saves the real snapshot', async () => {
    f.api.paths['/prepare'] = { post: structuredClone(f.api.paths['/estimate'].post) };
    f.api.paths['/prepare'].post.operationId = 'prepare_one';
    f.api.paths['/prepare'].post.responses = structuredClone(f.api.paths['/reserve'].post.responses);
    f.context.operationPolicy.prepare_one = { purposes: ['prepare'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic A replay' }] };
    const step = structuredClone(f.plan.operations.prepare_order.steps[0]); step.operation_id = 'prepare_one'; step.id = 'reserve';
    f.plan.operations.prepare_order.steps = [step]; f.refresh();
    const result = await run().execute('prepare_order', input, owner) as any;
    expect(await run().execute('prepare_order', input, owner)).toEqual(result);
    expect(journal).toEqual([{ path: '/prepare', key: '/prepare:original-key', body: { items: input.items, request_key: input.operation_key } }]);
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBe(result.version_id);
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([{ id: result.version_id }]);
    expect([...effects]).toEqual([['/prepare', 1]]);
  });

  it('cannot change keys or arguments to bypass unresolved effects, or replay without proof', async () => {
    config.replay = {}; lostReply = true;
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    await expect(run().execute('prepare_order', { ...input, requested_ttl_seconds: 30 }, owner)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(run().execute('prepare_order', { ...input, operation_key: 'another-key' }, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']);
    expect((await intents()).map(intent => intent.status)).toEqual(['unknown']);
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
  });

  it('rolls back snapshot and reservation together on a completion failure and recovers saved steps', async () => {
    await pool.query(`CREATE FUNCTION fail_reserve() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE='23514'; END $$;
      CREATE TRIGGER injected BEFORE INSERT ON reservations FOR EACH ROW EXECUTE FUNCTION fail_reserve()`);
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBeNull();
    expect((await intents())[0].status).toBe('unknown');
    await pool.query('DROP TRIGGER injected ON reservations');
    config.replay = {};
    await run().execute('prepare_order', input, owner);
    expect(journal).toHaveLength(2); expect((await intents())[0].status).toBe('completed');
  });

  it('rejects late final HTTP response after edit; no stale snapshot/reservation/result applies', async () => {
    beforeReply = async path => { if (path === '/reserve') await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B')); };
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'stale_version' });
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([{ id: 'B' }]);
    expect((await pool.query('SELECT order_version_id FROM reservations')).rows).toEqual([{ order_version_id: 'B' }]);
    expect((await intents())[0]).toMatchObject({ status: 'processing', result: null });
    expect((await pool.query("SELECT status,result FROM operation_steps WHERE step_id='reserve'")).rows).toEqual([{ status: 'processing', result: null }]);
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'stale_version' });
    expect(journal).toHaveLength(2);
  });

  it('rejects edit between durable last step and atomic completion using the production policy', async () => {
    class EditedCompletion extends PostgresOrdersPolicy {
      override async complete(...args: Parameters<PostgresOrdersPolicy['complete']>) {
        await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B'));
        return super.complete(...args);
      }
    }
    const exec = new Executor(JSON.stringify(f.plan), f.context, config, repo, new EditedCompletion(pool));
    await expect(exec.execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'stale_version' });
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([{ id: 'B' }]);
    expect((await intents())[0]).toMatchObject({ status: 'processing', result: null });
  });

  it('rejects a stale fence at completion without changing state', async () => {
    const policy = new PostgresOrdersPolicy(pool), req = request(), guard = await policy.prepare(req);
    const first = await repo.fenceIntent(owner, 'order', guard.intent);
    await repo.fenceIntent(owner, 'order', first);
    const result = { ...snapshot(), local_order_id: 'order', logical_order_id: 'order', version_id: guard.intent.id };
    await expect(policy.complete(req, guard, first, result)).rejects.toMatchObject({ code: 'stale_version' });
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
  });

  it.each(['created', 'pending', 'unknown', 'succeeded'])('blocks reserve-A reprepare and cancel before HTTP behind %s payment', async status => {
    await seedA();
    if (status === 'succeeded') await repo.applyVerifiedSuccess(worker, 'order', { attemptId: 'attempt-A', providerPaymentId: 'provider-A', correlation: 'correlation-A', amount: money, evidenceRef: 'synthetic evidence' });
    else if (status !== 'created') await pool.query('UPDATE payment_attempts SET status=$1 WHERE id=$2', [status, 'attempt-A']);
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(run().execute('cancel_order', { external_order_id: 'external-A', operation_key: 'cancel', reason: 'buyer request' }, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    const { local_order_id, ...withoutId } = input;
    await expect(run().execute('prepare_order', withoutId, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal).toEqual([]); expect([...effects]).toEqual([]); expect(await intents()).toEqual([]);
    expect((await pool.query('SELECT order_version_id,operation_key,status FROM payment_attempts')).rows).toEqual([{ order_version_id: 'A', operation_key: 'pay-key-A', status }]);
  });

  it('blocks begin against a prepared mutation under the same logical-order guard', async () => {
    await repo.saveVersion(owner, 'order', '0', version('A')); await repo.confirmVersion(owner, 'order', '1', 'A', 'fingerprint-A');
    const guard = await new PostgresOrdersPolicy(pool).prepare(request());
    await expect(repo.beginAttempt(owner, 'order', { id: 'attempt', versionId: 'A', revision: guard.intent.revision, fingerprint: 'fingerprint-A', provider: 'synthetic', operationKey: 'payment', correlation: 'correlation', argsFingerprint: 'args', total: money, minimumReserveMs: 0 })).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await pool.query('SELECT id FROM payment_attempts')).rows).toEqual([]); expect(journal).toEqual([]);
  });

  it('cannot bypass shared orders policy by mapping normalized cancel to GET', async () => {
    const operation = structuredClone(f.api.paths['/cancel'].post);
    delete operation.requestBody;
    operation.parameters = ['external_order_id', 'reason'].map(name => ({ name, in: 'query', required: true, schema: str }));
    f.api.paths['/cancel'] = { get: operation };
    const step = f.plan.operations.cancel_order.steps[0]; delete step.idempotency;
    step.request = { query: { external_order_id: { source: 'input', path: '/external_order_id' }, reason: { source: 'input', path: '/reason' } } }; f.refresh();
    await seedA();
    const args = { external_order_id: 'external-A', operation_key: 'cancel', reason: 'buyer request' };
    await expect(run().execute('cancel_order', args, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    const missingPolicy = new Executor(JSON.stringify(f.plan), f.context, config, repo);
    await expect(missingPolicy.execute('cancel_order', args, owner)).rejects.toMatchObject({ code: 'dependency_unavailable' });
    expect(journal).toEqual([]); expect(await intents()).toEqual([]);
  });

  it('rejects foreign principal/store/worker and foreign external ID before network', async () => {
    await repo.saveVersion(owner, 'order', '0', version('A'));
    for (const principal of [{ ...owner, principalId: 'other' }, { ...owner, storeId: 'foreign' }, worker]) {
      await expect(run().execute('prepare_order', input, principal)).rejects.toBeDefined();
      await expect(run().execute('get_order', { external_order_id: 'external-A' }, principal)).rejects.toBeDefined();
      await expect(run().execute('cancel_order', { external_order_id: 'external-A', operation_key: 'cancel', reason: 'buyer request' }, principal)).rejects.toBeDefined();
    }
    expect(journal).toEqual([]); expect(await intents()).toEqual([]);
  });

  it('reprepare preserves original version/consent, applies a new immutable version, and replays after current changed', async () => {
    await repo.saveVersion(owner, 'order', '0', version('A')); await repo.confirmVersion(owner, 'order', '1', 'A', 'fingerprint-A');
    const result = await run().execute('prepare_order', input, owner) as any;
    expect((await intents())[0]).toMatchObject({ scope: 'reprepare', reservation_version_id: 'A', status: 'completed' });
    expect((await repo.readOrder(owner, 'order'))).toMatchObject({ current_version_id: result.version_id, revision: '3', status: 'awaiting_confirmation' });
    expect((await pool.query('SELECT order_version_id FROM consents')).rows).toEqual([{ order_version_id: 'A' }]);
    await repo.saveVersion(owner, 'order', '3', version('B'));
    expect(await run().execute('prepare_order', input, owner)).toEqual(result); expect(journal).toHaveLength(2);
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
  });

  it('cancel atomically releases original reservation and returns its saved result on replay', async () => {
    await run().execute('prepare_order', input, owner);
    const args = { external_order_id: ' 00/order ', operation_key: 'cancel-key', reason: 'buyer request' };
    expect(await run().execute('get_order', { external_order_id: args.external_order_id }, owner)).toMatchObject({ external_order_id: args.external_order_id, total: money });
    const result = await run().execute('cancel_order', args, owner);
    expect(result).toEqual({ external_order_id: args.external_order_id, canceled: true, reservation_status: 'released' });
    expect((await repo.readOrder(owner, 'order')).status).toBe('canceled');
    expect((await pool.query('SELECT status FROM reservations')).rows).toEqual([{ status: 'released' }]);
    expect(await run().execute('cancel_order', args, owner)).toEqual(result);
    await expect(run().execute('cancel_order', { ...args, reason: 'changed' }, owner)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(effects.get('/cancel')).toBe(1); expect(journal.filter(j => j.path === '/cancel')).toHaveLength(1);
  });

  it('allocates one first-order identity and replays it across replicas without minting another order', async () => {
    const fresh = { ...owner, principalId: 'other' }, { local_order_id, ...args } = input;
    const outcomes = await Promise.allSettled([run().execute('prepare_order', args, fresh), run().execute('prepare_order', args, fresh)]);
    expect(outcomes.some(outcome => outcome.status === 'fulfilled')).toBe(true);
    const result = await run().execute('prepare_order', args, fresh) as any;
    expect((await repo.readOrder(fresh, result.local_order_id)).current_version_id).toBe(result.version_id);
    expect((await pool.query("SELECT id FROM logical_orders WHERE principal_id='other'")).rows).toEqual([{ id: result.local_order_id }]);
    expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
    await expect(run().execute('prepare_order', { ...args, operation_key: 'new-key' }, fresh)).rejects.toMatchObject({ code: 'state_conflict' });
  });

  it('binds worker event to immutable paid A at current B and leaves acknowledgement lease-fenced', async () => {
    await seedA(); await repo.saveVersion(owner, 'order', '1', version('B'));
    await repo.applyVerifiedSuccess(worker, 'order', { attemptId: 'attempt-A', providerPaymentId: 'provider-A', correlation: 'correlation-A', amount: money, evidenceRef: 'synthetic evidence' });
    const event = (await pool.query('SELECT * FROM outbox')).rows[0];
    await expect(run().execute('deliver_event', { ...event.payload, order_version_id: 'B' }, worker)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal).toEqual([]);
    expect(await run().execute('deliver_event', event.payload, worker)).toMatchObject({ event_id: event.event_id, fulfillment_outcome: 'fulfilled', reservation_status: 'committed' });
    expect((await intents())[0]).toMatchObject({ order_version_id: 'A', operation_key: event.event_id, status: 'completed' });
    expect((await repo.readOrder(owner, 'order'))).toMatchObject({ current_version_id: 'B', paid_version_id: 'A', status: 'paid_pending_business' });
    expect((await pool.query('SELECT status FROM outbox')).rows).toEqual([{ status: 'pending' }]);
    expect((await pool.query("SELECT status FROM reservations WHERE order_version_id='A'")).rows).toEqual([{ status: 'active' }]);
    await run().execute('deliver_event', event.payload, worker); expect(journal).toHaveLength(1);
  });

  describe('registered authenticated browser, agent tools and SDK MCP entrypoints', () => {
    let app: FastifyInstance, token: string, machine: string, agent: BoundStoreTools, client: Client | undefined, mount: string | undefined;
    const origin = 'https://widget.synthetic.invalid';
    const browserBody = () => ({ local_order_id: 'order', cart_id: 'cart', cart_revision: 0, operation_key: input.operation_key, fulfillment: input.fulfillment });
    const headers = () => ({ origin, cookie: `${GUEST_COOKIE}=${token}` });
    const browser = (body = browserBody()) => app.inject({ method: 'POST', url: '/api/orders/prepare', headers: headers(), payload: body });
    const bindings = () => ({ plan: JSON.stringify(f.plan), validation: f.context, config });
    async function start(mode: 'direct' | 'mount' | 'absent' = 'direct') {
      if (app) await app.close();
      let env: NodeJS.ProcessEnv = {};
      if (mode === 'mount') {
        mount = await mkdtemp(join(tmpdir(), 'executor-bindings-'));
        const path = join(mount, 'bindings.json');
        await writeFile(path, JSON.stringify(bindings()), { mode: 0o600 }); env = { EXECUTOR_BINDINGS_FILE: path };
      }
      app = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [
        createExecutorModule({ pool, storeId: 'store', redis: { eval: async () => 1 }, env, ...(mode === 'direct' ? { bindings: bindings() } : {}) }),
        // A consumer of the production agent-tool interface. This is a dispatch
        // seam, not a model/chat implementation or a substitute orders policy.
        { name: 'agent-consumer', async register(server) {
          server.get('/api/agent-probe', request => { agent = server.storeTools.forAgent(request); return { bound: true }; });
        } },
      ]);
      await app.ready();
      machine = (await app.security.repository.issueMachine({ kind: 'guest', storeId: 'store', principalId: 'guest', sessionId: 'session', expiresAt: new Date('2100-01-01') })).token;
      expect((await app.inject({ method: 'GET', url: '/api/agent-probe', headers: headers() })).statusCode).toBe(200);
    }
    async function mcp() {
      if (client) return client;
      await app.listen({ port: 0, host: '127.0.0.1' });
      const address = app.server.address() as AddressInfo;
      client = new Client({ name: 'executor-entrypoint-test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${machine}` } } }));
      return client;
    }
    async function invoke(channel: string, args = input) {
      if (channel === 'browser') {
        const response = await browser();
        return { error: response.json().error, result: response.json().snapshot, status: response.statusCode };
      }
      if (channel === 'agent') {
        try { return { result: await agent.execute('prepare_order', args) }; }
        catch (error) { return { error }; }
      }
      const result = await (await mcp()).callTool({ name: 'prepare_order', arguments: args });
      return result.isError ? { error: JSON.parse((result.content as any)[0].text).error } : { result: result.structuredContent };
    }
    beforeEach(async () => {
      token = credential('guest');
      await pool.query(`INSERT INTO guest_sessions(id,store_id,principal_id,credential_hash,expires_at) VALUES ('session','store','guest',$1,'2100-01-01')`, [credentialHash(token)]);
      await pool.query("INSERT INTO conversations(id,store_id,principal_id,expires_at) VALUES ('conversation','store','guest','2100-01-01')");
      await pool.query(`INSERT INTO carts(id,store_id,principal_id,conversation_id,items) VALUES ('cart','store','guest','conversation',$1)`, [JSON.stringify([{ ...input.items[0], selected_snapshot_id: 'selected', name: 'Synthetic item', unit_price: { minor: '500', currency: 'RUB' } }])]);
      await pool.query("INSERT INTO selected_snapshots(id,store_id,principal_id,conversation_id,product_id,detail) VALUES ('selected','store','guest','conversation',' 001 ','{}')");
      await start();
    });
    afterEach(async () => { await client?.close(); client = undefined; await app?.close(); if (mount) await rm(mount, { recursive: true, force: true }); mount = undefined; });

    it('browser prepares from its persisted cart and returns the contracted order; same key replays without HTTP', async () => {
      const first = await browser(); expect(first.statusCode).toBe(201);
      const order = first.json();
      expect(order).toMatchObject({ id: 'order', logical_order_id: 'order', version_id: order.snapshot.version_id, current_version_id: order.snapshot.version_id, paid_version_id: null, status: 'awaiting_confirmation', consent: 'none', refunds: [], snapshot: { total: money, lines: snapshot().lines } });
      expect((await browser()).json()).toEqual(order);
      expect(journal.map(j => j.body)).toEqual([{ items: input.items, request_key: input.operation_key }, { estimate_id: ' 00/estimate ', request_key: input.operation_key }]);
      // Same normalized items with a changed original browser request still conflict.
      await pool.query("UPDATE carts SET revision=1 WHERE id='cart'");
      const changed = await browser({ ...browserBody(), cart_revision: 1 });
      expect(changed.statusCode).toBe(409); expect(changed.json().error.code).toBe('idempotency_conflict');
      expect(journal).toHaveLength(2); expect((await intents())[0].status).toBe('completed');
    });

    it('browser replay uses its durable original input/result after cart and current-version edits', async () => {
      const first = await browser(); expect(first.statusCode).toBe(201);
      const original = first.json();
      const metadata = (await pool.query("SELECT derived_key,status,result FROM operation_steps WHERE step_id='__browser_input'")).rows;
      expect(metadata).toEqual([{ derived_key: input.operation_key, status: 'completed', result: { input, cart: { cartId: 'cart', revision: '0', requestFingerprint: sha256(canonicalPlan(browserBody())) } } }]);
      await pool.query("UPDATE carts SET revision=1,items='[]' WHERE id='cart'");
      await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B'));
      // A fresh module/process still resolves the original durable normalization.
      await start();
      const replay = await browser(); expect(replay.statusCode).toBe(201); expect(replay.json()).toEqual(original);
      expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
      expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']);
      expect((await browser({ ...browserBody(), cart_revision: 1 })).json().error.code).toBe('idempotency_conflict');
      expect(journal).toHaveLength(2);
    });

    it('official SDK negotiates, lists exactly five schemas, executes and replays original-key B', async () => {
      const sdk = await mcp(), listed = await sdk.listTools();
      expect(listed.tools.map(t => t.name)).toEqual(['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order']);
      expect(listed.tools.find(t => t.name === 'prepare_order')?.inputSchema.required).toContain('operation_key');
      const first = await sdk.callTool({ name: 'prepare_order', arguments: input });
      expect(first.isError).not.toBe(true); expect(first.structuredContent).toMatchObject({ total: money, external_order_id: ' 00/order ', logical_order_id: 'order' });
      expect((await sdk.callTool({ name: 'prepare_order', arguments: input })).structuredContent).toEqual(first.structuredContent);
      const changed = await sdk.callTool({ name: 'prepare_order', arguments: { ...input, requested_ttl_seconds: 30 } });
      expect(changed.isError).toBe(true); expect(JSON.parse((changed.content as any)[0].text).error.code).toBe('idempotency_conflict');
      expect(journal.map(j => j.body)).toEqual([{ items: input.items, request_key: input.operation_key }, { estimate_id: ' 00/estimate ', request_key: input.operation_key }]);
      expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
    });

    it.each(['browser', 'agent', 'mcp'].flatMap(channel => ['created', 'pending', 'unknown', 'succeeded'].map(status => [channel, status])))('%s rejects reserve-A reprepare behind %s payment with zero HTTP/intent effects', async (channel, status) => {
      await seedA();
      if (status === 'succeeded') await repo.applyVerifiedSuccess(worker, 'order', { attemptId: 'attempt-A', providerPaymentId: 'provider-A', correlation: 'correlation-A', amount: money, evidenceRef: 'synthetic evidence' });
      else if (status !== 'created') await pool.query('UPDATE payment_attempts SET status=$1 WHERE id=$2', [status, 'attempt-A']);
      expect((await invoke(channel)).error).toMatchObject({ code: 'state_conflict' });
      expect(journal).toEqual([]); expect([...effects]).toEqual([]); expect(await intents()).toEqual([]);
      expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('A');
      expect((await pool.query('SELECT order_version_id,operation_key,status FROM payment_attempts')).rows).toEqual([{ order_version_id: 'A', operation_key: 'pay-key-A', status }]);
    });

    it.each(['browser', 'agent', 'mcp'])('%s discards a late reply after edit and cannot retry stale intent into another HTTP effect', async channel => {
      beforeReply = async path => { if (path === '/reserve') await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B')); };
      expect((await invoke(channel)).error).toMatchObject({ code: 'stale_version' });
      expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
      expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([{ id: 'B' }]);
      expect((await pool.query('SELECT order_version_id FROM reservations')).rows).toEqual([{ order_version_id: 'B' }]);
      expect((await intents())[0]).toMatchObject({ status: 'processing', result: null });
      expect((await pool.query("SELECT status,result FROM operation_steps WHERE step_id='reserve'")).rows).toEqual([{ status: 'processing', result: null }]);
      expect((await invoke(channel)).error).toMatchObject({ code: 'stale_version' });
      expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']);
    });

    it.each(['browser', 'agent', 'mcp'])('%s recovers a lost reply through durable store replay with no second reserve effect', async channel => {
      lostReply = true;
      expect((await invoke(channel)).error).toMatchObject({ code: 'operation_unknown' });
      const intent = (await intents())[0]; expect(intent.status).toBe('unknown');
      const recovered = await invoke(channel);
      expect(recovered.error).toBeUndefined(); expect(recovered.result).toMatchObject({ version_id: intent.id, total: money });
      expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve', '/reserve']);
      expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
      expect((await intents())[0].status).toBe('completed');
    });

    it('browser rejects missing/foreign Origin, foreign owner, injected items and stale/unverified cart before HTTP', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/orders/prepare', headers: { cookie: headers().cookie }, payload: browserBody() })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/api/orders/prepare', headers: { ...headers(), origin: 'https://foreign.invalid' }, payload: browserBody() })).statusCode).toBe(403);
      const other = await app.security.repository.create('guest', 3600, 3600);
      expect((await app.inject({ method: 'POST', url: '/api/orders/prepare', headers: { origin, cookie: `${GUEST_COOKIE}=${other.token}` }, payload: browserBody() })).statusCode).toBe(404);
      expect((await browser({ ...browserBody(), items: input.items } as any)).json().error.code).toBe('invalid_request');
      expect((await browser({ ...browserBody(), cart_revision: 1 })).json().error.code).toBe('stale_version');
      await pool.query("DELETE FROM selected_snapshots WHERE id='selected'");
      expect((await browser()).json().error.code).toBe('state_conflict');
      expect(journal).toEqual([]); expect(await intents()).toEqual([]);
    });

    it('browser cart edit during last HTTP cannot save a stale immutable snapshot', async () => {
      beforeReply = async path => { if (path === '/reserve') await pool.query("UPDATE carts SET revision=revision+1 WHERE id='cart'"); };
      const response = await browser(); expect(response.json().error.code).toBe('stale_version');
      expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
      expect((await pool.query('SELECT order_version_id FROM reservations')).rows).toEqual([]);
      expect((await repo.readOrder(owner, 'order')).current_version_id).toBeNull();
      expect((await intents())[0].status).toBe('unknown'); expect(journal).toHaveLength(2);
    });

    it('bound agent callbacks cannot choose a principal or worker tool and lose authority at logout', async () => {
      await expect(agent.execute('prepare_order', { ...input, principalId: 'other', storeId: 'store' })).rejects.toMatchObject({ code: 'invalid_request' });
      await expect(agent.execute('deliver_event' as any, {})).rejects.toMatchObject({ code: 'unsupported_capability' });
      await pool.query("UPDATE guest_sessions SET revoked_at=clock_timestamp() WHERE id='session'");
      await expect(agent.execute('prepare_order', input)).rejects.toMatchObject({ code: 'unauthenticated' });
      expect(journal).toEqual([]); expect(await intents()).toEqual([]);
    });

    it('forAgent rejects another authenticated owner before prepare/read/cancel or saved-result disclosure', async () => {
      const ownerAgent = agent;
      const other = await app.security.repository.create('guest', 3600, 3600);
      const bound = await app.inject({ method: 'GET', url: '/api/agent-probe', headers: { cookie: `${GUEST_COOKIE}=${other.token}` } });
      expect(bound.statusCode).toBe(200);
      const foreignAgent = agent;
      await expect(foreignAgent.execute('prepare_order', input)).rejects.toMatchObject({ code: 'not_found' });
      expect(journal).toEqual([]); expect(await intents()).toEqual([]);

      const result = await ownerAgent.execute('prepare_order', input) as any;
      const originalOrder = await repo.readOrder(owner, 'order');
      const originalIntents = await intents();
      // These tool arguments enter after authentication, as model outputs do;
      // the request hook has never seen these foreign order references.
      await expect(foreignAgent.execute('prepare_order', input)).rejects.toMatchObject({ code: 'not_found' });
      await expect(foreignAgent.execute('prepare_order', { ...input, operation_key: 'foreign-key' })).rejects.toMatchObject({ code: 'not_found' });
      await expect(foreignAgent.execute('get_order', { external_order_id: result.external_order_id })).rejects.toMatchObject({ code: 'not_found' });
      await expect(foreignAgent.execute('cancel_order', { external_order_id: result.external_order_id, operation_key: 'foreign-cancel', reason: 'buyer request' })).rejects.toMatchObject({ code: 'not_found' });
      expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']);
      expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
      expect(await intents()).toEqual(originalIntents);
      expect(await repo.readOrder(owner, 'order')).toEqual(originalOrder);
    });

    it.each(['expired', 'revoked'].flatMap(state => [false, true].map(completed => [state, completed] as const)))('forAgent rejects a cached %s session, including completed replay=%s', async (state, completed) => {
      if (completed) await agent.execute('prepare_order', input);
      const originalIntents = await intents();
      const originalOrder = await repo.readOrder(owner, 'order');
      if (state === 'expired') await pool.query("UPDATE guest_sessions SET issued_at=clock_timestamp()-interval '2 seconds',expires_at=clock_timestamp()-interval '1 second' WHERE id='session'");
      else await app.security.repository.revoke({ kind: 'guest', storeId: 'store', principalId: 'guest', sessionId: 'session', expiresAt: new Date('2100-01-01') });
      for (const [tool, args] of [
        ['prepare_order', input],
        ['get_order', { external_order_id: ' 00/order ' }],
        ['cancel_order', { external_order_id: ' 00/order ', operation_key: 'cancel', reason: 'buyer request' }],
      ] as const) await expect(agent.execute(tool, args)).rejects.toMatchObject({ code: 'unauthenticated' });
      expect((await app.inject({ method: 'GET', url: '/api/agent-probe', headers: headers() })).statusCode).toBe(401);
      expect(journal.map(j => j.path)).toEqual(completed ? ['/estimate', '/reserve'] : []);
      expect([...effects]).toEqual(completed ? [['/estimate', 1], ['/reserve', 1]] : []);
      expect(await intents()).toEqual(originalIntents);
      expect(await repo.readOrder(owner, 'order')).toEqual(originalOrder);
    });

    it('forAgent rejects a conflicting reserve-A reprepare while the original intent is in HTTP', async () => {
      await repo.saveVersion(owner, 'order', '0', version('A'));
      let entered!: () => void, release!: () => void;
      const reached = new Promise<void>(resolve => { entered = resolve; });
      const blocked = new Promise<void>(resolve => { release = resolve; });
      beforeReply = async path => { if (path === '/estimate') { entered(); await blocked; } };
      const pending = agent.execute('prepare_order', input);
      try {
        await Promise.race([reached, pending.then(() => { throw new Error('Prepare finished before the controlled HTTP boundary'); })]);
        const originalIntents = await intents();
        expect(originalIntents).toHaveLength(1);
        expect(originalIntents[0]).toMatchObject({ scope: 'reprepare', reservation_version_id: 'A', status: 'processing', operation_key: input.operation_key });
        await expect(agent.execute('prepare_order', { ...input, operation_key: 'conflicting-reprepare' })).rejects.toMatchObject({ code: 'state_conflict' });
        await expect(agent.execute('prepare_order', { ...input, requested_ttl_seconds: 30 })).rejects.toMatchObject({ code: 'idempotency_conflict' });
        expect(await intents()).toEqual(originalIntents);
        expect(journal.map(j => j.path)).toEqual(['/estimate']);
        expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('A');
      } finally { release(); await pending.catch(() => undefined); }
      const result = await pending as any;
      expect((await repo.readOrder(owner, 'order')).current_version_id).toBe(result.version_id);
      expect(journal.map(j => j.body)).toEqual([{ items: input.items, request_key: input.operation_key }, { estimate_id: ' 00/estimate ', request_key: input.operation_key }]);
      expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
    });

    it('forAgent replays the original immutable result after module restart and conflicts on changed arguments before HTTP', async () => {
      const result = await agent.execute('prepare_order', input) as any;
      await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B'));
      await start();
      const originalIntents = await intents();
      expect(await agent.execute('prepare_order', structuredClone(input))).toEqual(result);
      for (const changed of [{ ...input, requested_ttl_seconds: 30 }, { ...input, items: [{ product_id: ' 001 ', quantity: 3 }] }]) {
        await expect(agent.execute('prepare_order', changed)).rejects.toMatchObject({ code: 'idempotency_conflict' });
      }
      expect(await intents()).toEqual(originalIntents);
      expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
      expect((await pool.query('SELECT id FROM order_versions')).rows.map(row => row.id).sort()).toEqual(['B', result.version_id].sort());
      expect(journal.map(j => j.body)).toEqual([{ items: input.items, request_key: input.operation_key }, { estimate_id: ' 00/estimate ', request_key: input.operation_key }]);
      expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
    });

    it('forAgent never blindly retries an unknown mutation without operator replay proof', async () => {
      config.replay = {}; await start(); lostReply = true;
      await expect(agent.execute('prepare_order', input)).rejects.toMatchObject({ code: 'operation_unknown' });
      await start();
      await expect(agent.execute('prepare_order', input)).rejects.toMatchObject({ code: 'operation_unknown' });
      await expect(agent.execute('prepare_order', { ...input, operation_key: 'replacement-key' })).rejects.toMatchObject({ code: 'state_conflict' });
      await expect(agent.execute('prepare_order', { ...input, requested_ttl_seconds: 30 })).rejects.toMatchObject({ code: 'idempotency_conflict' });
      expect((await intents()).map(intent => ({ key: intent.operation_key, status: intent.status, result: intent.result }))).toEqual([{ key: input.operation_key, status: 'unknown', result: { code: 'operation_unknown' } }]);
      expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
      expect((await pool.query('SELECT order_version_id FROM reservations')).rows).toEqual([]);
      expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']);
      expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
    });

    it('MCP never accepts a guest cookie, revoked bearer, owner injection or worker effects', async () => {
      expect((await app.inject({ method: 'POST', url: '/mcp', headers: { cookie: headers().cookie }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).statusCode).toBe(401);
      const sdk = await mcp();
      for (const [name, args] of [['deliver_event', {}], ['prepare_order', { ...input, owner: 'other' }]] as const) {
        expect((await sdk.callTool({ name, arguments: args })).isError).toBe(true);
      }
      await pool.query('UPDATE mcp_credentials SET revoked_at=clock_timestamp()');
      await expect(sdk.callTool({ name: 'prepare_order', arguments: input })).rejects.toThrow();
      expect(journal).toEqual([]); expect(await intents()).toEqual([]);
    });

    it('browser cancel derives owned external ID and uses the same durable policy', async () => {
      expect((await browser()).statusCode).toBe(201);
      const payload = { operation_key: 'browser-cancel', reason: 'buyer request' };
      const response = await app.inject({ method: 'POST', url: '/api/orders/order/cancel', headers: headers(), payload });
      expect(response.statusCode).toBe(200); expect(response.json()).toMatchObject({ status: 'canceled', snapshot: { reservation: { status: 'released' } } });
      expect((await app.inject({ method: 'POST', url: '/api/orders/order/cancel', headers: headers(), payload })).json()).toEqual(response.json());
      expect(journal.filter(j => j.path === '/cancel').map(j => j.body)).toEqual([{ external_order_id: ' 00/order ', reason: 'buyer request', request_key: 'browser-cancel' }]);
      expect((await pool.query('SELECT status FROM reservations')).rows).toEqual([{ status: 'released' }]);
    });

    it('discovered module can execute trusted mounted bindings; missing/inactive bindings fail before HTTP', async () => {
      await start('absent'); expect((await browser()).json().error.code).toBe('dependency_unavailable');
      expect(journal).toEqual([]); expect(await intents()).toEqual([]);
      await start('mount'); expect((await browser()).statusCode).toBe(201); expect(journal).toHaveLength(2);
      await pool.query("UPDATE integration_versions SET status='rejected' WHERE id='integration'");
      expect((await browser()).json().error.code).toBe('dependency_unavailable'); expect(journal).toHaveLength(2);
    });
  });

});
