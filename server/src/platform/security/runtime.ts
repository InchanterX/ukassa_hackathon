import type { CallToolResult, JSONRPCResponse } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import pg from 'pg';
import { createClient } from 'redis';
import type { AppConfig } from '../../ports.js';
import type { OwnerContext } from '../persistence/ports.js';
import { SessionRepository, type OwnedResource } from '../../modules/sessions/repository.js';
import type { CheckoutReadiness } from '../../modules/sessions/state.js';
import { DistributedLimiter, type RedisLimitClient } from './limiter.js';
import { GUEST_COOKIE, OPERATOR_COOKIE, SecurityError, credentialHash, positiveInteger, readCookie, requireOrigin, unauthorized, type Identity } from './primitives.js';

export interface SecurityOptions {
  pool?: pg.Pool; redis?: RedisLimitClient; env?: NodeJS.ProcessEnv; storeId?: string;
}
export interface SecurityRuntime {
  repository: SessionRepository; limiter: DistributedLimiter; storeId: string;
  sessionSeconds: number; dialogueSeconds: number; operatorSeconds: number;
  requestsPerMinute: number; burst: number;
  operatorPasswordHash?: string;
  /** Set by the payment module during root module registration. */
  checkoutReadiness?: CheckoutReadiness;
  guest(request: FastifyRequest): Identity;
  operator(request: FastifyRequest): Identity;
  machine(request: FastifyRequest): Identity;
  owner(request: FastifyRequest): OwnerContext;
  limit(request: FastifyRequest, namespace?: string): Promise<void>;
}
declare module 'fastify' {
  interface FastifyInstance { security: SecurityRuntime }
  interface FastifyRequest { securityIdentity: Identity | null }
}
function pathOf(request: FastifyRequest): string { return request.url.split('?')[0]; }
function authenticated(request: FastifyRequest, kinds: Identity['kind'][]): Identity {
  if (!request.securityIdentity || !kinds.includes(request.securityIdentity.kind)) throw unauthorized();
  return request.securityIdentity;
}
export function sendSecurityError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const known = error instanceof SecurityError;
  const status = known ? error.statusCode : 503;
  return reply.code(status).header('cache-control', 'no-store').send({ error: {
    code: known ? error.code : 'dependency_unavailable', message: known ? error.code : 'Dependency unavailable',
    request_id: request.id, retryable: status === 503 || status === 429,
  } });
}
/** Routes deliberately return only safe errors, including DB/Redis/Argon failures. */
export function protectedHandler(handler: RouteHandlerMethod): RouteHandlerMethod {
  return async function(request, reply) {
    try { return await handler.call(this, request, reply); }
    catch (error) { return sendSecurityError(error, request, reply); }
  };
}

/** Install once on the root Fastify instance, independent of module load order.
 * Runtime contexts come only from verified credentials, never forwarded headers,
 * model arguments, public IDs, request query or caller supplied principal fields.
 */
