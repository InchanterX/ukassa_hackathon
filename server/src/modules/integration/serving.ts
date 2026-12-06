import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { PrepareOutput } from '../../generated/store-tools.js';
import type { OrderContext } from '../../platform/persistence/ports.js';
import type { SecurityRuntime } from '../../platform/security/runtime.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { readState } from '../sessions/state.js';
import { canonicalPlan, sha256 } from '../plan/index.js';
import { compile } from '../executor/runtime.js';
import { ExecutorError, type ExecutorConfig } from '../executor/index.js';
import { BROWSER_INPUT_STEP, type CartOrigin } from '../executor/policy.js';
import { buyerTools, executionError, type BuyerTool, type StoreTools, type BoundStoreTools } from '../executor/service.js';
import type { IntegrationService } from './service.js';

type TrustedExecution = Pick<ExecutorConfig, 'authHeaders' | 'replay' | 'limits'>;
const schema = JSON.parse(readFileSync(new URL('../../../../contracts/store-tools.schema.json', import.meta.url), 'utf8'));
const types = ['Search', 'Product', 'Prepare', 'Order', 'Cancel'];
const tools: Tool[] = buyerTools.map((name, i) => ({ name,
  inputSchema: { ...schema.$defs[`${types[i]}Input`], $defs: schema.$defs },
  outputSchema: { ...schema.$defs[`${types[i]}Output`], $defs: schema.$defs },
}));
const id = { type: 'string', minLength: 1 };
// Fulfillment semantics are validated by the executor's authoritative tool schema.
const prepareRequest = compile({ type: 'object', additionalProperties: false,
  required: ['cart_id', 'cart_revision', 'operation_key', 'fulfillment'], properties: {
    cart_id: id, cart_revision: { type: 'integer', minimum: 0 }, operation_key: id, local_order_id: id,
    fulfillment: { ...schema.$defs.Fulfillment, $defs: schema.$defs },
  } });
const cancelRequest = compile({ type: 'object', additionalProperties: false, required: ['operation_key', 'reason'], properties: { operation_key: id, reason: id } });

/** Integration owns version/health selection; the executor still owns validation,
 * durable idempotency, orders policy and HTTP. Never select a binding from tool args.
 */
function dynamicTools(service: IntegrationService, security: SecurityRuntime, trusted: TrustedExecution): StoreTools {
  const pool = service.repository.pool;
  const bind = (request: FastifyRequest, machine: boolean, cart?: CartOrigin): BoundStoreTools => {
    const identity = structuredClone(machine ? security.machine(request) : security.guest(request));
    const principal: OrderContext = { kind: 'owner', storeId: identity.storeId, principalId: identity.principalId };
    return Object.freeze({ async execute(tool: BuyerTool, input: unknown, signal?: AbortSignal) {
      if (!buyerTools.includes(tool)) throw new ExecutorError('unsupported_capability');
      await security.repository.liveGuest(pool, identity);
      const args = input as Record<string, unknown> | null;
      let versionId: string | undefined;
      if (args && typeof args.operation_key === 'string' && ['prepare_order', 'cancel_order'].includes(tool)) {
        const prior = (await pool.query(`SELECT i.integration_version_id FROM operation_intents i
          JOIN logical_orders o ON (o.store_id,o.id)=(i.store_id,i.logical_order_id)
          WHERE i.store_id=$1 AND o.principal_id=$2 AND i.tool=$3 AND i.operation_key=$4
          AND ($5::text IS NULL OR i.logical_order_id=$5) LIMIT 2`,
        [identity.storeId, identity.principalId, tool, args.operation_key, typeof args.local_order_id === 'string' ? args.local_order_id : null])).rows;
        if (prior.length > 1) throw new ExecutorError('state_conflict');
        versionId = prior[0]?.integration_version_id;
      }
      if (!versionId && args && (typeof args.local_order_id === 'string' || typeof args.external_order_id === 'string')) {
        const versions = (await pool.query(`SELECT DISTINCT v.integration_version_id FROM logical_orders o
          JOIN order_versions v ON (v.store_id,v.logical_order_id)=(o.store_id,o.id)
          WHERE o.store_id=$1 AND o.principal_id=$2
          AND ($3::text IS NULL OR o.id=$3 AND v.id=o.current_version_id)
          AND ($4::text IS NULL OR v.external_order_id=$4) LIMIT 2`,
        [identity.storeId, identity.principalId, typeof args.local_order_id === 'string' ? args.local_order_id : null,
          typeof args.external_order_id === 'string' ? args.external_order_id : null])).rows;
        if (versions.length > 1) throw new ExecutorError('state_conflict');
        versionId = versions[0]?.integration_version_id;
      }
      return service.execute(versionId, tool, input, principal, trusted, signal, cart);
    } });
  };
  return Object.freeze({
    forAgent: (request: FastifyRequest) => bind(request, false),
    forBrowser: (request: FastifyRequest, cart: CartOrigin) => bind(request, false, structuredClone(cart)),
    forMachine: (request: FastifyRequest) => bind(request, true),
  });
}

/** The mounted executor routes close over their original binding. Fastify's public
 * preHandler short-circuit gives them a dynamic integration adapter without editing
 * executor-owned paths. Shared security hooks run first. The official SDK owns transport negotiation,
 * schemas and JSON-RPC envelopes for initialize/list/call.
 */
