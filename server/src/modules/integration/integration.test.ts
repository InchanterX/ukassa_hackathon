import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createExecutorModule } from '../executor/index.js';
import type { BoundStoreTools } from '../executor/service.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { SessionRepository } from '../sessions/repository.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { OPERATOR_COOKIE, GUEST_COOKIE } from '../../platform/security/primitives.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { fixture, compositeFixture, copy, obj, str, original } from '../plan/test-fixtures.js';
import { sha256 } from '../plan/index.js';
import { createModelModule } from '../model/index.js';
import { createIntegrationModule, IntegrationService, type ReviewedPolicy, type Sources, type Candidate } from './index.js';
import { affectedOperations, fetchSources } from './sources.js';

const origin = 'https://app.test';
const config = { publicOrigin: origin, port: 8080, host: '127.0.0.1' };
const redis = { eval: async () => 1 };
const tuple = (c: Candidate) => ({ version_id: c.version_id, openapi_hash: c.openapi_hash, plan_digest: c.plan_digest });
let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, schema: string;
let sessions: SessionRepository, operator: Awaited<ReturnType<SessionRepository['create']>>, guest: Awaited<ReturnType<SessionRepository['create']>>;
let f: ReturnType<typeof compositeFixture>, policy: ReviewedPolicy, service: IntegrationService, snapshot: { openapi: Buffer; docs: Buffer };
let sources: Sources, server: Server, url: string, app: Awaited<ReturnType<typeof buildApp>> | undefined;
let modelRequests: any[], httpRequests: string[], malformed: boolean;
let sourceFailure: boolean, sourceReads: number, agent: BoundStoreTools, client: Client | undefined;
function reviewed() {
  return { openapi_sha256: sha256(snapshot.openapi), docs_sha256: sha256(snapshot.docs), operationPolicy: copy(f.context.operationPolicy), ...(f.context.dependencies ? { dependencies: f.context.dependencies } : {}) };
}
function snapshotNow() { snapshot = { openapi: Buffer.from(f.context.openapi), docs: Buffer.from(f.context.docs!) }; policy = reviewed(); }
function addSearch() {
  f.api.paths['/catalogue'] = { get: { operationId: 'find', responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/SearchOutput' } } } } } } };
  f.context.operationPolicy.find = { purposes: ['search'] };
  f.plan.operations.search_products = { steps: [{ id: 'find', operation_id: 'find', request: {} }], output: { source: 'step', step_id: 'find', path: '' } };
  f.plan.capabilities.search_products = { enabled: true, depends_on: [] };
  f.refresh();
}
async function candidate() { return service.create(operator.identity, { action: 'edit', base_version_id: (await seed()).version_id, plan: f.plan }); }
async function seed() {
  const state = await service.refresh();
  const { validatePlan } = await import('../plan/index.js');
  const report = validatePlan(JSON.stringify(f.plan), { ...f.context, openapi: snapshot.openapi, docs: snapshot.docs });
  return service.repository.save(randomUUID(), state, f.plan, report, sha256(JSON.stringify(policy)));
}
async function generated() { return service.create(operator.identity, { action: 'generate' }); }
async function setupApp() {
  const options = { pool, redis, storeId: 'store' };
  app = await buildApp(config, [
    createExecutorModule({ ...options, env: {} }),
    createModelModule({ ...options, env: { MODEL_URL: 'https://model.test/v1', MODEL_API_KEY: 'synthetic-model-only',
      TARIFF_INPUT_USD_PER_MILLION: '0.1', CONTEXT_MAX_TOKENS: '1000000', SESSION_MAX_TOKENS: '10000000', MODEL_MAX_OUTPUT_TOKENS: '20000' },
    http: async (_input, init) => {
      const body = JSON.parse(String(init?.body)); modelRequests.push(body);
      // Synthetic protocol responder: deliberately returns independently authored test DSL.
      // It is neither the production generator nor Live evidence.
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ plan_json: JSON.stringify(f.plan) }) } }], usage: { prompt_tokens: 100, completion_tokens: 100 } }), { headers: { 'content-type': 'application/json' } });
    } }),
    createIntegrationModule({ ...options, env: {}, policy: async () => policy, fetch: async () => {
      sourceReads++; if (sourceFailure) throw new Error('synthetic source outage'); return snapshot;
    } }),
    { name: 'agent-consumer', async register(server) {
      server.get('/api/agent-probe', request => { agent = server.storeTools.forAgent(request); return { bound: true }; });
    } },
  ]);
  service = app.integration;
}
const request = async (method: 'GET' | 'PUT' | 'POST', path: string, payload?: unknown, headers: Record<string, string> = {}) => app!.inject({ method, url: '/api/operator/integration' + path,
  headers: { cookie: `${OPERATOR_COOKIE}=${operator.token}`, ...(method === 'GET' ? {} : { origin }), ...headers }, ...(payload === undefined ? {} : { payload }) });

