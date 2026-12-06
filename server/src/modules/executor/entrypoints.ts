import { readFileSync } from 'node:fs';
import type { FastifyRequest, RouteHandlerMethod } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { PrepareOutput } from '../../generated/store-tools.js';
import type { components } from '../../generated/browser-api.js';
import { BROWSER_INPUT_STEP, type CartOrigin } from './policy.js';
import type { ServerModule } from '../../ports.js';
import { installSecurity, type SecurityOptions } from '../../platform/security/runtime.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { readState } from '../sessions/state.js';
import { canonicalPlan, sha256 } from '../plan/index.js';
import { compile } from './runtime.js';
import { ExecutorError } from './errors.js';
import { authenticatedTools, buyerTools, executionError, mountedBindings, type ExecutorBindings, type StoreTools, type BuyerTool } from './service.js';

const schema = JSON.parse(readFileSync(new URL('../../../../contracts/store-tools.schema.json', import.meta.url), 'utf8'));
const types = ['Search', 'Product', 'Prepare', 'Order', 'Cancel'];
const tools: Tool[] = buyerTools.map((name, i) => ({ name,
  inputSchema: { ...schema.$defs[`${types[i]}Input`], $defs: schema.$defs },
  outputSchema: { ...schema.$defs[`${types[i]}Output`], $defs: schema.$defs },
}));
const id = { type: 'string', minLength: 1 };
const prepareRequest = compile({ type: 'object', additionalProperties: false, required: ['cart_id', 'cart_revision', 'operation_key', 'fulfillment'], properties: {
  cart_id: id, cart_revision: { type: 'integer', minimum: 0 }, operation_key: id, local_order_id: id, fulfillment: { ...schema.$defs.Fulfillment, $defs: schema.$defs },
} });
const cancelRequest = compile({ type: 'object', additionalProperties: false, required: ['operation_key', 'reason'], properties: { operation_key: id, reason: id } });
export interface ExecutorModuleOptions extends SecurityOptions {
  /** Trusted integration owner or mount; never request/model data. */
  bindings?: ExecutorBindings;
  requestedTtlSeconds?: number;
}
declare module 'fastify' { interface FastifyInstance { storeTools: StoreTools } }
const safely = (handler: RouteHandlerMethod): RouteHandlerMethod => async function(request, reply) {
  try { return await handler.call(this, request, reply); }
  catch (error) { const safe = executionError(error, request.id); return reply.code(safe.status).header('cache-control', 'no-store').send(safe.body); }
};

/** Discovered by the existing root module loader. All public effects use the same
 * authenticated tools and PostgreSQL orders policy; no raw executor HTTP route.
 */
