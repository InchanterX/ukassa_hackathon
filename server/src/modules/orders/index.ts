import type { FastifyRequest, RouteHandlerMethod } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { installSecurity, type SecurityOptions } from '../../platform/security/runtime.js';
import { GUEST_COOKIE, readCookie, requireOrigin } from '../../platform/security/primitives.js';
import { compile } from '../executor/runtime.js';
import { executionError } from '../executor/service.js';
import { ExecutorError } from '../executor/errors.js';
import { OrdersError } from './policy.js';
import { OrdersService, type OrdersTools } from './service.js';

export { OrdersService } from './service.js';
export { OrdersRepository } from './repository.js';
export { consentAction, requestPolicy, OrdersError } from './policy.js';
export type { RequestPolicy } from './policy.js';
export type { CartSelection, SavedOrder, UnpreparedVersion } from './repository.js';
declare module 'fastify' { interface FastifyInstance { orders: OrdersService } }
const id = { type: 'string', minLength: 1, maxLength: 200 };
const fulfillment = { type: 'object', additionalProperties: false, required: ['method'], properties: { method: id, details: { type: 'object', additionalProperties: { type: 'string' } } } };
const prepareRequest = compile({ type: 'object', additionalProperties: false, required: ['cart_id', 'cart_revision', 'operation_key', 'fulfillment'], properties: {
  cart_id: id, cart_revision: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, operation_key: id, local_order_id: id, fulfillment,
} });
const consentRequest = compile({ type: 'object', additionalProperties: false, required: ['version_id', 'decision'], properties: { version_id: id, decision: { enum: ['confirm', 'decline'] } } });
const cancelRequest = compile({ type: 'object', additionalProperties: false, required: ['operation_key', 'reason'], properties: { operation_key: id, reason: id } });
const safely = (handler: RouteHandlerMethod): RouteHandlerMethod => async function(request, reply) {
  try { return await handler.call(this, request, reply); }
  catch (error) {
    const safe = executionError(error, request.id);
    if (error instanceof OrdersError) {
      safe.body.error.code = error.code;
      safe.body.error.message = error.reason;
      safe.status = error.code === 'invalid_request' ? 400 : error.code === 'dependency_unavailable' ? 503 : 409;
      safe.body.error.retryable = safe.status === 503;
    }
    return reply.code(safe.status).header('cache-control', 'no-store').send(safe.body);
  }
};
export interface OrdersModuleOptions extends SecurityOptions { requestedTtlSeconds?: number }
export function createOrdersModule(options: OrdersModuleOptions = {}): ServerModule {
  return { name: 'orders', async register(app, config) {
    const security = installSecurity(app, config, options);
    const ttl = options.requestedTtlSeconds ?? Number((options.env ?? process.env).RESERVATION_TTL_SECONDS ?? 7200);
    const orders = new OrdersService(security, { requestedTtlSeconds: ttl });
    await orders.repository.install();
    app.decorate('orders', orders);
    const tools = (request: FastifyRequest): OrdersTools => ({ bind: cart => {
      if (!app.hasDecorator('storeTools')) throw new ExecutorError('dependency_unavailable');
      return cart ? app.storeTools.forBrowser(request, cart) : app.storeTools.forAgent(request);
    } });
    const prepare: RouteHandlerMethod = safely(async (request, reply) => {
      if (!prepareRequest(request.body)) throw new ExecutorError('invalid_request');
      return reply.code(201).send(await orders.prepare(security.guest(request), request.body as any, tools(request)));
    });
    const cancel: RouteHandlerMethod = safely(async (request, reply) => {
      if (!cancelRequest(request.body)) throw new ExecutorError('invalid_request');
      return reply.send(await orders.cancel(security.guest(request), (request.params as { order_id: string }).order_id, request.body as any, tools(request).bind()));
    });
    // Executor and integration register these routes first and their preHandlers
    // close over their own adapters. Use the public preValidation hook to select
    // the orders authority before those handlers, enforcing the SAME origin,
    // credential and distributed limiter requirements explicitly at this boundary.
    // No request/model can select an alternate adapter or security principal.
    const existing = new Set(['/api/orders/prepare', '/api/orders/:order_id/cancel'].filter(url => app.hasRoute({ method: 'POST', url })));
    if (existing.size) app.addHook('preValidation', safely(async (request, reply) => {
      const route = request.routeOptions.url;
      if (request.method !== 'POST' || !existing.has(route ?? '')) return;
      requireOrigin(request, config.publicOrigin);
      request.securityIdentity = await security.repository.authenticate('guest', readCookie(request, GUEST_COOKIE));
      await security.limit(request);
      return (route === '/api/orders/prepare' ? prepare : cancel).call(app, request, reply);
    }));
    if (!existing.has('/api/orders/prepare')) app.post('/api/orders/prepare', prepare);
    if (!existing.has('/api/orders/:order_id/cancel')) app.post('/api/orders/:order_id/cancel', cancel);
    if (!app.hasRoute({ method: 'GET', url: '/api/orders/:order_id' })) app.get('/api/orders/:order_id', safely(async request => orders.view(security.guest(request), (request.params as { order_id: string }).order_id)));
    app.post('/api/orders/:order_id/consent', safely(async request => {
      if (!consentRequest(request.body)) throw new ExecutorError('invalid_request');
      const input = request.body as { version_id: string; decision: 'confirm' | 'decline' };
      return orders.consent(security.guest(request), (request.params as { order_id: string }).order_id, input.version_id, input.decision, tools(request).bind());
    }));
    // Override an existing executor GET before it emits a historical idle card.
    app.addHook('preValidation', safely(async (request, reply) => {
      if (request.method !== 'GET' || request.routeOptions.url !== '/api/orders/:order_id') return;
      request.securityIdentity = await security.repository.authenticate('guest', readCookie(request, GUEST_COOKIE));
      return reply.header('cache-control', 'no-store').send(await orders.view(security.guest(request), (request.params as { order_id: string }).order_id));
    }));
    // Reload and existing executor read routes also expose durable decline/block
    // state, while retaining the shared projection's separate current/paid data.
    app.addHook('preSerialization', async (request, _reply, payload) => {
      const route = request.routeOptions.url;
      if (request.method !== 'GET' || !['/api/session/state', '/api/orders/:order_id'].includes(route ?? '') || !payload || typeof payload !== 'object') return payload;
      if (route === '/api/session/state' && 'orders' in payload && Array.isArray(payload.orders)) return orders.projectState(security.guest(request), payload as any);
      if (route === '/api/orders/:order_id' && 'snapshot' in payload) return (await orders.project(security.guest(request), [payload as any]))[0];
      return payload;
    });
  } };
}
export default createOrdersModule();
