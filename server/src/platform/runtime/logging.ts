import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';

type Correlation = Partial<Record<'request_id' | 'order_id' | 'order_version_id' | 'attempt_id' | 'event_id' | 'integration_version_id', string>>;
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
// IDs are technical metadata. Never stringify arbitrary objects or accept URLs,
// multiline values, dialogue text, provider correlation/key, or session IDs.
const id = (value: unknown): string | undefined => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value) ? value : undefined;
function fields(value: unknown): Correlation {
  const item = record(value);
  const values = {
    order_id: item.logical_order_id ?? item.local_order_id ?? item.order_id ?? item.logicalOrderId,
    order_version_id: item.order_version_id ?? item.version_id ?? item.orderVersionId,
    attempt_id: item.attempt_id ?? item.payment_attempt_id ?? item.attemptId,
    event_id: item.event_id,
    integration_version_id: item.integration_version_id,
  };
  return Object.fromEntries(Object.entries(values).flatMap(([key, value]) => id(value) === undefined ? [] : [[key, value]]));
}
const operations = new Set(['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order', 'deliver_event']);
const orderRoutes = new Set(['/api/orders/prepare', '/api/orders/:order_id', '/api/orders/:order_id/consent', '/api/orders/:order_id/cancel']);
const attemptRoutes = new Set(['/api/orders/:order_id/payment', '/api/payments/:attempt_id']);

/** Runtime observes existing public ports; it never changes their authorization,
 * inputs, return values, financial transactions, retries, or operator reports.
 * Metadata is projected, not redacted after serializing a sensitive payload.
 */
export function installCorrelation(app: FastifyInstance): void {
  const context = new AsyncLocalStorage<{ request_id: string; last?: Correlation }>();
  const wrapped = { integration: false, storeTools: false, paymentProvider: false };
  const emit = (event: string, metadata: Correlation = {}, extra: Record<string, string | number> = {}) => {
    const current = context.getStore();
    // Keep complete projections separate: accumulating individual fields would
    // attach current B's integration to an original A attempt in the same run.
    if (current) current.last = metadata;
    // Telemetry failure cannot turn a completed financial action into a retry.
    try { app.log.info({ ...(current ? { request_id: current.request_id } : {}), ...metadata, ...extra, event }, event); } catch { /* No fallback serialization. */ }
  };
  app.addHook('onRequest', (request, _reply, done) => {
    context.run({ request_id: request.id }, done);
  });
  app.addHook('onResponse', async (request, reply) => {
    emit('http.completed', { ...context.getStore()?.last, request_id: request.id }, { status_code: reply.statusCode });
  });
  app.addHook('preSerialization', async (request, reply, payload) => {
    const route = request.routeOptions.url ?? '';
    if (reply.statusCode >= 200 && reply.statusCode < 300 && (orderRoutes.has(route) || attemptRoutes.has(route))) {
      // Only successful, owner-scoped order/attempt responses. Never inspect
      // session state, dialogue, model output, protected reports or error data.
      const value = record(payload);
      const snapshot = record(value.snapshot);
      const attempt = orderRoutes.has(route) ? record(value.attempt) : value;
      if (orderRoutes.has(route)) emit('http.order.completed', { ...fields(snapshot), ...fields(value) });
      // Current B's integration/version must never be attached to attempt A.
      if (id(attempt.id)) emit('http.attempt.completed', { ...fields(attempt), attempt_id: attempt.id as string });
    }
    return payload;
  });
  // Modules register before runtime, so install wrappers immediately. The
  // onReady fallback keeps this helper usable in focused tests where services
  // are decorated after installCorrelation.
  const wrapServices = () => {
    if (app.hasDecorator('integration') && !wrapped.integration) {
      wrapped.integration = true;
      const service = app.integration;
      const execute = service.execute.bind(service);
      service.execute = async (...args) => {
        const [version, operation, input, principal] = args;
        const workerEvent = operation === 'deliver_event' && principal.kind === 'financial-worker';
        // Financial-worker input is an immutable persisted event. Buyer/model
        // arguments are untrusted and are never logged, even on failure.
        const metadata = workerEvent ? { ...fields(input), ...(id(version) ? { integration_version_id: version } : {}) } : {};
        if (workerEvent) emit('outbox.delivery.started', metadata);
        try {
          const output = await execute(...args);
          if (operations.has(operation)) emit(workerEvent ? 'outbox.delivery.completed' : 'store.completed', {
            ...metadata, ...fields(output), ...(id(version) ? { integration_version_id: version } : {}),
          }, { operation });
          return output;
        } catch (error) {
          if (workerEvent) emit('outbox.delivery.failed', metadata);
          throw error;
        }
      };
    }
    if (app.hasDecorator('storeTools') && !wrapped.storeTools) {
      wrapped.storeTools = true;
      const tools = app.storeTools;
      const wrap = (bound: ReturnType<typeof tools.forAgent>, requestId: string, transport: string): typeof bound => ({
        async execute(...args) {
          return context.run({ request_id: requestId }, async () => {
            const output = await bound.execute(...args);
            if (operations.has(args[0])) emit('tool.completed', fields(output), { operation: args[0], transport });
            return output;
          });
        },
      });
      app.storeTools = {
        forBrowser: (request, cart) => wrap(tools.forBrowser(request, cart), request.id, 'http'),
        forAgent: request => wrap(tools.forAgent(request), request.id, 'http'),
        forMachine: request => wrap(tools.forMachine(request), request.id, 'mcp'),
      };
    }
    if (app.hasDecorator('paymentProvider') && !wrapped.paymentProvider) {
      wrapped.paymentProvider = true;
      const provider = app.paymentProvider;
      for (const method of ['create', 'reconcile'] as const) {
        const execute = provider[method].bind(provider);
        // Both existing adapter methods share the persisted-attempt input.
        const traced = async (attempt: Parameters<typeof execute>[0]) => {
          const event = method === 'create' ? 'payment.create' : 'payment.reconcile';
          // Persisted, server-owned attempt metadata is available before I/O,
          // including when the process loses a reply or the adapter rejects.
          const metadata = fields(attempt);
          emit(`${event}.started`, metadata);
          try {
            const output = await execute(attempt);
            emit(`${event}.completed`, metadata);
            return output;
          } catch (error) {
            emit(`${event}.failed`, metadata);
            throw error;
          }
        };
        // Assignment is split to retain each port's distinct return type.
        if (method === 'create') provider.create = traced as typeof provider.create;
        else provider.reconcile = traced as typeof provider.reconcile;
      }
    }
  };
  wrapServices();
  app.addHook('onReady', async () => { wrapServices(); });
}
