import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

// Deliberate external seams: exercise the real app/probe boundary, without
// pretending these substitutes prove PostgreSQL locking or Redis ACL behavior.
const dependencies = vi.hoisted(() => ({
  query: vi.fn(), end: vi.fn(async () => {}), connect: vi.fn(), eval: vi.fn(), destroy: vi.fn(),
  pgEvents: undefined as EventEmitter | undefined,
  redis: undefined as { isReady: boolean; isOpen: boolean } | undefined,
}));
vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: { Pool: class extends EventEmitter {
    query = dependencies.query; end = dependencies.end;
    constructor() { super(); dependencies.pgEvents = this; }
  } } };
});
vi.mock('redis', () => ({ createClient: () => {
  const redis = { isReady: false, isOpen: false, on: vi.fn(), connect: dependencies.connect, eval: dependencies.eval, destroy: dependencies.destroy };
  dependencies.redis = redis;
  return redis;
} }));

import { createRuntimeModule, migrationNames } from './index.js';
const config = { port: 8080, host: '127.0.0.1', publicOrigin: 'https://example.test', databaseUrl: 'postgres://localhost/test', redisUrl: 'redis://localhost' };
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
async function setup() {
  const migrations = await migrationNames();
  dependencies.query.mockResolvedValue({ rows: migrations.map(name => ({ name })) });
  dependencies.eval.mockResolvedValue(1);
  dependencies.connect.mockImplementation(async () => { dependencies.redis!.isReady = true; dependencies.redis!.isOpen = true; });
  dependencies.destroy.mockImplementation(() => { dependencies.redis!.isReady = false; dependencies.redis!.isOpen = false; });
  const runtime = createRuntimeModule();
  const sharedPool = new EventEmitter();
  const app = await buildApp(config, [{ name: 'local-services', async register(instance) {
    instance.decorate('security', { storeId: 'store', repository: { pool: sharedPool } } as never);
  } }, runtime]);
  const business = vi.fn(async () => { throw new Error('No external business calls from probes'); });
  app.decorate('paymentProvider', { create: business, reconcile: business } as never);
  app.decorate('integration', { execute: business } as never);
  app.decorate('model', { execute: business } as never);
  return { app, runtime, business, sharedPool };
}

it('resolves the actual server migration files identically from source and compiled layouts', async () => {
  const compiledUrl = new URL('../../../dist/platform/runtime/index.js', import.meta.url).href;
  expect(await migrationNames(compiledUrl)).toEqual(await migrationNames());
  expect(await migrationNames()).toContain('0002_durable_state.sql');
  await expect(migrationNames(new URL('file:///missing/server/dist/platform/runtime/index.js').href)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps liveness independent through PG/schema/Redis failure and recovery, with no business I/O', async () => {
  const { app, business, sharedPool } = await setup();
  const assertProbes = async (ready: number) => {
    expect((await app.inject('/health/live')).json()).toEqual({ status: 'live' });
    const response = await app.inject('/health/ready');
    expect(response.statusCode).toBe(ready);
    expect(response.json()).toEqual({ status: ready === 200 ? 'ready' : 'unavailable' });
    expect(business).not.toHaveBeenCalled();
  };
  try {
    await assertProbes(200);
    // Idle pool disconnect must have a handler instead of terminating Node.
    expect(() => dependencies.pgEvents!.emit('error', new Error('CANARY_DATABASE_PASSWORD'))).not.toThrow();
    expect(() => sharedPool.emit('error', new Error('CANARY_BUSINESS_DATABASE_PASSWORD'))).not.toThrow();
    dependencies.query.mockRejectedValueOnce(new Error('CANARY_DATABASE_PASSWORD'));
    await assertProbes(503);
    await assertProbes(200);
    dependencies.query.mockResolvedValueOnce({ rows: [] });
    await assertProbes(503);
    await assertProbes(200);
    dependencies.eval.mockRejectedValueOnce(new Error('CANARY_REDIS_PASSWORD'));
    await assertProbes(503);
    await assertProbes(200);
    dependencies.eval.mockResolvedValueOnce(0); // PING alone cannot establish limiter capability.
    await assertProbes(503);
    await assertProbes(200);
    dependencies.redis!.isReady = false;
    dependencies.redis!.isOpen = false;
    dependencies.connect.mockRejectedValueOnce(new Error('Connection refused'));
    await assertProbes(503);
    await assertProbes(200);
  } finally { await app.close(); }
});

it('bounds a stalled Redis handshake and allows a later fresh connection', async () => {
  const { app, runtime } = await setup();
  try {
    await app.ready();
    vi.useFakeTimers();
    let rejectConnect!: (error: Error) => void;
    dependencies.connect.mockImplementationOnce(() => {
      dependencies.redis!.isOpen = true;
      return new Promise((_resolve, reject) => { rejectConnect = reject; });
    });
    dependencies.destroy.mockImplementationOnce(() => {
      dependencies.redis!.isOpen = false;
      rejectConnect(new Error('Connection closed'));
    });
    const probe = runtime.ready!();
    const failed = expect(probe).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1001);
    await failed;
    expect(dependencies.destroy).toHaveBeenCalledOnce();
    vi.useRealTimers();
    await expect(runtime.ready!()).resolves.toBeUndefined();
  } finally { await app.close(); }
});

it('discards a stalled Redis command connection so readiness can reconnect after timeout', async () => {
  const { app, runtime } = await setup();
  try {
    await app.ready();
    await runtime.ready!();
    expect(dependencies.connect).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    dependencies.eval.mockImplementationOnce(() => new Promise(() => {}));
    const failed = expect(runtime.ready!()).rejects.toThrow('Infrastructure unavailable');
    await vi.advanceTimersByTimeAsync(1001);
    await failed;
    expect(dependencies.destroy).toHaveBeenCalledOnce();
    expect(dependencies.redis!.isOpen).toBe(false);
    vi.useRealTimers();
    await expect(runtime.ready!()).resolves.toBeUndefined();
    expect(dependencies.connect).toHaveBeenCalledTimes(2);
  } finally { await app.close(); }
});
