import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { installLifecycle } from './index.js';

describe('runtime shutdown', () => {
  it('rejects new work while waiting for an active worker to drain', async () => {
    const app = Fastify();
    let release!: () => void;
    const drained = new Promise<void>(resolve => { release = resolve; });
    const stop = vi.fn(() => drained);
    app.decorate('outbox', { stop } as never);
    installLifecycle(app);
    app.get('/work', async () => ({ ok: true }));
    app.get('/health/live', async () => ({ status: 'live' }));
    app.get('/health/ready', async () => ({ status: 'ready' }));
    expect((await app.inject('/work')).statusCode).toBe(200);
    process.emit('SIGTERM');
    expect(stop).toHaveBeenCalledOnce();
    expect((await app.inject('/work')).statusCode).toBe(503);
    expect((await app.inject('/health/ready')).statusCode).toBe(503);
    expect((await app.inject('/health/live')).json()).toEqual({ status: 'live' });
    release();
    await app.close();
  });

  it('forces a stuck drain at the configured grace and stops claims only once', async () => {
    const app = Fastify();
    const previousExitCode = process.exitCode;
    let release!: () => void;
    const stop = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    app.decorate('outbox', { stop } as never);
    vi.stubEnv('SHUTDOWN_GRACE_MS', '50');
    vi.useFakeTimers();
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      installLifecycle(app);
      await app.ready();
      process.emit('SIGTERM');
      process.emit('SIGTERM');
      expect(stop).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(49);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      release();
      await app.close();
      exit.mockRestore();
      process.exitCode = previousExitCode;
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});

describe('runtime request logging', () => {
  it('emits completion metadata without request secrets or dialogue', async () => {
    const { Writable } = await import('node:stream');
    const { createRuntimeModule } = await import('./index.js');
    let output = '';
    const stream = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
    const app = Fastify({ disableRequestLogging: true, logger: { stream } });
    const runtime = createRuntimeModule();
    await runtime.register(app, { port: 8080, host: '127.0.0.1', publicOrigin: 'https://example.test', databaseUrl: 'postgres://localhost/test', redisUrl: 'redis://localhost' });
    app.post('/work', async () => ({ ok: true }));
    const response = await app.inject({ method: 'POST', url: '/work?token=CANARY_QUERY', headers: { authorization: 'Bearer CANARY_AUTH', cookie: 'session=CANARY_COOKIE' }, payload: { dialogue: 'CANARY_DIALOGUE' } });
    expect(response.statusCode).toBe(200);
    expect(output).toContain('http.completed');
    expect(output).toContain('request_id');
    for (const secret of ['CANARY_QUERY', 'CANARY_AUTH', 'CANARY_COOKIE', 'CANARY_DIALOGUE']) expect(output).not.toContain(secret);
    await app.close();
  });
});
