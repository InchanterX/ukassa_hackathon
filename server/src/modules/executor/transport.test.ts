import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addressAllowed, BoundedHttp, SourceFetcher, type NetworkPolicy } from './transport.js';

const servers: Server[] = [];
async function listen(handler: Parameters<typeof createServer>[0]) {
  const server = createServer(handler); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => { vi.useRealTimers(); await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }))); });
const policy = (origin: string, internal = true): NetworkPolicy => ({ allowlist: [{ origin, ...(internal ? { internal: { operatorPermission: 'test operator explicitly allows synthetic local server' } } : {}) }], timeoutMs: 2000, maxRequestBytes: 1024, maxResponseBytes: 1024 });

describe('bounded network boundary (actual local sockets)', () => {
  it('requires explicit internal permission and blocks all mixed DNS answers before HTTP/auth', async () => {
    const received: unknown[] = [];
    const origin = await listen((req, res) => { received.push(req.headers); res.end('{}'); });
    const publicOnly = new BoundedHttp(policy(origin, false));
    await expect(publicOnly.request(origin, 'GET', { authorization: 'synthetic-private-value' })).rejects.toMatchObject({ code: 'destination_denied' });
    const target = new URL(origin); target.hostname = 'store.test';
    const resolve = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    await expect(new BoundedHttp(policy(target.origin, false), resolve).request(target.href, 'POST', { authorization: 'synthetic-private-value' }, '{}')).rejects.toMatchObject({ code: 'destination_denied' });
    expect(received).toEqual([]); expect(resolve).toHaveBeenCalledTimes(1);
  });
  it.each(['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254', 'fd20:ce::254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe'])('never permits metadata %s, even with internal permission', async address => {
    expect(addressAllowed(address, true)).toBe(false);
    const resolve = vi.fn(async () => [{ address, family: address.includes(':') ? 6 : 4 }]);
    await expect(new BoundedHttp(policy('http://store.test'), resolve).request('http://store.test', 'GET', {})).rejects.toMatchObject({ code: 'destination_denied' });
  });
  it.each(['10.0.0.1', '127.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.1.1', '0.0.0.0', '::', '::1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00:1::', '::ffff:7f00:1'])('denies non-public %s by default', address => {
    expect(addressAllowed(address, false)).toBe(false);
  });
  it.each(['64:ff9b::a9fe:a9fe', '64:ff9b:1::a9fe:a9fe', '2002:a9fe:a9fe::', '2001::a9fe:a9fe', '224.0.0.1', '0.0.0.0', '::'])('rejects translation/tunnel or unusable %s even with internal permission', address => {
    expect(addressAllowed(address, true)).toBe(false);
  });
  it('pins DNS once to the checked socket and does not reconnect on a rebind', async () => {
    const received: unknown[] = [];
    const origin = await listen((req, res) => { received.push(req.headers.authorization); res.setHeader('content-type', 'application/json'); res.end('{}'); });
    const target = new URL(origin); target.hostname = 'store.test';
    const resolve = vi.fn().mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]).mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    const http = new BoundedHttp(policy(target.origin), resolve);
    expect((await http.request(target.href, 'GET', { authorization: 'synthetic-server-auth' })).status).toBe(200);
    await expect(http.request(target.href, 'GET', { authorization: 'synthetic-server-auth' })).rejects.toMatchObject({ code: 'destination_denied' });
    expect(received).toEqual(['synthetic-server-auth']); expect(resolve).toHaveBeenCalledTimes(2);
  });
  it('rejects redirects without sending any request/credential to the target', async () => {
    const leaked: unknown[] = [];
    const sink = await listen((req, res) => { leaked.push(req.headers); res.end('{}'); });
    const origin = await listen((_req, res) => { res.writeHead(307, { location: sink }); res.end(); });
    const p = policy(origin); p.allowlist = [...p.allowlist, ...policy(sink).allowlist];
    await expect(new BoundedHttp(p).request(origin, 'POST', { authorization: 'synthetic-secret', cookie: 'synthetic-cookie' }, '{}')).rejects.toMatchObject({ code: 'upstream_invalid' });
    expect(leaked).toEqual([]);
  });
  it('bounds response/request bytes and refuses compressed responses', async () => {
    let effects = 0;
    const origin = await listen((req, res) => { effects++; if (req.url === '/compressed') res.setHeader('content-encoding', 'gzip'); res.end('x'.repeat(1025)); });
    const http = new BoundedHttp(policy(origin));
    await expect(http.request(origin, 'POST', {}, 'x'.repeat(1025))).rejects.toMatchObject({ code: 'limit_exceeded' });
    await expect(http.request(origin + '/' + 'x'.repeat(1024), 'GET', {})).rejects.toMatchObject({ code: 'limit_exceeded' });
    await expect(http.request(origin, 'GET', { 'x-mapped-header': 'x'.repeat(1024) })).rejects.toMatchObject({ code: 'limit_exceeded' });
    expect(effects).toBe(0);
    await expect(http.request(origin, 'GET', {})).rejects.toMatchObject({ code: 'limit_exceeded' });
    await expect(http.request(origin + '/compressed', 'GET', {})).rejects.toMatchObject({ code: 'upstream_invalid' });
  });
  it('enforces the streaming byte bound when Content-Length is absent', async () => {
    const origin = await listen((_req, res) => { res.write('x'.repeat(512)); res.write('x'.repeat(512)); res.end('x'); });
    await expect(new BoundedHttp(policy(origin)).request(origin, 'GET', {})).rejects.toMatchObject({ code: 'limit_exceeded' });
  });
  it('bounds DNS and stalled response duration, including cancellation', async () => {
    vi.useFakeTimers();
    const http = new BoundedHttp(policy('http://store.test'), () => new Promise(() => {}));
    const result = expect(http.request('http://store.test', 'GET', {})).rejects.toMatchObject({ code: 'operation_unknown' });
    await vi.advanceTimersByTimeAsync(2000); await result;
    vi.useRealTimers();
    let received!: () => void;
    const hit = new Promise<void>(resolve => { received = resolve; });
    const origin = await listen((_req, _res) => received());
    const controller = new AbortController();
    const pending = expect(new BoundedHttp(policy(origin)).request(origin, 'GET', {}, undefined, controller.signal)).rejects.toMatchObject({ code: 'operation_unknown' });
    await hit; controller.abort(); await pending;
  });
  it('isolates source/doc/ref allowlists, content types, and credentials', async () => {
    const received: unknown[] = [];
    const source = await listen((req, res) => { received.push(req.headers); res.setHeader('content-type', req.url === '/html' ? 'text/html' : 'application/json'); res.end('{}'); });
    const fetcher = new SourceFetcher(new BoundedHttp(policy(source)));
    for (const kind of ['openapi', 'docs', 'ref'] as const) expect(new TextDecoder().decode(await fetcher.fetch(source, kind))).toBe('{}');
    await expect(fetcher.fetch(source + '/html', 'ref')).rejects.toMatchObject({ code: 'upstream_invalid' });
    await expect(fetcher.fetch('http://169.254.169.254/latest/meta-data', 'docs')).rejects.toMatchObject({ code: 'destination_denied' });
    expect(received).toHaveLength(4);
    expect(received.every((h: any) => h.authorization === undefined && h.cookie === undefined)).toBe(true);
  });
  it('rejects encoded separator/traversal substitution beneath a source path allowlist before effects', async () => {
    const received: string[] = [];
    const origin = await listen((req, res) => { received.push(req.url!); res.end('{}'); });
    const p = policy(origin); p.allowlist = p.allowlist.map(entry => ({ ...entry, pathPrefix: '/docs' }));
    const source = new SourceFetcher(new BoundedHttp(p));
    for (const path of ['/docs/%2e%2e%2fadmin', '/docs/%252e%252e%252fadmin', '/docs/a%5c..%5cadmin']) await expect(source.fetch(origin + path, 'docs')).rejects.toMatchObject({ code: 'destination_denied' });
    expect(received).toEqual([]);
  });
  it.each(['http://store.test.evil/', 'http://user:password@store.test/', 'http://store.test/#x', 'file:///etc/passwd', 'http://metadata.google.internal/'])('rejects unsafe/substituted URLs %s without DNS', async target => {
    const resolve = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]);
    await expect(new BoundedHttp(policy('http://store.test'), resolve).request(target, 'GET', {})).rejects.toMatchObject({ code: 'destination_denied' });
    expect(resolve).not.toHaveBeenCalled();
  });
});