export function installServing(app: FastifyInstance, service: IntegrationService, security: SecurityRuntime, trusted: TrustedExecution, requestedTtlSeconds: number): void {
  if (!app.hasDecorator('storeTools')) return;
  const store = dynamicTools(service, security, trusted);
  app.storeTools = store;
  const pool = service.repository.pool;
  const prepare = async (request: FastifyRequest) => {
    const identity = security.guest(request), body = request.body as any;
    if (!prepareRequest(request.body)) throw new ExecutorError('invalid_request');
    const requestFingerprint = sha256(canonicalPlan(body));
    const prior = (await pool.query(`SELECT s.result FROM operation_intents i
      JOIN logical_orders o ON (o.store_id,o.id)=(i.store_id,i.logical_order_id)
      JOIN operation_steps s ON s.intent_id=i.id AND s.step_id=$1 AND s.status='completed'
      WHERE i.store_id=$2 AND i.tool='prepare_order' AND i.operation_key=$3 AND o.principal_id=$4 LIMIT 2`,
    [BROWSER_INPUT_STEP, identity.storeId, body.operation_key, identity.principalId])).rows;
    if (prior.length > 1) throw new ExecutorError('state_conflict');
    if (prior.length) {
      const original = prior[0].result as { input: unknown; cart: CartOrigin };
      if (original.cart.requestFingerprint !== requestFingerprint) throw new ExecutorError('idempotency_conflict');
      return store.forBrowser(request, original.cart).execute('prepare_order', original.input) as Promise<PrepareOutput>;
    }
    await security.repository.assertOwned(identity, 'cart', body.cart_id);
    const cart = (await pool.query(`SELECT items,revision,conversation_id FROM carts
      WHERE id=$1 AND store_id=$2 AND principal_id=$3`, [body.cart_id, identity.storeId, identity.principalId])).rows[0];
    if (!cart || cart.revision !== String(body.cart_revision)) throw new ExecutorError('stale_version');
    if (!Array.isArray(cart.items) || !cart.items.length || cart.items.length > 100) throw new ExecutorError('invalid_request');
    const items = [];
    for (const item of cart.items) {
      const selected = (await pool.query(`SELECT product_id,variant_id FROM selected_snapshots
        WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND conversation_id=$4`,
      [item.selected_snapshot_id, identity.storeId, identity.principalId, cart.conversation_id])).rows[0];
      if (!selected || selected.product_id !== item.product_id || (selected.variant_id ?? undefined) !== item.variant_id) throw new ExecutorError('state_conflict');
      items.push({ product_id: item.product_id, ...(item.variant_id === undefined ? {} : { variant_id: item.variant_id }), quantity: item.quantity });
    }
    return store.forBrowser(request, { cartId: body.cart_id, revision: String(body.cart_revision), requestFingerprint }).execute('prepare_order', {
      ...(body.local_order_id === undefined ? {} : { local_order_id: body.local_order_id }), operation_key: body.operation_key,
      items, fulfillment: body.fulfillment, requested_ttl_seconds: requestedTtlSeconds,
    }) as Promise<PrepareOutput>;
  };
  app.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url;
    if (route === '/mcp') {
      const bound = store.forMachine(request);
      const sdk = new Server({ name: 'ukassa-store', version: '1.0.0' }, { capabilities: { tools: {} } });
      sdk.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: structuredClone(tools) }));
      sdk.setRequestHandler(CallToolRequestSchema, async call => {
        try {
          const value = await bound.execute(call.params.name as BuyerTool, call.params.arguments ?? {});
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ExecutorError('upstream_invalid');
          return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(executionError(error, request.id).body) }] };
        }
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.hijack();
      reply.raw.once('close', () => { void transport.close(); void sdk.close(); });
      await sdk.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
      return reply;
    }
    if (request.method !== 'POST' || !['/api/orders/prepare', '/api/orders/:order_id/cancel'].includes(route ?? '')) return;
    try {
      if (route === '/api/orders/prepare') {
        const result = await prepare(request);
        return reply.code(201).send({ id: result.local_order_id, logical_order_id: result.logical_order_id,
          version_id: result.version_id, current_version_id: result.version_id, paid_version_id: null,
          status: 'awaiting_confirmation', consent: 'none', refunds: [], snapshot: result });
      }
      const identity = security.guest(request), body = request.body as any;
      if (!cancelRequest(request.body)) throw new ExecutorError('invalid_request');
      const orderId = (request.params as { order_id: string }).order_id;
      await security.repository.assertOwned(identity, 'order', orderId);
      const version = (await pool.query(`SELECT v.external_order_id FROM logical_orders o
        JOIN order_versions v ON (v.logical_order_id,v.id)=(o.id,o.current_version_id)
        WHERE o.id=$1 AND o.store_id=$2 AND o.principal_id=$3`, [orderId, identity.storeId, identity.principalId])).rows[0];
      if (!version) throw new SecurityError(404, 'not_found');
      await store.forAgent(request).execute('cancel_order', { ...body, external_order_id: version.external_order_id });
      const state = await readState(security.repository, identity, security.dialogueSeconds, security.checkoutReadiness);
      const order = state.orders.find(order => order.id === orderId);
      if (!order) throw new SecurityError(404, 'not_found');
      return reply.send(order);
    } catch (error) {
      const safe = executionError(error, request.id);
      return reply.code(safe.status).send(safe.body);
    }
  });
}
