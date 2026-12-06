import { randomBytes, randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chown, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { createClient } from 'redis';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { DistributedLimiter } from '../../platform/security/limiter.js';
import { scopedKey, type Identity } from '../../platform/security/primitives.js';
import { SessionRepository } from '../sessions/repository.js';
import { buildApp } from '../../app.js';
import { createModelModule } from './index.js';
import { PostgresBudget } from './budget.js';
import { loadModelConfig, type ModelConfig } from './config.js';
import { OpenAICompatibleClient } from './client.js';
import { ModelService, type ExecutableTool } from './service.js';

const exec = promisify(execFile);
let directory: string;
let stopPostgres: (() => Promise<void>) | undefined;
let redisProcess: ChildProcess | undefined;
let cache: ReturnType<typeof createClient>;
let cache2: ReturnType<typeof createClient>;
let databaseUrl: string;
let schema: string;
let admin: pg.Pool;
let pool: pg.Pool;
let pool2: pg.Pool;
let owner: Identity;
let config: ModelConfig;
let env: NodeJS.ProcessEnv;
let budget: PostgresBudget;
let budget2: PostgresBudget;
let storeId: string;
let keys: Set<string>;
const request = { messages: [{ role: 'user' as const, content: 'Synthetic JSON request' }], structured: true, validate: (v: any) => v?.ok === true };
const response = () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":true}' } }], usage: { prompt_tokens: 40, completion_tokens: 8 } }), { headers: { 'content-type': 'application/json' } });
async function port(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const result = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return result;
}
async function installed(binary: string): Promise<boolean> {
  try { await exec(binary, ['--version'], { timeout: 5000 }); return true; } catch { return false; }
}
async function install(binary: string, pkg: string): Promise<void> {
  if (await installed(binary)) return;
  const os = await readFile('/etc/os-release', 'utf8');
  if (process.getuid?.() !== 0 || !/^ID=alpine$/m.test(os)) throw new Error('Model tests require PostgreSQL 17 and Redis or a configured test DB');
  await exec('apk', ['add', '--no-cache', pkg], { timeout: 90000 });
}
async function reachable(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 });
  try { await client.connect(); return true; } catch { return false; } finally { await client.end(); }
}
async function bootstrap(): Promise<void> {
  directory = await mkdtemp(join(tmpdir(), 'ukassa-model-'));
  const configured = process.env.PERSISTENCE_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  databaseUrl = configured ?? 'postgres://ukassa@postgres:5432/ukassa';
  if (!await reachable(databaseUrl)) {
    if (configured !== undefined) throw new Error('Configured model test PostgreSQL unavailable');
    await install('pg_ctl', 'postgresql17');
    expect((await exec('pg_ctl', ['--version'], { timeout: 5000 })).stdout).toMatch(/\b17\./);
    let user: { uid?: number; gid?: number } = {};
    if (process.getuid?.() === 0) {
      user = { uid: Number((await exec('id', ['-u', 'postgres'], { timeout: 5000 })).stdout.trim()), gid: Number((await exec('id', ['-g', 'postgres'], { timeout: 5000 })).stdout.trim()) };
      await chown(directory, user.uid!, user.gid!);
    }
    const run = (binary: string, args: string[]) => exec(binary, args, { ...user, timeout: 20000 });
    const data = join(directory, 'pg');
    await run('initdb', ['-D', data, '--auth=trust', '--username=ukassa', '--no-locale', '--encoding=UTF8']);
    const pgPort = await port();
    stopPostgres = async () => { await run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', '-t', '10', 'stop']); };
    await run('pg_ctl', ['-D', data, '-l', join(directory, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${pgPort} -k ${directory}`, '-w', '-t', '15', 'start']);
    databaseUrl = `postgres://ukassa@127.0.0.1:${pgPort}/postgres`;
  }
  await install('redis-server', 'redis');
  const redisPort = await port();
  redisProcess = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(redisPort), '--save', '', '--appendonly', 'no', '--dir', directory], { stdio: 'ignore' });
  redisProcess.on('error', () => undefined);
  const options = { url: `redis://127.0.0.1:${redisPort}`, disableOfflineQueue: true, socket: { connectTimeout: 500, reconnectStrategy: false as const } };
  cache = createClient(options); cache2 = createClient(options);
  cache.on('error', () => undefined); cache2.on('error', () => undefined);
  const deadline = Date.now() + 10000;
  for (;;) {
    try { await cache.connect(); break; } catch { if (Date.now() >= deadline) throw new Error('Model Redis readiness deadline exceeded'); await delay(10); }
  }
  await cache2.connect();
  admin = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 });
  expect(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(170000);
}
function redis(client = cache) {
  return { async eval(script: string, args: { keys: string[]; arguments: string[] }) {
    args.keys.forEach(key => keys.add(key)); return client.eval(script, args);
  } };
}
function limits(overrides: NodeJS.ProcessEnv): ModelConfig { return loadModelConfig({ ...env, ...overrides }); }
async function account() { return (await pool.query('SELECT tokens,cost_pico_usd FROM model_budget_accounts WHERE session_id=$1', [owner.sessionId])).rows[0]; }
function replicas(configuration = config) { return [new PostgresBudget(pool, configuration), new PostgresBudget(pool2, configuration)]; }

describe('real PostgreSQL and Redis model execution contracts', () => {
  beforeAll(bootstrap, 120000);
  afterAll(async () => {
    try {
      if (cache?.isOpen) cache.destroy(); if (cache2?.isOpen) cache2.destroy();
      if (redisProcess && redisProcess.exitCode === null) {
        const exit = new Promise<void>(resolve => redisProcess!.once('exit', () => resolve()));
        redisProcess.kill('SIGTERM'); await exit;
      }
      await admin?.end(); await stopPostgres?.();
    } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  });
  beforeEach(async () => {
    keys = new Set(); storeId = `store-${randomUUID()}`;
    schema = `model_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await runMigrations({ connectionString: databaseUrl, schema });
    const options = { connectionString: databaseUrl, options: `-c search_path=${schema} -c statement_timeout=5000`, max: 8 };
    pool = new pg.Pool(options); pool2 = new pg.Pool(options);
    env = { MODEL_URL: 'https://synthetic.example.test/v1', MODEL_API_KEY: randomBytes(32).toString('hex'), TARIFF_INPUT_USD_PER_MILLION: '1', TARIFF_OUTPUT_USD_PER_MILLION: '2' };
    config = loadModelConfig(env);
    [budget, budget2] = replicas();
    await Promise.all([budget.install(), budget2.install()]);
    owner = (await new SessionRepository(pool, storeId).create('guest', 86400, 30 * 86400)).identity;
  });
  afterEach(async () => {
    if (keys?.size && cache?.isReady) await cache.del([...keys]);
    await pool?.end(); await pool2?.end();
    if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  it('reserves atomically across competing replicas and retains unknown spend across pool restart', async () => {
    const cfg = limits({ SESSION_MAX_TOKENS: '1000' });
    const [a, b] = replicas(cfg);
    const runs = await Promise.all([a.start(owner), b.start(owner)]);
    const result = await Promise.allSettled([a.reserve(owner, runs[0], 300, 300), b.reserve(owner, runs[1], 300, 300)]);
    expect(result.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(result.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: 'session_tokens' } }]);
    expect(await account()).toEqual({ tokens: '600', cost_pico_usd: '900000000' });
    await pool2.end();
    pool2 = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    const restarted = new PostgresBudget(pool2, cfg);
    await expect(restarted.reserve(owner, runs[0], 400, 1)).rejects.toMatchObject({ code: 'session_tokens' });
    expect((await pool.query('SELECT status FROM model_budget_reservations')).rows).toEqual([{ status: 'reserved' }]);
    // Deadline expiry cannot refund an uncertain provider request.
    await pool.query("UPDATE model_runs SET deadline=clock_timestamp()-interval '1 second'");
    await expect(restarted.checkpoint(owner, runs[0])).rejects.toMatchObject({ code: 'time_limit' });
    expect(await account()).toEqual({ tokens: '600', cost_pico_usd: '900000000' });
  });
  it('enforces cost independently of tokens and settles once with the captured tariff', async () => {
    const cfg = limits({ SESSION_MAX_USD: '0.0005' });
    const [a, b] = replicas(cfg);
    const [runA, runB] = await Promise.all([a.start(owner), b.start(owner)]);
    const reservation = await a.reserve(owner, runA, 100, 100);
    await expect(b.reserve(owner, runB, 100, 100)).rejects.toMatchObject({ code: 'session_cost' });
    const changedTariff = new PostgresBudget(pool2, limits({ TARIFF_INPUT_USD_PER_MILLION: '9', TARIFF_OUTPUT_USD_PER_MILLION: '9' }));
    await changedTariff.settle(owner, runA, reservation, { input: 10, output: 10 });
    await changedTariff.settle(owner, runA, reservation, { input: 0, output: 0 });
    expect(await account()).toEqual({ tokens: '20', cost_pico_usd: '30000000' });
    await b.reserve(owner, runB, 100, 100);
    expect(await account()).toEqual({ tokens: '220', cost_pico_usd: '330000000' });
  });
  it('allows exact budget boundaries and rejects one additional token or picodollar', async () => {
    const cfg = limits({ SESSION_MAX_TOKENS: '100', SESSION_MAX_USD: '0.0001' });
    const [a] = replicas(cfg);
    const run = await a.start(owner);
    await a.reserve(owner, run, 100, 0);
    expect(await account()).toEqual({ tokens: '100', cost_pico_usd: '100000000' });
    await expect(a.reserve(owner, run, 1, 0)).rejects.toMatchObject({ code: 'session_tokens' });
    await expect(a.checkpoint(owner, run, true)).rejects.toMatchObject({ code: 'session_tokens' });
    const [costLimited] = replicas(limits({ SESSION_MAX_USD: '0.000100000001', TARIFF_INPUT_USD_PER_MILLION: '0.000001', TARIFF_OUTPUT_USD_PER_MILLION: '0' }));
    await costLimited.reserve(owner, run, 1, 0);
    expect(await account()).toEqual({ tokens: '101', cost_pico_usd: '100000001' });
    await expect(costLimited.reserve(owner, run, 1, 0)).rejects.toMatchObject({ code: 'session_cost' });
  });
  it('counts twelve steps exactly across connections, and persists cancel/deadline reasons', async () => {
    const run = await budget.start(owner);
    const results = await Promise.allSettled(Array.from({ length: 13 }, (_, i) => (i % 2 ? budget : budget2).checkpoint(owner, run, true)));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(12);
    expect(results.filter(result => result.status === 'rejected')).toMatchObject([{ reason: { code: 'step_limit' } }]);
    expect((await pool.query('SELECT steps FROM model_runs WHERE id=$1', [run.id])).rows[0].steps).toBe(12);
    await budget2.stop(owner, run, 'canceled');
    await expect(budget.checkpoint(owner, run)).rejects.toMatchObject({ code: 'canceled' });
    await budget.stop(owner, run, 'time_limit');
    expect((await pool.query('SELECT status,reason FROM model_runs WHERE id=$1', [run.id])).rows[0]).toEqual({ status: 'stopped', reason: 'canceled' });
    const later = await budget.start(owner);
    await pool.query("UPDATE model_runs SET deadline=clock_timestamp()-interval '1 second' WHERE id=$1", [later.id]);
    await expect(budget2.reserve(owner, later, 1, 1)).rejects.toMatchObject({ code: 'time_limit' });
  });
  it('denies foreign identities, revoked sessions and expired machine credentials on every checkpoint', async () => {
    const run = await budget.start(owner);
    const foreign = (await new SessionRepository(pool, storeId).create('guest', 86400, 86400)).identity;
    await expect(budget2.stop(foreign, run, 'canceled')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(budget2.reserve({ ...owner, storeId: 'other-store' }, run, 1, 1)).rejects.toMatchObject({ code: 'unauthenticated' });
    const sessions = new SessionRepository(pool, storeId);
    const credential = await sessions.issueMachine(owner);
    const machine = await sessions.authenticate('machine', credential.token);
    const machineRun = await budget.start(machine);
    await budget.reserve(machine, machineRun, 10, 0);
    expect(await account()).toMatchObject({ tokens: '10' });
    await pool.query("UPDATE mcp_credentials SET issued_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [machine.credentialId]);
    await expect(budget2.checkpoint(machine, machineRun)).rejects.toMatchObject({ code: 'unauthenticated' });
    await pool.query("UPDATE mcp_credentials SET expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [machine.credentialId]);
    await sessions.revokeMachine(owner, machine.credentialId!);
    await expect(budget2.checkpoint(machine, machineRun)).rejects.toMatchObject({ code: 'unauthenticated' });
    await sessions.revoke(owner);
    await expect(budget2.checkpoint(owner, run)).rejects.toMatchObject({ code: 'unauthenticated' });
  });
  it('uses a distinct authenticated operator session account for generation', async () => {
    const operator = (await new SessionRepository(pool, storeId).create('operator', 86400, 86400)).identity;
    const run = await budget.start(operator);
    await budget.reserve(operator, run, 30, 20);
    await expect(budget.checkpoint({ ...operator, kind: 'guest' }, run)).rejects.toMatchObject({ code: 'unauthenticated' });
    expect((await pool.query('SELECT guest_session_id,operator_session_id,tokens FROM model_budget_accounts')).rows).toEqual([{ guest_session_id: null, operator_session_id: operator.sessionId, tokens: '50' }]);
  });
  it('holds conservative spend for missing usage and records actual provider overruns without granting tools', async () => {
    const run = await budget.start(owner);
    const reservation = await budget.reserve(owner, run, 100, 100);
    await budget.settle(owner, run, reservation, null);
    expect(await account()).toEqual({ tokens: '200', cost_pico_usd: '300000000' });
    const limited = limits({ SESSION_MAX_TOKENS: '210' });
    const [a] = replicas(limited);
    const next = await a.reserve(owner, run, 5, 5);
    await a.settle(owner, run, next, { input: 20, output: 20 });
    expect(await account()).toEqual({ tokens: '240', cost_pico_usd: '360000000' });
    await expect(a.checkpoint(owner, run, true)).rejects.toMatchObject({ code: 'session_tokens' });
  });
  it('commits the HTTP reservation before network work and returns validated structured output', async () => {
    const http = vi.fn<typeof fetch>(async () => {
      const persisted = (await pool2.query('SELECT status,input_tokens,output_tokens FROM model_budget_reservations')).rows;
      expect(persisted).toHaveLength(1); expect(persisted[0]).toMatchObject({ status: 'reserved', output_tokens: '2048' });
      // This write would deadlock/time out if external HTTP ran under the account transaction lock.
      await pool2.query('UPDATE model_budget_accounts SET tokens=tokens WHERE session_id=$1', [owner.sessionId]);
      return response();
    });
    const limiter = new DistributedLimiter(redis());
    const service = new ModelService(config, new OpenAICompatibleClient(config, env, http), budget, limiter);
    expect(await service.execute(owner, 'synthetic', request)).toMatchObject({ status: 'completed', value: { ok: true } });
    expect(await account()).toEqual({ tokens: '48', cost_pico_usd: '56000000' });
    expect((await pool.query('SELECT status,steps FROM model_runs')).rows).toEqual([{ status: 'completed', steps: 1 }]);
  });
  it('shares a real Redis bucket across replicas, and fails closed on outage without new HTTP/PG runs', async () => {
    const cfg = limits({ RATE_REQUESTS_PER_MINUTE: '1', RATE_BURST: '2' });
    const http = vi.fn<typeof fetch>(async () => response());
    const a = new ModelService(cfg, new OpenAICompatibleClient(cfg, env, http), budget, new DistributedLimiter(redis()));
    const b = new ModelService(cfg, new OpenAICompatibleClient(cfg, env, http), budget2, new DistributedLimiter(redis(cache2)));
    expect(await a.execute(owner, 'synthetic', request)).toMatchObject({ status: 'completed' });
    expect(await b.execute(owner, 'synthetic', request)).toMatchObject({ status: 'completed' });
    expect(await a.execute(owner, 'synthetic', request)).toEqual({ status: 'stopped', reason: 'rate_limit' });
    const key = scopedKey('model', storeId, 'security', owner.sessionId);
    expect(keys).toEqual(new Set([key]));
    const failing = new ModelService(cfg, new OpenAICompatibleClient(cfg, env, http), budget, new DistributedLimiter({ eval: async () => { throw new Error('Redis unavailable'); } }));
    expect(await failing.execute(owner, 'synthetic', request)).toEqual({ status: 'stopped', reason: 'dependency_unavailable' });
    expect(http).toHaveBeenCalledTimes(2);
    expect((await pool.query('SELECT count(*) FROM model_runs')).rows[0].count).toBe('2');
  });
  it('cancels across replicas while preserving a real processing intent for worker recovery', async () => {
    const repo = new PostgresPersistence(pool);
    const ctx = { kind: 'owner' as const, principalId: owner.principalId, storeId };
    await repo.createOrder(ctx, 'order');
    await pool.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status)
      VALUES ('integration',$1,'https://synthetic.example.test/openapi','checksum','v1','{}','digest','active')`, [storeId]);
    const http = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'call_prepare', type: 'function', function: { name: 'prepare_order', arguments: '{}' } }] } }], usage: { prompt_tokens: 30, completion_tokens: 20 } }), { headers: { 'content-type': 'application/json' } }));
    let started!: () => void;
    let release!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let effects = 0;
    const tool: ExecutableTool = { name: 'prepare_order', description: 'Synthetic preparation', parameters: { type: 'object' }, validate: () => true,
      async execute(_args, context) {
        const { intent } = await repo.prepareIntent(ctx, 'order', { id: 'intent', integrationVersionId: 'integration', tool: 'prepare_order', operationKey: 'stable-key', argsFingerprint: 'synthetic-args', scope: 'prepare', mutates: true, revision: '0' });
        await repo.fenceIntent(ctx, 'order', intent);
        await context.beforeEffect(); effects++; started(); await held;
        await context.beforeEffect(); effects++; return { ok: true, value: {} };
      } };
    const service = new ModelService(config, new OpenAICompatibleClient(config, env, http), budget, new DistributedLimiter(redis()));
    const pending = service.execute(owner, 'synthetic', { ...request, tools: [tool] });
    await begun;
    const run = (await pool2.query('SELECT id FROM model_runs')).rows[0];
    const remote = new ModelService(config, new OpenAICompatibleClient(config, env, http), budget2, new DistributedLimiter(redis(cache2)));
    await remote.cancel(owner, run.id); release();
    expect(await pending).toEqual({ status: 'stopped', runId: run.id, reason: 'canceled' });
    expect(effects).toBe(1); expect(http).toHaveBeenCalledTimes(1);
    const original = await new PostgresPersistence(pool2).readIntent(ctx, 'order', 'intent');
    expect(original.intent).toMatchObject({ status: 'processing', operation_key: 'stable-key', args_fingerprint: 'synthetic-args' });
    const resolved = await new PostgresPersistence(pool2).reconcileIntent({ kind: 'financial-worker', storeId }, 'order', original.intent,
      { status: 'completed', evidenceRef: 'synthetic/verified-original-effect', result: { synthetic: true } });
    expect(resolved.status).toBe('completed');
  });
  it('registers the production service as a module without requiring external model readiness', async () => {
    const http = vi.fn<typeof fetch>(async () => response());
    const app = await buildApp({ publicOrigin: 'https://synthetic.example.test', host: '127.0.0.1', port: 8080 }, [createModelModule({ pool, redis: redis(), env, storeId, http })]);
    try {
      expect(app.model).toBeInstanceOf(ModelService);
      expect(await app.model.execute(owner, 'synthetic', request)).toMatchObject({ status: 'completed' });
    } finally { await app.close(); }
  });
});