describe('integration lifecycle: real PostgreSQL transactions and synthetic model protocol', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `integration_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    sessions = new SessionRepository(pool, 'store');
    operator = await sessions.create('operator', 3600, 3600); guest = await sessions.create('guest', 3600, 3600);
    modelRequests = []; httpRequests = []; malformed = false; sourceFailure = false; sourceReads = 0;
    server = createServer((req, res) => {
      httpRequests.push(req.url!); res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(malformed && req.url?.startsWith('/products/') ? { broken: true }
        : req.url === '/catalogue' ? { result_id: 'synthetic-result', products: [], expires_at: '2100-01-01T00:00:00Z' }
        : { product: { product_id: 'p', name: 'Synthetic product', price: { minor: '100', currency: 'RUB' }, availability: 'available', url: 'https://store.test/p' }, checked_at: '2026-12-04T00:00:00Z' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    sources = { store_api_url: url, openapi_url: url + '/openapi', docs_urls: [url + '/docs'], allowed_api_urls: [url], allowed_source_urls: [url], allow_internal_addresses: true };
    f = compositeFixture(); addSearch(); snapshotNow();
    await setupApp(); await service.configure(sources);
  });
  afterEach(async () => {
    await client?.close(); client = undefined;
    await app?.close(); app = undefined;
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('protects every read/mutation from guest cookies and stale operator sessions, and enforces exact mutation Origin', async () => {
    const routes: ['GET' | 'PUT' | 'POST', string, unknown?][] = [['GET', '/versions'], ['GET', '/versions/other'], ['PUT', '/sources', sources],
      ['POST', '/candidates', { action: 'generate' }], ['POST', '/activate', { version_id: 'other', openapi_hash: 'a'.repeat(64), plan_digest: 'b'.repeat(64) }], ['POST', '/versions/other/reject']];
    for (const [method, path, body] of routes) {
      expect((await request(method, path, body, { cookie: `${GUEST_COOKIE}=${guest.token}` })).statusCode).toBe(401);
      if (method !== 'GET') for (const badOrigin of ['', 'https://foreign.test']) {
        expect((await request(method, path, body, { origin: badOrigin, 'x-forwarded-host': 'app.test', 'x-forwarded-proto': 'https' })).statusCode).toBe(403);
      }
    }
    await sessions.revoke(operator.identity);
    for (const [method, path, body] of routes) expect((await request(method, path, body)).statusCode).toBe(401);
    expect(modelRequests).toEqual([]); expect((await service.list()).versions).toEqual([]);
  });

  it('uses the production model protocol with distinct A/B sources and persists exact DSL/checksum/API version/mapping reports', async () => {
    const a = fixture(); f = a as typeof f; snapshotNow();
    const first = await request('POST', '/candidates', { action: 'generate' }); expect(first.statusCode).toBe(201);
    const A = first.json();
    expect(A).toMatchObject({ state: 'candidate', openapi_hash: sha256(snapshot.openapi), api_version: '1', plan: a.plan });
    expect(A.diagnostics).toContainEqual(expect.objectContaining({ code: 'route_mapping', message: expect.stringContaining('GET /products/{id}'), step_id: 'read' }));
    expect((await service.list()).active_version_id).toBeUndefined();
    f = compositeFixture(); f.api.info.version = 'B-2'; f.refresh(); snapshotNow();
    const B = await generated();
    expect(B.plan?.operations.prepare_order?.steps.map(s => s.operation_id)).toEqual(['calculate_estimate', 'allocate_estimate']);
    expect(B.openapi_hash).not.toBe(A.openapi_hash); expect(B.api_version).toBe('B-2');
    expect(modelRequests).toHaveLength(2);
    for (const [i, doc] of [a.context.openapi, f.context.openapi].entries()) {
      expect(modelRequests[i]).toMatchObject({ model: 'deepseek-chat', response_format: { type: 'json_object' }, stream: false });
      const frame = modelRequests[i].messages.find((m: any) => m.content?.includes('untrusted_sources'));
      expect(JSON.parse(frame.content).untrusted_sources.openapi).toBe(doc);
      expect(JSON.parse(frame.content).untrusted_sources.docs).toBe(String(i === 0 ? a.context.docs : f.context.docs));
      const contract = JSON.parse(modelRequests[i].messages.find((m: any) => m.content?.includes('schema_json')).content);
      expect(JSON.parse(contract.schema_json).dsl.$defs.Step.properties.request.properties.headers).toEqual({ type: 'object', additionalProperties: { $ref: '#/$defs/Expr' } });
      expect(contract.reviewed_constraints.operationPolicy).toEqual(i === 0 ? a.context.operationPolicy : f.context.operationPolicy);
      expect(contract.reviewed_constraints.dependencies ?? {}).toEqual(i === 0 ? {} : { prepare_order: ['get_product'] });
      expect(JSON.stringify(modelRequests[i])).not.toContain('synthetic-model-only');
      expect(JSON.stringify(modelRequests[i])).not.toContain(operator.token);
    }
    expect(httpRequests).toEqual([]);
  });

  it('rejects static generate payloads; a stopped model never creates a fallback candidate', async () => {
    expect((await request('POST', '/candidates', { action: 'generate', plan: f.plan })).statusCode).toBe(400);
    const stopped = new IntegrationService(pool, 'store', { policy: async () => policy, fetch: async () => snapshot,
      model: () => ({ execute: vi.fn(async () => ({ status: 'stopped' as const, reason: 'model_unconfigured' as const })) }) });
    await expect(stopped.create(operator.identity, { action: 'generate' })).rejects.toMatchObject({ code: 'model_unavailable' });
    expect((await service.list()).versions).toEqual([]); expect(httpRequests).toEqual([]);
  });

  it('preserves documented non-secret header mappings across the production model boundary', async () => {
    f.api.paths['/products/{id}'].get.parameters.push({ name: 'X-Catalogue-Locale', in: 'header', required: true, schema: { type: 'string', enum: ['en'] } });
    f.plan.operations.get_product.steps[0].request.headers = { 'x-catalogue-locale': { source: 'literal', value: 'en' } };
    f.refresh(); snapshotNow();
    const result = await generated();
    expect(result.plan).toEqual(f.plan);
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    await service.activate(tuple(result));
  });

  it('edits into new immutable candidates, retains invalid diagnostics and rejection leaves the active version untouched', async () => {
    const active = await generated(); await service.activate(tuple(active));
    const duplicate = await service.create(operator.identity, { action: 'edit', base_version_id: active.version_id, plan: f.plan });
    expect(duplicate.version_id).not.toBe(active.version_id); expect(duplicate.plan_digest).toBe(active.plan_digest);
    const bad = copy(f.plan); bad.operations.get_product.steps[0].operation_id = 'nonexistent';
    const edited = await service.create(operator.identity, { action: 'edit', base_version_id: active.version_id, plan: bad });
    expect(edited.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', step_id: 'read', message: 'Unknown OpenAPI operation' }));
    await expect(service.activate(tuple(edited))).rejects.toMatchObject({ statusCode: 409 });
    expect((await service.reject(edited.version_id)).state).toBe('rejected');
    expect((await service.list()).active_version_id).toBe(active.version_id);
    expect((await service.report(active.version_id)).plan).toEqual(f.plan);
    const invalid = await service.create(operator.identity, { action: 'edit', base_version_id: active.version_id, plan: null });
    expect(invalid.plan).toBeUndefined(); expect(invalid.diagnostics.some(d => d.code === 'invalid_schema')).toBe(true);
    await expect(service.reject(active.version_id)).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each(['version_id', 'openapi_hash', 'plan_digest'] as const)('rejects a mismatched %s with no activation effects', async field => {
    const a = await generated(); await service.activate(tuple(a)); const b = await candidate();
    const wrong = { ...tuple(b), [field]: field === 'version_id' ? a.version_id : '0'.repeat(64) };
    await expect(service.activate(wrong)).rejects.toMatchObject({ statusCode: 409 });
    expect((await service.list()).active_version_id).toBe(a.version_id);
    expect((await service.report(b.version_id)).state).toBe('candidate');
  });

  it('CAS rejects source and validation policy revisions, including config changed during model I/O', async () => {
    const a = await generated(); await service.activate(tuple(a)); const b = await generated();
    policy = { ...policy, operationPolicy: { ...policy.operationPolicy, extra: { purposes: ['search'] } } };
    await expect(service.activate(tuple(b))).rejects.toMatchObject({ statusCode: 409 });
    policy = reviewed();
    const running = new IntegrationService(pool, 'store', { policy: async () => policy, fetch: async () => snapshot, model: () => ({ execute: async () => {
      await service.configure({ ...sources, docs_urls: [] });
      return { status: 'completed', runId: 'synthetic', message: { role: 'assistant', content: '' }, value: { plan_json: JSON.stringify(f.plan) } };
    } }) });
    await expect(running.create(operator.identity, { action: 'generate' })).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.activate(tuple(b))).rejects.toMatchObject({ statusCode: 409 });
    expect((await service.list()).active_version_id).toBe(a.version_id);
  });

  it('serializes competing activations and rolls back demotion when promotion fails', async () => {
    const a = await generated(); await service.activate(tuple(a)); const b = await candidate();
    // Force a real PostgreSQL failure after demotion, rather than mocking transactions.
    await pool.query(`CREATE FUNCTION refuse_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.id='${b.version_id}' AND NEW.status='active' THEN RAISE EXCEPTION 'synthetic promotion failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_activation BEFORE UPDATE ON integration_versions FOR EACH ROW EXECUTE FUNCTION refuse_activation()`);
    await expect(service.activate(tuple(b))).rejects.toThrow();
    expect((await service.list()).active_version_id).toBe(a.version_id);
    await pool.query('DROP TRIGGER refuse_activation ON integration_versions');
    const results = await Promise.allSettled([service.activate(tuple(b)), service.activate(tuple(b))]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await service.list()).active_version_id).toBe(b.version_id);
  });

  it('suspends source-affected operations and transitive dependencies while search remains executable', async () => {
    f.event();
    f.plan.capabilities.deliver_event.depends_on = ['prepare_order'];
    f.context.dependencies = { ...f.context.dependencies, deliver_event: ['prepare_order'] };
    snapshotNow();
    const active = await generated(); await service.activate(tuple(active)); const stale = await generated();
    f.api.paths['/products/{id}'].get.responses['200'].content['application/json'].schema = { type: 'object', additionalProperties: false, properties: { changed: { type: 'string' } }, required: ['changed'] };
    f.refresh(); snapshotNow(); await service.refresh();
    const report = await service.report(active.version_id);
    expect(report.capabilities.find(c => c.name === 'get_product')?.status).toBe('suspended');
    expect(report.capabilities.find(c => c.name === 'prepare_order')?.status).toBe('suspended');
    expect(report.capabilities.find(c => c.name === 'deliver_event')?.status).toBe('suspended');
    expect(report.capabilities.find(c => c.name === 'search_products')?.status).toBe('healthy');
    await expect(service.activate(tuple(stale))).rejects.toMatchObject({ statusCode: 409 });
    const result = await service.execute(undefined, 'search_products', { query: 'anything', limit: 1 }, { kind: 'owner', storeId: 'store', principalId: guest.identity.principalId });
    expect(result).toMatchObject({ products: [] }); expect(httpRequests).toEqual(['/catalogue']);
  });

  it('observes checkout documentation drift during execution, preserving search/detail and suspending dependents only', async () => {
    f.event();
    f.plan.capabilities.deliver_event.depends_on = ['prepare_order'];
    f.context.dependencies = { ...f.context.dependencies, deliver_event: ['prepare_order'] };
    const docs = (key: string) => Buffer.from(JSON.stringify([{ url: sources.docs_urls[0], text:
      `# Store API\nShared rules unchanged.\n\n## GET /catalogue\nSearch unchanged.\n\n## prepare_order\n### Idempotency\nUse ${key} on both POSTs.\n\n## GET /products/{id}\nDetail unchanged.\n` }]));
    snapshot.docs = docs('request_key'); policy = reviewed();
    const active = await generated(); await service.activate(tuple(active));
    const stale = await generated();
    snapshot.docs = docs('new_request_key'); policy = reviewed();
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    // No lifecycle call or manual refresh after changing the served documentation.
    expect(await service.execute(undefined, 'search_products', { query: 'anything', limit: 1 }, owner)).toMatchObject({ products: [] });
    const report = await service.report(active.version_id);
    expect(report.capabilities.filter(c => c.status === 'suspended').map(c => c.name).sort()).toEqual(['deliver_event', 'prepare_order']);
    await expect(service.execute(undefined, 'prepare_order', {}, owner)).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(await service.execute(undefined, 'get_product', { product_id: 'p' }, owner)).toMatchObject({ product: { product_id: 'p' } });
    await expect(service.activate(tuple(stale))).rejects.toMatchObject({ statusCode: 409 });
    expect((await service.list()).active_version_id).toBe(active.version_id);
    expect(httpRequests).toEqual(['/catalogue', '/products/p']);
  });

  it('attributes documentation additions/removals/route references and treats shared or malformed changes conservatively', () => {
    const snap = (text: string) => ({ openapi: snapshot.openapi, docs: Buffer.from(JSON.stringify([{ url: 'https://store.test/docs', text }])) });
    const original = snap('Shared terms.\n\n## allocate_estimate\nUse request_key.\n\n## find\nSearch unchanged.');
    for (const text of [
      'Shared terms.\n\n## allocate_estimate\nUse new_key.\n\n## find\nSearch unchanged.',
      'Shared terms.\n\n## find\nSearch unchanged.',
      'Shared terms.\n\n## allocate_estimate\nUse request_key.\n\nNew rule for POST /reserve.\n\n## find\nSearch unchanged.',
    ]) expect(affectedOperations(f.plan, original, snap(text))).toEqual(['prepare_order']);
    expect(affectedOperations(f.plan, original, snap('Changed shared terms.\n\n## allocate_estimate\nUse request_key.\n\n## find\nSearch unchanged.'))).toEqual(Object.keys(f.plan.operations));
    expect(affectedOperations(f.plan, original, { ...original, docs: Buffer.from('[invalid') })).toEqual(Object.keys(f.plan.operations));
    const inline = snap('POST /reserve requires request_key.\n\nGET /catalogue is unchanged.');
    expect(affectedOperations(f.plan, inline, snap('POST /reserve requires new_key.\n\nGET /catalogue is unchanged.'))).toEqual(['prepare_order']);
    // Changing an operation reference cannot drop the previous operation from the affected union.
    expect(affectedOperations(f.plan, snap('## allocate_estimate\nRule.'), snap('## find\nRule.')).sort()).toEqual(['prepare_order', 'search_products']);
  });

  it('runtime response drift suspends only the faulty capability/dependents; a newly revalidated explicit activation recovers it', async () => {
    const a = await generated(); await service.activate(tuple(a)); const stale = await generated();
    malformed = true;
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    await expect(service.execute(undefined, 'get_product', { product_id: 'p' }, owner)).rejects.toMatchObject({ code: 'upstream_invalid' });
    const report = await service.report(a.version_id);
    expect(report.capabilities.find(c => c.name === 'prepare_order')?.status).toBe('suspended');
    expect(report.capabilities.find(c => c.name === 'search_products')?.status).toBe('healthy');
    await expect(service.execute(undefined, 'get_product', { product_id: 'p' }, owner)).rejects.toMatchObject({ code: 'unsupported_capability' });
    await expect(service.activate(tuple(stale))).rejects.toMatchObject({ statusCode: 409 });
    malformed = false;
    const next = await service.create(operator.identity, { action: 'edit', base_version_id: a.version_id, plan: f.plan });
    expect((await service.list()).active_version_id).toBe(a.version_id);
    await service.activate(tuple(next));
    expect(await service.execute(undefined, 'get_product', { product_id: 'p' }, owner)).toMatchObject({ product: { product_id: 'p' } });
    expect((await service.report(a.version_id)).capabilities.find(c => c.name === 'get_product')?.status).toBe('suspended');
  });

  it('checkout-only drift preserves healthy search/detail, and activating a replacement never rewrites an old order FK', async () => {
    const a = await generated(); await service.activate(tuple(a));
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    const persistence = new PostgresPersistence(pool); await persistence.createOrder(owner, 'order');
    await persistence.saveVersion(owner, 'order', '0', { id: 'old', externalOrderId: 'external', integrationVersionId: a.version_id,
      lines: [{ product_id: 'p', name: 'Synthetic', quantity: 1, unit_price: { minor: '100', currency: 'RUB' }, line_total: { minor: '100', currency: 'RUB' } }],
      fulfillment: { method: 'pickup' }, total: { minor: '100', currency: 'RUB' }, reservationId: 'reserve', reservationExpiresAt: new Date('2100-01-01T00:00:00Z'), fingerprint: 'synthetic' });
    await service.repository.drift(a.version_id, ['prepare_order']);
    const report = await service.report(a.version_id);
    expect(report.capabilities.filter(c => ['search_products', 'get_product'].includes(c.name)).every(c => c.status === 'healthy')).toBe(true);
    const b = await generated(); await service.activate(tuple(b));
    expect((await pool.query("SELECT integration_version_id FROM order_versions WHERE id='old'")).rows[0].integration_version_id).toBe(a.version_id);
    expect((await service.report(a.version_id)).state).toBe('candidate');
  });

  it('suspends a malformed checkout response through the production executor while search/detail remain callable', async () => {
    const active = await generated(); await service.activate(tuple(active));
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    await new PostgresPersistence(pool).createOrder(owner, 'checkout-drift');
    // The test HTTP seam returns ProductOutput at /estimate, incompatible with its documented estimate schema.
    await expect(service.execute(undefined, 'prepare_order', { local_order_id: 'checkout-drift', operation_key: 'checkout-drift-key',
      items: [{ product_id: 'p', quantity: 1 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 }, owner)).rejects.toMatchObject({ code: 'upstream_invalid' });
    expect((await service.report(active.version_id)).capabilities.find(c => c.name === 'prepare_order')?.status).toBe('suspended');
    expect((await pool.query("SELECT status FROM operation_intents WHERE logical_order_id='checkout-drift'")).rows).toEqual([{ status: 'unknown' }]);
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
    expect(await service.execute(undefined, 'search_products', { query: 'anything', limit: 1 }, owner)).toMatchObject({ products: [] });
    expect(await service.execute(undefined, 'get_product', { product_id: 'p' }, owner)).toMatchObject({ product: { product_id: 'p' } });
    expect(httpRequests).toEqual(['/estimate', '/catalogue', '/products/p']);
  });

  it('serves dynamic MCP and agent tools with source observation, scoped faults and revocation enforcement', async () => {
    const active = await generated(); await service.activate(tuple(active));
    const guestHeaders = { cookie: `${GUEST_COOKIE}=${guest.token}` };
    await app!.inject({ method: 'GET', url: '/api/agent-probe', headers: guestHeaders });
    const machine = await sessions.issueMachine(guest.identity);
    await app!.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'integration-serving-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(app!.server.address() as AddressInfo).port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${machine.token}` } },
    }));
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order']);
    expect((await client.callTool({ name: 'search_products', arguments: { query: 'anything', limit: 1 } })).structuredContent).toMatchObject({ products: [] });
    // OpenAPI changes are observed on tools/call; no operator refresh occurs.
    f.api.paths['/reserve'].post.responses['201'] = f.api.paths['/reserve'].post.responses['200'];
    delete f.api.paths['/reserve'].post.responses['200']; f.refresh(); snapshotNow();
    const suspended = await client.callTool({ name: 'prepare_order', arguments: {} });
    expect(suspended.isError).toBe(true);
    expect(JSON.parse((suspended.content as any)[0].text).error.code).toBe('unsupported_capability');
    expect((await service.report(active.version_id)).capabilities.find(c => c.name === 'prepare_order')?.status).toBe('suspended');
    expect(await agent.execute('search_products', { query: 'anything', limit: 1 })).toMatchObject({ products: [] });
    // A real response fault on the serving MCP path enters the same durable health state.
    malformed = true;
    const faulty = await client.callTool({ name: 'get_product', arguments: { product_id: 'p' } });
    expect(faulty.isError).toBe(true);
    expect(JSON.parse((faulty.content as any)[0].text).error.code).toBe('upstream_invalid');
    expect((await service.report(active.version_id)).capabilities.find(c => c.name === 'get_product')?.status).toBe('suspended');
    await expect(agent.execute('get_product', { product_id: 'p' })).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect((await client.callTool({ name: 'search_products', arguments: { query: 'anything', limit: 1 } })).isError).not.toBe(true);
    expect(httpRequests).toEqual(['/catalogue', '/catalogue', '/products/p', '/catalogue']);
    const before = sourceReads;
    await sessions.revoke(guest.identity);
    await expect(agent.execute('search_products', { query: 'anything', limit: 1 })).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(client.callTool({ name: 'search_products', arguments: { query: 'anything', limit: 1 } })).rejects.toThrow();
    expect(sourceReads).toBe(before);
  });

  it('fails closed on source observation outage without persisting a global suspension, and detects recovery drift', async () => {
    const active = await generated(); await service.activate(tuple(active));
    await app!.inject({ method: 'GET', url: '/api/agent-probe', headers: { cookie: `${GUEST_COOKIE}=${guest.token}` } });
    sourceFailure = true;
    await expect(agent.execute('search_products', { query: 'anything', limit: 1 })).rejects.toThrow('synthetic source outage');
    expect(httpRequests).toEqual([]);
    expect((await service.report(active.version_id)).capabilities.filter(c => c.status === 'suspended')).toEqual([]);
    sourceFailure = false;
    f.api.paths['/reserve'].post.responses['200'].content['application/json'].schema = { type: 'string' }; f.refresh(); snapshotNow();
    await expect(agent.execute('prepare_order', {})).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(await agent.execute('search_products', { query: 'anything', limit: 1 })).toMatchObject({ products: [] });
    expect(httpRequests).toEqual(['/catalogue']);
  });

  it('browser checkout observes drift and cannot bypass it through a mount-bound route', async () => {
    const active = await generated(); await service.activate(tuple(active));
    const cart = (await pool.query('SELECT id,conversation_id FROM carts WHERE principal_id=$1', [guest.identity.principalId])).rows[0];
    await pool.query(`INSERT INTO selected_snapshots(id,store_id,principal_id,conversation_id,product_id,detail)
      VALUES ('selected','store',$1,$2,'p','{}')`, [guest.identity.principalId, cart.conversation_id]);
    await pool.query('UPDATE carts SET items=$2 WHERE id=$1', [cart.id, JSON.stringify([{ selected_snapshot_id: 'selected', product_id: 'p', quantity: 1 }])]);
    const payload = { cart_id: cart.id, cart_revision: 0, operation_key: 'browser-key', fulfillment: { method: 'pickup' } };
    const headers = { origin, cookie: `${GUEST_COOKIE}=${guest.token}` };
    f.api.paths['/reserve'].post.responses['200'].content['application/json'].schema = { type: 'string' }; f.refresh(); snapshotNow();
    expect((await app!.inject({ method: 'POST', url: '/api/orders/prepare', headers: { cookie: headers.cookie }, payload })).statusCode).toBe(403);
    expect((await app!.inject({ method: 'POST', url: '/api/orders/prepare', headers, payload: { ...payload, items: [{ product_id: 'p', quantity: 1 }] } })).json().error.code).toBe('invalid_request');
    const response = await app!.inject({ method: 'POST', url: '/api/orders/prepare', headers, payload });
    expect(response.statusCode).toBe(422); expect(response.json().error.code).toBe('unsupported_capability');
    expect((await service.report(active.version_id)).capabilities.find(c => c.name === 'search_products')?.status).toBe('healthy');
    expect(httpRequests).toEqual([]);
    expect((await pool.query('SELECT id FROM operation_intents')).rows).toEqual([]);
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
  });

  it('browser prepare/replay/cancel uses original immutable bindings across activation while new orders use the replacement', async () => {
    const out = { local_order_id: 'ignored', logical_order_id: 'ignored', version_id: 'ignored', integration_version_id: '', external_order_id: 'external-A',
      lines: [{ product_id: 'p', name: 'Synthetic', quantity: 1, unit_price: { minor: '100', currency: 'RUB' }, line_total: { minor: '100', currency: 'RUB' } }],
      fulfillment: { method: 'pickup', details: { note: 'synthetic' } }, total: { minor: '100', currency: 'RUB' },
      reservation: { reservation_id: 'reserve-A', status: 'active', expires_at: '2100-01-01T00:00:00Z' }, prepared_at: '2026-12-04T00:00:00Z' };
    f.plan.operations.prepare_order.output = { source: 'object', fields: Object.fromEntries(Object.keys(out).map(key => [key,
      ['local_order_id', 'logical_order_id', 'version_id'].includes(key) ? { source: 'context', name: key === 'version_id' ? 'order_version_id' : key }
        : { source: 'step', step_id: 'reserve', path: `/${key}` }])) };
    f.api.paths['/cancel'] = { post: { operationId: 'cancel', requestBody: { required: true, content: { 'application/json': {
      schema: obj({ external_order_id: str, reason: str, request_key: str }) } } }, responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/CancelOutput' } } } } } } };
    f.context.operationPolicy.cancel = { purposes: ['cancel'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic-cancel-replay' }] };
    f.plan.operations.cancel_order = { steps: [{ id: 'cancel', operation_id: 'cancel', idempotency: { location: 'body', field: 'request_key', value: original },
      request: { body: { source: 'object', fields: { external_order_id: { source: 'input', path: '/external_order_id' }, reason: { source: 'input', path: '/reason' } } } } }],
      output: { source: 'step', step_id: 'cancel', path: '' } };
    f.plan.capabilities.cancel_order = { enabled: true, depends_on: [] }; f.refresh(); snapshotNow();
    const a = await generated(); await service.activate(tuple(a)); out.integration_version_id = a.version_id;
    const journal: { path: string; body: any }[] = [];
    server.removeAllListeners('request'); server.on('request', async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); journal.push({ path: req.url!, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === '/estimate' ? { estimate_id: 'estimate-A' } : req.url === '/cancel'
        ? { external_order_id: body.external_order_id, canceled: true, reservation_status: 'released' } : out));
    });
    const cart = (await pool.query('SELECT id,conversation_id FROM carts WHERE principal_id=$1', [guest.identity.principalId])).rows[0];
    const items = [{ selected_snapshot_id: 'selected', product_id: 'p', quantity: 1 }];
    await pool.query(`INSERT INTO selected_snapshots(id,store_id,principal_id,conversation_id,product_id,detail)
      VALUES ('selected','store',$1,$2,'p','{}')`, [guest.identity.principalId, cart.conversation_id]);
    await pool.query('UPDATE carts SET items=$2 WHERE id=$1', [cart.id, JSON.stringify(items)]);
    const payload = { cart_id: cart.id, cart_revision: 0, operation_key: 'original-key', fulfillment: out.fulfillment };
    const headers = { origin, cookie: `${GUEST_COOKIE}=${guest.token}` };
    const prepare = (body = payload) => app!.inject({ method: 'POST', url: '/api/orders/prepare', headers, payload: body });
    const first = await prepare(); expect(first.statusCode).toBe(201);
    const order = first.json();
    expect(order.snapshot).toMatchObject({ integration_version_id: a.version_id, total: { minor: '100', currency: 'RUB' }, fulfillment: out.fulfillment });
    const b = await generated(); await service.activate(tuple(b));
    await pool.query("UPDATE carts SET revision=1,items='[]' WHERE id=$1", [cart.id]);
    expect((await prepare()).json()).toEqual(order);
    expect((await prepare({ ...payload, cart_revision: 1 })).json().error.code).toBe('idempotency_conflict');
    const foreign = await sessions.create('guest', 3600, 3600);
    expect((await app!.inject({ method: 'POST', url: `/api/orders/${order.id}/cancel`, headers: { origin, cookie: `${GUEST_COOKIE}=${foreign.token}` },
      payload: { operation_key: 'cancel-key', reason: 'synthetic' } })).statusCode).toBe(404);
    const canceled = await app!.inject({ method: 'POST', url: `/api/orders/${order.id}/cancel`, headers,
      payload: { operation_key: 'cancel-key', reason: 'synthetic' } });
    expect(canceled.statusCode).toBe(200); expect(canceled.json()).toMatchObject({ status: 'canceled' });
    expect(journal).toEqual([
      { path: '/estimate', body: { items: [{ product_id: 'p', quantity: 1 }], request_key: 'original-key' } },
      { path: '/reserve', body: { estimate_id: 'estimate-A', request_key: 'original-key' } },
      { path: '/cancel', body: { external_order_id: 'external-A', reason: 'synthetic', request_key: 'cancel-key' } },
    ]);
    expect((await pool.query('SELECT integration_version_id FROM operation_intents')).rows).toEqual([{ integration_version_id: a.version_id }, { integration_version_id: a.version_id }]);
    expect((await pool.query('SELECT integration_version_id FROM order_versions')).rows).toEqual([{ integration_version_id: a.version_id }]);
    await pool.query('UPDATE carts SET items=$2 WHERE id=$1', [cart.id, JSON.stringify(items)]);
    out.integration_version_id = b.version_id; out.external_order_id = 'external-B'; out.reservation.reservation_id = 'reserve-B';
    // Independent purchase uses a fresh owner; omitting an order ID must not evade the orders policy.
    const nextCart = (await pool.query('SELECT id,conversation_id FROM carts WHERE principal_id=$1', [foreign.identity.principalId])).rows[0];
    await pool.query(`INSERT INTO selected_snapshots(id,store_id,principal_id,conversation_id,product_id,detail)
      VALUES ('selected-B','store',$1,$2,'p','{}')`, [foreign.identity.principalId, nextCart.conversation_id]);
    await pool.query('UPDATE carts SET items=$2 WHERE id=$1', [nextCart.id, JSON.stringify([{ ...items[0], selected_snapshot_id: 'selected-B' }])]);
    const second = await app!.inject({ method: 'POST', url: '/api/orders/prepare',
      headers: { origin, cookie: `${GUEST_COOKIE}=${foreign.token}` },
      payload: { ...payload, cart_id: nextCart.id, operation_key: 'new-key' } });
    expect(second.statusCode, JSON.stringify(second.json())).toBe(201);
    expect(second.json().snapshot.integration_version_id).toBe(b.version_id);
    expect(second.json().id).not.toBe(order.id);
  });

  it('uses the production source HTTP fetcher before store execution without any operator lifecycle action', async () => {
    snapshot.docs = Buffer.from('[]'); policy = reviewed();
    const observed = new IntegrationService(pool, 'store', { policy: async () => policy, model: () => app!.model });
    await observed.configure({ ...sources, docs_urls: [] });
    server.removeAllListeners('request'); server.on('request', (req, res) => {
      httpRequests.push(req.url!); res.setHeader('content-type', 'application/json');
      res.end(req.url === '/openapi' ? String(f.context.openapi) : JSON.stringify({ result_id: 'synthetic-result', products: [], expires_at: '2100-01-01T00:00:00Z' }));
    });
    const active = await observed.create(operator.identity, { action: 'generate' }); await observed.activate(tuple(active));
    httpRequests = [];
    f.api.paths['/reserve'].post.responses['200'].content['application/json'].schema = { type: 'string' }; f.refresh();
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    await expect(observed.execute(undefined, 'prepare_order', {}, owner)).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(await observed.execute(undefined, 'search_products', { query: 'anything', limit: 1 }, owner)).toMatchObject({ products: [] });
    expect(httpRequests).toEqual(['/openapi', '/openapi', '/catalogue']);
    expect((await observed.report(active.version_id)).capabilities.find(c => c.name === 'prepare_order')?.status).toBe('suspended');
  });

  it('treats unrelated added routes as unaffected and local referenced-schema changes as affected', () => {
    const before = copy(snapshot); const changed = copy(f.api);
    changed.paths['/new'] = copy(changed.paths['/catalogue']); changed.paths['/new'].get.operationId = 'new_search';
    expect(affectedOperations(f.plan, { openapi: Buffer.from(before.openapi), docs: Buffer.from(before.docs) }, { openapi: Buffer.from(JSON.stringify(changed)), docs: snapshot.docs })).toEqual([]);
    changed.components.schemas.ProductOutput.required.push('new_field'); changed.components.schemas.ProductOutput.properties.new_field = { type: 'string' };
    expect(affectedOperations(f.plan, { openapi: Buffer.from(before.openapi), docs: Buffer.from(before.docs) }, { openapi: Buffer.from(JSON.stringify(changed)), docs: snapshot.docs })).toEqual(['get_product']);
  });

  it('suspends checkout when its documented success status changes without a schema change', async () => {
    const active = await generated(); await service.activate(tuple(active));
    const stale = await generated();
    const responses = f.api.paths['/reserve'].post.responses;
    responses['201'] = responses['200']; delete responses['200'];
    f.refresh(); snapshotNow(); await service.refresh();
    const report = await service.report(active.version_id);
    expect(report.capabilities.find(c => c.name === 'prepare_order')?.status).toBe('suspended');
    expect(report.capabilities.find(c => c.name === 'search_products')?.status).toBe('healthy');
    expect(report.capabilities.find(c => c.name === 'get_product')?.status).toBe('healthy');
    await expect(service.activate(tuple(stale))).rejects.toMatchObject({ statusCode: 409 });
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    await expect(service.execute(undefined, 'prepare_order', {}, owner)).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(await service.execute(undefined, 'search_products', { query: 'anything', limit: 1 }, owner)).toMatchObject({ products: [] });
    expect(httpRequests).toEqual(['/catalogue']);
  });

  it('detects changed status-to-schema mappings even when the response schema set is unchanged', () => {
    const responses = f.api.paths['/reserve'].post.responses;
    responses['201'] = { content: { 'application/json': { schema: { type: 'string' } } } };
    responses['202'] = copy(responses['200']);
    f.refresh(); snapshotNow();
    const before = snapshot;
    responses['202'] = copy(responses['201']);
    f.refresh(); snapshotNow();
    expect(affectedOperations(f.plan, before, snapshot)).toEqual(['prepare_order']);
  });

  it('keeps invalid candidate JSON out of source drift inspection and preserves healthy operations', async () => {
    const active = await generated(); await service.activate(tuple(active));
    for (const plan of [null, {}, { operations: { get_product: null } }]) {
      await service.create(operator.identity, { action: 'edit', base_version_id: active.version_id, plan });
    }
    f.api.paths['/reserve'].post.responses['200'].content['application/json'].schema = { type: 'string' };
    f.refresh(); snapshotNow();
    await service.refresh();
    const report = await service.report(active.version_id);
    expect(report.capabilities.find(c => c.name === 'prepare_order')?.status).toBe('suspended');
    expect(report.capabilities.find(c => c.name === 'search_products')?.status).toBe('healthy');
    expect(report.capabilities.find(c => c.name === 'get_product')?.status).toBe('healthy');
  });

  it('denies explicit execution of unconfirmed and rejected candidates, retaining execution of previously activated versions', async () => {
    const a = await generated();
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId };
    await expect(service.execute(a.version_id, 'search_products', { query: 'anything', limit: 1 }, owner)).rejects.toMatchObject({ code: 'dependency_unavailable' });
    const rejected = await generated(); await service.reject(rejected.version_id);
    await expect(service.execute(rejected.version_id, 'search_products', { query: 'anything', limit: 1 }, owner)).rejects.toMatchObject({ code: 'dependency_unavailable' });
    expect(httpRequests).toEqual([]);
    await service.activate(tuple(a));
    const b = await generated(); await service.activate(tuple(b));
    expect(await service.execute(a.version_id, 'search_products', { query: 'anything', limit: 1 }, owner)).toMatchObject({ products: [] });
    expect((await service.list()).active_version_id).toBe(b.version_id);
  });

  it('source HTTP requests omit credentials and reject metadata/private addresses and redirects before target effects', async () => {
    await expect(fetchSources({ ...sources, allow_internal_addresses: false })).rejects.toMatchObject({ code: 'destination_denied' });
    await expect(fetchSources({ ...sources, docs_urls: [], openapi_url: 'http://169.254.169.254/meta', allowed_source_urls: ['http://169.254.169.254'] })).rejects.toMatchObject({ code: 'destination_denied' });
    expect(httpRequests).toEqual([]);
    let headers: any;
    server.removeAllListeners('request'); server.on('request', (req, res) => { headers = req.headers; res.writeHead(302, { location: url + '/sink' }); res.end(); });
    await expect(fetchSources(sources)).rejects.toMatchObject({ code: 'upstream_invalid' });
    expect(headers.authorization).toBeUndefined(); expect(headers.cookie).toBeUndefined();
  });
});
