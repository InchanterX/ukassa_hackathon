import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
describe('scaffold boundaries', () => {
  it('is live but not ready without dependencies and fails unknown routes explicitly', async () => {
    const app = await buildApp(loadConfig({}));
    expect((await app.inject('/health/live')).json()).toEqual({ status: 'live' });
    expect((await app.inject('/health/ready')).statusCode).toBe(503);
    const missing = await app.inject('/api/session/state');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('not_found');
    await app.close();
  });
  it('registers owned modules and reports a dependency failure without leaking it', async () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://example/db', REDIS_URL: 'redis://example' });
    const app = await buildApp(config, [{ name: 'infrastructure', async register(instance) { instance.get('/owned', async () => ({ registered: true })); }, async ready() { throw new Error('private upstream details'); } }]);
    expect((await app.inject('/owned')).json()).toEqual({ registered: true });
    const response = await app.inject('/health/ready');
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private upstream details');
    await app.close();
  });
  it('rejects invalid startup configuration', () => {
    expect(() => loadConfig({ PUBLIC_ORIGIN: 'http://example.test' })).toThrow();
    expect(() => loadConfig({ PORT: '0' })).toThrow();
  });
});
