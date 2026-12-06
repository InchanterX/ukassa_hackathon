import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EmptyResultSchema, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { buildApp } from '../../app.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { GUEST_COOKIE } from '../../platform/security/primitives.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { createSessionsModule } from '../sessions/index.js';
import { SessionRepository } from '../sessions/repository.js';
import { createMcpModule } from './index.js';

const config = { publicOrigin: 'https://app.test', port: 8080, host: '127.0.0.1' };
const prepare = { operation_key: 'purchase', items: [{ product_id: 'p', quantity: 1 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 };
const validInputs = {
  search_products: { query: 'soup', limit: 3 }, get_product: { product_id: 'p' }, prepare_order: prepare,
  get_order: { external_order_id: 'external' }, cancel_order: { external_order_id: 'external', operation_key: 'cancel', reason: 'Changed plans' },
};
let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, schema: string;
let app: Awaited<ReturnType<typeof buildApp>> | undefined, sessions: SessionRepository;
let guest: Awaited<ReturnType<SessionRepository['create']>>, clients: Client[];

async function connect(token: string) {
  if (!app!.server.listening) await app!.listen({ port: 0, host: '127.0.0.1' });
  const client = new Client({ name: 'official-protocol-client', version: '1' }); clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', app!.listeningOrigin), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
const errorCode = (result: any, code: string) => {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.parse(result.content[0].text)).toEqual({ error: { code, message: code, request_id: expect.any(String), retryable: code === 'dependency_unavailable' } });
};

describe('official MCP transport boundary with real PostgreSQL bearer credentials', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    clients = [];
    schema = `mcp_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    sessions = new SessionRepository(pool, 'store'); guest = await sessions.create('guest', 3600, 3600);
    const options = { pool, storeId: 'store', env: {}, redis: { eval: async () => 1 } };
    app = await buildApp(config, [createMcpModule(options), createSessionsModule(options)]);
  });
  afterEach(async () => {
    await Promise.all(clients.map(client => client.close())); await app?.close(); app = undefined;
    await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('negotiates and lists five tools with an unavailable orders/store port, without creating effects', async () => {
    const client = await connect((await sessions.issueMachine(guest.identity)).token);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(Object.keys(validInputs));
    for (const [name, args] of Object.entries(validInputs)) errorCode(await client.callTool({ name, arguments: args }), 'dependency_unavailable');
    expect((await pool.query('SELECT id FROM logical_orders')).rows).toEqual([]);
    expect((await pool.query('SELECT id FROM operation_intents')).rows).toEqual([]);
  });

  it('validates input and output contracts before dispatch/disclosure, with safe domain errors', async () => {
    // Fake the owned-module port deliberately: transport validation must still
    // hold if a registered implementation regresses its declared wire shape.
    const execute = vi.fn(async () => ({ secret: 'private-store-diagnostic' }));
    const bind = () => ({ execute });
    app!.decorate('storeTools', { forAgent: bind, forBrowser: bind, forMachine: bind });
    const client = await connect((await sessions.issueMachine(guest.identity)).token);
    errorCode(await client.callTool({ name: 'search_products', arguments: { query: 'soup', limit: 0 } }), 'invalid_request');
    errorCode(await client.callTool({ name: 'search_products', arguments: { ...validInputs.search_products, owner_id: 'someone-else' } }), 'invalid_request');
    errorCode(await client.callTool({ name: 'deliver_event', arguments: {} }), 'unsupported_capability');
    expect(execute).not.toHaveBeenCalled();
    const malformed = await client.callTool({ name: 'search_products', arguments: validInputs.search_products });
    errorCode(malformed, 'upstream_invalid');
    expect(JSON.stringify(malformed)).not.toContain('private-store-diagnostic');
    execute.mockRejectedValueOnce(new Error('private-store-diagnostic'));
    errorCode(await client.callTool({ name: 'search_products', arguments: validInputs.search_products }), 'dependency_unavailable');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('rejects inconsistent logical-order aliases in an otherwise schema-valid delegated prepare result', async () => {
    const money = { minor: '1200', currency: 'RUB' };
    const bind = () => ({ execute: async () => ({ local_order_id: 'local', logical_order_id: 'foreign', version_id: 'v',
      external_order_id: 'external', integration_version_id: 'i', prepared_at: '2026-12-04T00:00:00Z',
      lines: [{ product_id: 'p', name: 'Soup', quantity: 1, unit_price: money, line_total: money }], total: money,
      fulfillment: { method: 'pickup' }, reservation: { reservation_id: 'r', status: 'active', expires_at: '2100-01-01T00:00:00Z' } }) });
    app!.decorate('storeTools', { forAgent: bind, forBrowser: bind, forMachine: bind });
    const client = await connect((await sessions.issueMachine(guest.identity)).token);
    errorCode(await client.callTool({ name: 'prepare_order', arguments: prepare }), 'upstream_invalid');
  });

  it('keeps protocol errors under SDK negotiation and never grants MCP authority to cookies', async () => {
    const token = (await sessions.issueMachine(guest.identity)).token;
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' };
    const malformed = await app!.inject({ method: 'POST', url: '/mcp', headers, payload: { jsonrpc: '2.0', id: 1, method: 7 } });
    // The pinned SDK classifies a message-schema parse failure as ParseError.
    expect(malformed.statusCode).toBe(400); expect(malformed.json().error.code).toBe(ErrorCode.ParseError);
    const client = await connect(token);
    await expect(client.request({ method: 'unknown/method' }, EmptyResultSchema)).rejects.toMatchObject({ code: -32601 });
    const cookie = await app!.inject({ method: 'POST', url: '/mcp', headers: { cookie: `${GUEST_COOKIE}=${guest.token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(cookie.statusCode).toBe(401);
    const browser = await app!.inject({ method: 'GET', url: '/api/state', headers: { authorization: `Bearer ${token}` } });
    expect(browser.statusCode).toBe(401);
  });

  it('rejects initialize, list and call after owner session expiry with an otherwise unexpired credential', async () => {
    const token = (await sessions.issueMachine(guest.identity)).token, client = await connect(token);
    await client.listTools();
    await pool.query("UPDATE guest_sessions SET issued_at=clock_timestamp()-interval '2 seconds',expires_at=clock_timestamp()-interval '1 second'");
    await expect(client.listTools()).rejects.toThrow();
    await expect(client.callTool({ name: 'search_products', arguments: validInputs.search_products })).rejects.toThrow();
    await expect(connect(token)).rejects.toThrow();
    expect((await pool.query('SELECT count(*)::int AS n FROM mcp_credentials WHERE expires_at>clock_timestamp()')).rows[0].n).toBe(1);
  });
});