export function createExecutorModule(options: ExecutorModuleOptions = {}): ServerModule {
  return { name: 'executor', async register(app, config) {
    const security = installSecurity(app, config, options);
    const pool = security.repository.pool;
    const bindings = options.bindings ?? await mountedBindings((options.env ?? process.env).EXECUTOR_BINDINGS_FILE);
    const store = authenticatedTools(pool, security, bindings);
    app.decorate('storeTools', store);
    const ttl = options.requestedTtlSeconds ?? Number((options.env ?? process.env).RESERVATION_TTL_SECONDS ?? 7200);
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400) throw new Error('Invalid reservation TTL');

    const orderView = async (request: FastifyRequest, orderId: string) => {
      const identity = security.guest(request);
      await security.repository.assertOwned(identity, 'order', orderId);
      const state = await readState(security.repository, identity, security.dialogueSeconds, security.checkoutReadiness);
      const order = state.orders.find(order => order.id === orderId);
      if (!order) throw new SecurityError(404, 'not_found');
      return order;
    };
    const preparedView = (result: PrepareOutput): components['schemas']['Order'] => ({
      id: result.local_order_id, logical_order_id: result.logical_order_id,
      version_id: result.version_id, current_version_id: result.version_id, paid_version_id: null,
      status: 'awaiting_confirmation', consent: 'none', refunds: [], snapshot: result,
    });
    app.post('/api/orders/prepare', safely(async (request, reply) => {
      const identity = security.guest(request), body = request.body as any;
      if (!prepareRequest(request.body)) throw new ExecutorError('invalid_request');
      const requestFingerprint = sha256(canonicalPlan(body));
      if (bindings) {
        const prior = (await pool.query(`SELECT s.result FROM operation_intents i
          JOIN logical_orders o ON (o.store_id,o.id)=(i.store_id,i.logical_order_id)
          JOIN operation_steps s ON s.intent_id=i.id AND s.step_id=$1 AND s.status='completed'
          WHERE i.store_id=$2 AND i.integration_version_id=$3 AND i.tool='prepare_order' AND i.operation_key=$4 AND o.principal_id=$5`,
        [BROWSER_INPUT_STEP, identity.storeId, bindings.config.integrationVersionId, body.operation_key, identity.principalId])).rows[0];
        if (prior) {
          const original = prior.result as { input: unknown; cart: CartOrigin };
          if (original.cart.requestFingerprint !== requestFingerprint) throw new ExecutorError('idempotency_conflict');
          const result = await store.forBrowser(request, original.cart).execute('prepare_order', original.input) as PrepareOutput;
          return reply.code(201).send(preparedView(result));
        }
      }
      await security.repository.assertOwned(identity, 'cart', body.cart_id);
      const cart = (await pool.query(`SELECT items,revision,conversation_id FROM carts
        WHERE id=$1 AND store_id=$2 AND principal_id=$3`, [body.cart_id, identity.storeId, identity.principalId])).rows[0];
      if (!cart || cart.revision !== String(body.cart_revision)) throw new ExecutorError('stale_version');
      if (!Array.isArray(cart.items) || !cart.items.length || cart.items.length > 100) throw new ExecutorError('invalid_request');
      // Browser cannot submit unverified product IDs/prices in place of its cart.
      const items = [];
      for (const item of cart.items) {
        const selected = (await pool.query(`SELECT product_id,variant_id FROM selected_snapshots
          WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND conversation_id=$4`,
        [item.selected_snapshot_id, identity.storeId, identity.principalId, cart.conversation_id])).rows[0];
        if (!selected || selected.product_id !== item.product_id || (selected.variant_id ?? undefined) !== item.variant_id) throw new ExecutorError('state_conflict');
        items.push({ product_id: item.product_id, ...(item.variant_id === undefined ? {} : { variant_id: item.variant_id }), quantity: item.quantity });
      }
      const result = await store.forBrowser(request, { cartId: body.cart_id, revision: String(body.cart_revision), requestFingerprint }).execute('prepare_order', {
        ...(body.local_order_id === undefined ? {} : { local_order_id: body.local_order_id }),
        operation_key: body.operation_key, items, fulfillment: body.fulfillment, requested_ttl_seconds: ttl,
      }) as PrepareOutput;
      return reply.code(201).send(preparedView(result));
    }));
    app.get('/api/orders/:order_id', safely(async request => orderView(request, (request.params as { order_id: string }).order_id)));
    app.post('/api/orders/:order_id/cancel', safely(async request => {
      const identity = security.guest(request), body = request.body as any;
      if (!cancelRequest(request.body)) throw new ExecutorError('invalid_request');
      const orderId = (request.params as { order_id: string }).order_id;
      await security.repository.assertOwned(identity, 'order', orderId);
      // External ID/integration always come from the owned immutable version.
      const version = (await pool.query(`SELECT v.external_order_id FROM logical_orders o
        JOIN order_versions v ON (v.logical_order_id,v.id)=(o.id,o.current_version_id)
        WHERE o.id=$1 AND o.store_id=$2 AND o.principal_id=$3`, [orderId, identity.storeId, identity.principalId])).rows[0];
      if (!version) throw new SecurityError(404, 'not_found');
      await store.forAgent(request).execute('cancel_order', { ...body, external_order_id: version.external_order_id });
      return orderView(request, orderId);
    }));

    app.all('/mcp', safely(async (request, reply) => {
      const bound = store.forMachine(request);
      // Stateless official SDK transport: every initialize/list/call is freshly
      // authenticated by the shared hooks; no cached transport grants authority.
      const sdk = new Server({ name: 'ukassa-store', version: '1.0.0' }, { capabilities: { tools: {} } });
      sdk.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: structuredClone(tools) }));
      sdk.setRequestHandler(CallToolRequestSchema, async call => {
        try {
          const result = await bound.execute(call.params.name as BuyerTool, call.params.arguments ?? {});
          if (!result || typeof result !== 'object' || Array.isArray(result)) throw new ExecutorError('upstream_invalid');
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(executionError(error, request.id).body) }] };
        }
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.raw.setHeader('cache-control', 'no-store');
      reply.hijack();
      reply.raw.once('close', () => { void transport.close(); void sdk.close(); });
      await sdk.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    }));
  } };
}
