import '../executor/index.js';
import type { RouteHandlerMethod } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { installSecurity, type SecurityOptions } from '../../platform/security/runtime.js';
import { positiveInteger } from '../../platform/security/primitives.js';
import { executionError, mountedBindings } from '../executor/service.js';
import { ExecutorError } from '../executor/errors.js';
import { StoreService, type StoreOptions } from './service.js';

export { StoreService } from './service.js';
export { StoreRepository } from './repository.js';
declare module 'fastify' { interface FastifyInstance { store: StoreService } }

export function createStoreModule(options: SecurityOptions & Partial<StoreOptions> = {}): ServerModule {
  return { name: 'store', async register(app, config) {
    const security = installSecurity(app, config, options);
    const env = options.env ?? process.env;
    const execution = options.execution ?? (await mountedBindings(env.EXECUTOR_BINDINGS_FILE))?.config ?? {};
    const resultTtlSeconds = options.resultTtlSeconds ?? positiveInteger(env.STORE_RESULT_TTL_SECONDS, 900);
    if (!Number.isSafeInteger(resultTtlSeconds) || resultTtlSeconds < 1) throw new Error('Invalid result TTL');
    const store = new StoreService(security, () => app.hasDecorator('integration') ? app.integration : undefined, {
      resultTtlSeconds, priceHistoryEnabled: options.priceHistoryEnabled ?? env.FEATURE_PRICE_HISTORY_ENABLED === 'true', execution,
      supportedFilters: options.supportedFilters ?? ['availability', 'available'],
    });
    app.decorate('store', store);
    // Missing orders/executor ports stay unavailable; reads cannot create them.
    const unavailable = () => ({ execute: async () => { throw new ExecutorError('dependency_unavailable'); } });
    const source = app.hasDecorator('storeTools') ? app.storeTools : { forAgent: unavailable, forBrowser: unavailable, forMachine: unavailable };
    const facade = store.wrap(source);
    if (app.hasDecorator('storeTools')) app.storeTools = facade;
    else app.decorate('storeTools', facade);
    const safe = (handler: RouteHandlerMethod): RouteHandlerMethod => async function(request, reply) {
      try { return await handler.call(this, request, reply); }
      catch (error) { const result = executionError(error, request.id); return reply.code(result.status).send(result.body); }
    };
    app.get('/api/results/:result_id', safe(async request => store.result(security.guest(request), (request.params as { result_id: string }).result_id)));
    app.get('/api/results/:result_id/products/:product_id/price-history', safe(async request => {
      const params = request.params as { result_id: string; product_id: string };
      return store.history(security.guest(request), params.result_id, params.product_id);
    }));
  } };
}
export default createStoreModule();
