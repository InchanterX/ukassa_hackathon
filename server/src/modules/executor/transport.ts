import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { ExecutorError } from './errors.js';

export interface AllowedDestination {
  origin: string;
  pathPrefix?: string;
  /** Trusted operator permission for internal services. Never accepted from a plan. */
  internal?: { operatorPermission: string };
}
export interface NetworkPolicy {
  allowlist: readonly AllowedDestination[];
  timeoutMs: number;
  maxResponseBytes: number;
  maxRequestBytes: number;
}
export interface ResolvedAddress { address: string; family: number }
export type Resolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;
export interface HttpReply { status: number; body: Uint8Array; contentType: string }
const denied4 = new BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) denied4.addSubnet(ip, bits, 'ipv4');
const public6 = new BlockList(); public6.addSubnet('2000::', 3, 'ipv6');
const denied6 = new BlockList();
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) denied6.addSubnet(ip, bits, 'ipv6');
const metadata = new BlockList(); metadata.addSubnet('169.254.0.0', 16, 'ipv4'); metadata.addAddress('100.100.100.200', 'ipv4'); metadata.addAddress('fd00:ec2::254', 'ipv6'); metadata.addAddress('fd20:ce::254', 'ipv6');
// Translation/tunnel ranges can hide forbidden IPv4 destinations. Do not route
// them even when an operator permits a normal private service.
const unusable4 = new BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) unusable4.addSubnet(ip, bits, 'ipv4');
const tunnels6 = new BlockList();
for (const [ip, bits] of [['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['2001::', 32]] as const) tunnels6.addSubnet(ip, bits, 'ipv6');
const mapped4 = new BlockList(); mapped4.addSubnet('::ffff:0:0', 96, 'ipv6');
export function addressAllowed(address: string, internal: boolean): boolean {
  const family = isIP(address);
  if (!family || address.includes('%')) return false;
  if (family === 6 && mapped4.check(address, 'ipv6')) {
    // BlockList compares IPv4 rules against mapped IPv6, including hex spelling.
    if (metadata.check(address, 'ipv6') || unusable4.check(address, 'ipv6')) return false;
    return internal || !denied4.check(address, 'ipv6');
  }
  if (metadata.check(address, family === 4 ? 'ipv4' : 'ipv6')) return false;
  if (family === 4 && unusable4.check(address, 'ipv4') || family === 6 && (tunnels6.check(address, 'ipv6') || address === '::')) return false;
  if (internal) return true;
  return family === 4 ? !denied4.check(address, 'ipv4') : public6.check(address, 'ipv6') && !denied6.check(address, 'ipv6');
}
const failure = () => new ExecutorError('destination_denied');
function allowedUrl(raw: string, policy: NetworkPolicy): { url: URL; internal: boolean } {
  let url: URL;
  try { url = new URL(raw); } catch { throw failure(); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || /[\\\u0000-\u0020]/.test(raw)) throw failure();
  if (/%(?:2f|5c|25)/i.test(url.pathname)) throw failure();
  if (/^(metadata|metadata\.google\.internal|instance-data)(\.|$)/i.test(url.hostname)) throw failure();
  const entry = policy.allowlist.find(e => {
    const prefix = e.pathPrefix ?? '/';
    return url.origin === e.origin && prefix.startsWith('/') && !/[?%#\\]/.test(prefix) && (url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'));
  });
  if (!entry || entry.internal && !entry.internal.operatorPermission.trim()) throw failure();
  return { url, internal: !!entry.internal };
}
/** Separate instances/policies for sources and destinations. No proxy env, redirects,
 * shared sockets, browser cookies, ambient credentials, or second DNS resolution. */
export class BoundedHttp {
  private readonly policy: NetworkPolicy;
  constructor(policy: NetworkPolicy, private readonly resolve: Resolver = async hostname => lookup(hostname, { all: true, verbatim: true })) {
    this.policy = structuredClone(policy);
    if ([policy.timeoutMs, policy.maxResponseBytes, policy.maxRequestBytes].some(n => !Number.isSafeInteger(n) || n < 1)) throw new ExecutorError('invalid_request');
  }
  async request(raw: string, method: string, headers: Readonly<Record<string, string>>, body?: string, signal?: AbortSignal): Promise<HttpReply> {
    const { url, internal } = allowedUrl(raw, this.policy);
    const requestBytes = Buffer.byteLength(`${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nAccept: application/json\r\n`)
      + Object.entries(headers).reduce((bytes, [name, value]) => bytes + Buffer.byteLength(`${name}: ${value}\r\n`), 0)
      + (body === undefined ? 0 : Buffer.byteLength(body)) + 32; // framing/content-length allowance
    if (requestBytes > this.policy.maxRequestBytes) throw new ExecutorError('limit_exceeded');
    if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) throw new ExecutorError('invalid_request');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(abort, this.policy.timeoutMs);
    let rejectAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = () => reject(new ExecutorError('operation_unknown'));
        controller.signal.addEventListener('abort', rejectAbort, { once: true });
        if (controller.signal.aborted) rejectAbort();
      });
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const addresses = await Promise.race([isIP(hostname) ? Promise.resolve([{ address: hostname, family: isIP(hostname) }]) : this.resolve(hostname), aborted]);
      if (!addresses.length || addresses.some(a => a.family !== isIP(a.address) || !addressAllowed(a.address, internal))) throw failure();
      const selected = addresses[0];
      return await Promise.race([new Promise<HttpReply>((resolve, reject) => {
        const request = (url.protocol === 'https:' ? https : http).request(url, {
          method, headers: { ...headers, accept: 'application/json' }, agent: false, signal: controller.signal,
          maxHeaderSize: 16384,
          // Pin the checked address for this socket. TLS still verifies the original hostname.
          lookup: (_name, options, callback) => {
            if (options?.all) callback(null, [{ address: selected.address, family: selected.family }]);
            else callback(null, selected.address, selected.family);
          },
        }, response => {
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300 || response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
            response.destroy(); reject(new ExecutorError('upstream_invalid')); return;
          }
          const declared = response.headers['content-length'];
          if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > this.policy.maxResponseBytes)) {
            response.destroy(); reject(new ExecutorError('limit_exceeded')); return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > this.policy.maxResponseBytes) { response.destroy(); reject(new ExecutorError('limit_exceeded')); }
            else chunks.push(chunk);
          });
          response.on('end', () => resolve({ status, body: Buffer.concat(chunks), contentType: (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() }));
          response.on('error', () => reject(new ExecutorError('operation_unknown')));
        });
        request.on('error', () => reject(new ExecutorError('operation_unknown')));
        request.end(body);
      }), aborted]);
    } catch (error) {
      if (error instanceof ExecutorError) throw error;
      throw new ExecutorError('operation_unknown');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
    }
  }
}

/** No store auth is accepted on source/doc/ref requests, even to the same origin. */
export class SourceFetcher {
  constructor(private readonly http: BoundedHttp) {}
  async fetch(url: string, kind: 'openapi' | 'docs' | 'ref', signal?: AbortSignal): Promise<Uint8Array> {
    const reply = await this.http.request(url, 'GET', {}, undefined, signal);
    const types = kind === 'docs' ? ['text/plain', 'text/markdown', 'text/html', 'application/json'] : ['application/json', 'application/yaml', 'application/x-yaml', 'text/yaml'];
    if (!types.includes(reply.contentType)) throw new ExecutorError('upstream_invalid');
    return reply.body;
  }
}