export function installSecurity(app: FastifyInstance, config: AppConfig, options: SecurityOptions = {}): SecurityRuntime {
  if (app.hasDecorator('security')) return app.security;
  const env = options.env ?? process.env;
  const origin = new URL(config.publicOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== config.publicOrigin) throw new Error('Invalid PUBLIC_ORIGIN');
  const storeId = options.storeId ?? env.STORE_ID ?? (env.STORE_URL ? `store-${credentialHash(env.STORE_URL)}` : 'default');
  if (!storeId) throw new Error('Invalid store identity');
  if (!options.pool && !config.databaseUrl) throw new Error('DATABASE_URL is required for security');
  const pool = options.pool ?? new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 2000, statement_timeout: 5000 });
  let connection: Promise<unknown> | undefined;
  const client = options.redis ? undefined : createClient({ url: config.redisUrl, disableOfflineQueue: true, socket: { connectTimeout: 2000, reconnectStrategy: false } });
  client?.on('error', () => { /* Never log connection URLs or credential-bearing errors. */ });
  const redis: RedisLimitClient = options.redis ?? {
    async eval(script, args) {
      if (!config.redisUrl || !client) throw new Error('Limiter unavailable');
      if (!client.isReady) {
        connection ??= client.connect().finally(() => { connection = undefined; });
        await connection;
      }
      return client.eval(script, args);
    },
  };
  app.addHook('onClose', async () => {
    if (!options.pool) await pool.end();
    if (client?.isOpen) client.destroy();
  });
  const runtime: SecurityRuntime = {
    repository: new SessionRepository(pool, storeId), limiter: new DistributedLimiter(redis), storeId,
    sessionSeconds: positiveInteger(env.SESSION_TTL_SECONDS, 86400),
    dialogueSeconds: positiveInteger(env.DIALOGUE_RETENTION_SECONDS, 30 * 86400),
    operatorSeconds: positiveInteger(env.OPERATOR_SESSION_TTL_SECONDS, 86400),
    requestsPerMinute: positiveInteger(env.RATE_REQUESTS_PER_MINUTE, 30), burst: positiveInteger(env.RATE_BURST, 10),
    operatorPasswordHash: env.OPERATOR_PASSWORD_HASH,
    guest: request => authenticated(request, ['guest']),
    operator: request => authenticated(request, ['operator']),
    machine: request => authenticated(request, ['machine']),
    owner(request) {
      const owner = authenticated(request, ['guest', 'machine']);
      return { kind: 'owner', storeId: owner.storeId, principalId: owner.principalId };
    },
    async limit(request, namespace = 'request') {
      const principal = request.securityIdentity?.principalId ?? `ip:${request.raw.socket.remoteAddress ?? 'unknown'}`;
      await runtime.limiter.consume(namespace, storeId, principal, runtime.requestsPerMinute, runtime.burst);
    },
  };
  app.decorate('security', runtime);
  app.decorateRequest('securityIdentity', null);
  app.addHook('onRequest', async (request, reply) => {
    const path = pathOf(request);
    if (!path.startsWith('/api/') || path === '/api/provider/notifications' || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    try { requireOrigin(request, config.publicOrigin); }
    catch (error) { return sendSecurityError(error, request, reply); }
  });
  app.addHook('preHandler', async (request, reply) => {
    const path = pathOf(request);
    if ((!path.startsWith('/api/') && path !== '/mcp' && !path.startsWith('/mcp/')) || path === '/api/provider/notifications') return;
    try {
      if (path === '/api/operator/login' || path === '/api/session') return;
      if (path === '/mcp' || path.startsWith('/mcp/')) {
        const auth = request.headers.authorization;
        if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) throw unauthorized();
        request.securityIdentity = await runtime.repository.authenticate('machine', auth.slice(7));
      } else if (path.startsWith('/api/operator/')) {
        request.securityIdentity = await runtime.repository.authenticate('operator', readCookie(request, OPERATOR_COOKIE));
      } else {
        request.securityIdentity = await runtime.repository.authenticate('guest', readCookie(request, GUEST_COOKIE));
      }
      reply.header('cache-control', 'no-store');
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !path.endsWith('/logout')) await runtime.limit(request);
      if (request.securityIdentity.kind !== 'operator') {
        try { await checkReferences(runtime, request); }
        catch (error) {
          const body = request.body as { jsonrpc?: unknown; method?: unknown; id?: unknown } | undefined;
          if (request.securityIdentity.kind === 'machine' && error instanceof SecurityError
              && body?.jsonrpc === '2.0' && body.method === 'tools/call'
              && (typeof body.id === 'string' || typeof body.id === 'number')) {
            const result: CallToolResult = { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: {
              code: error.code, message: error.code, request_id: request.id, retryable: false,
            } }) }] };
            const response: JSONRPCResponse = { jsonrpc: '2.0', id: body.id, result };
            return reply.send(response);
          }
          throw error;
        }
      }
    } catch (error) { return sendSecurityError(error, request, reply); }
  });
  return runtime;
}

const references: Record<string, OwnedResource> = {
  conversation_id: 'conversation', result_id: 'result', cart_id: 'cart', order_id: 'order', local_order_id: 'order',
  logical_order_id: 'order', external_order_id: 'external-order', attempt_id: 'attempt', refund_id: 'refund',
};
async function checkReferences(runtime: SecurityRuntime, request: FastifyRequest): Promise<void> {
  const identity = authenticated(request, ['guest', 'machine']);
  const records = [request.params, request.query, request.body];
  // Standard MCP tools/call wraps inputs in params.arguments. Session/list calls
  // need only the bearer; the transport/tool owner must use security.owner().
  const body = request.body as { params?: { arguments?: unknown } } | undefined;
  if (identity.kind === 'machine' && body?.params?.arguments) records.push(body.params.arguments);
  for (const record of records) {
    if (typeof record !== 'object' || record === null || Array.isArray(record)) continue;
    for (const [field, value] of Object.entries(record)) {
      if (['store_id', 'principal_id', 'owner_id', 'storeId', 'principalId', 'owner'].includes(field)) throw new SecurityError(400, 'invalid_request');
      const resource = references[field];
      if (resource && typeof value === 'string') await runtime.repository.assertOwned(identity, resource, value);
    }
  }
}
