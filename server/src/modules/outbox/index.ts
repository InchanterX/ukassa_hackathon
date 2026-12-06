import pg from 'pg';
import type { ServerModule } from '../../ports.js';
import { credentialHash } from '../../platform/security/primitives.js';
import { createPostgresExecutor, type ExecutorConfig } from '../executor/index.js';
import { mountedBindings } from '../executor/service.js';
import { OutboxRepository } from './repository.js';
import { OutboxWorker, type DeliverEvent, type WorkerOptions } from './worker.js';

export { OutboxRepository, enqueueEvent } from './repository.js';
export type { Delivery, EnqueueInput } from './repository.js';
export { OutboxWorker } from './worker.js';
export type { DeliverEvent, WorkerOptions, DeliveryResult } from './worker.js';

export interface OutboxModuleOptions extends WorkerOptions {
  pool?: pg.Pool; storeId?: string; env?: NodeJS.ProcessEnv; deliver?: DeliverEvent;
  /** Component/manual worker control; production discovery starts each replica. */
  autoStart?: boolean;
}
declare module 'fastify' { interface FastifyInstance { outbox: OutboxWorker } }
const integer = (value: string | undefined, fallback: number) => value === undefined ? fallback : Number(value);

/** No public delivery route. No payment capability gate, guest/session check,
 * Redis read or limiter: retained financial work is independent of checkout.
 */
export function createOutboxModule(options: OutboxModuleOptions = {}): ServerModule {
  return { name: 'outbox', async register(app, config) {
    const env = options.env ?? process.env;
    const shared = app.hasDecorator('security') ? app.security : undefined;
    const pool = options.pool ?? shared?.repository.pool ?? new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 2000, statement_timeout: 5000 });
    if (!options.pool && !shared && !config.databaseUrl) { await pool.end(); throw new Error('DATABASE_URL is required for outbox'); }
    const storeId = options.storeId ?? shared?.storeId ?? env.STORE_ID ?? (env.STORE_URL ? `store-${credentialHash(env.STORE_URL)}` : 'default');
    const bindings = await mountedBindings(env.EXECUTOR_BINDINGS_FILE);
    const trusted: Pick<ExecutorConfig, 'authHeaders' | 'replay' | 'limits'> = bindings?.config ?? {};
    const deliver: DeliverEvent = options.deliver ?? (async (delivery, ctx, signal) => {
      if (app.hasDecorator('integration')) return app.integration.execute(delivery.integrationVersionId, 'deliver_event', delivery.event, ctx, {
        authHeaders: trusted.authHeaders, replay: trusted.replay, limits: trusted.limits,
      }, signal);
      if (!bindings || bindings.config.storeId !== ctx.storeId || bindings.config.integrationVersionId !== delivery.integrationVersionId) throw new Error('Delivery binding unavailable');
      return createPostgresExecutor(bindings.plan, bindings.validation, bindings.config, pool).execute('deliver_event', delivery.event, ctx, signal);
    });
    const worker = new OutboxWorker(new OutboxRepository(pool), { kind: 'financial-worker', storeId }, deliver, {
      batchSize: options.batchSize ?? integer(env.OUTBOX_BATCH_SIZE, 10),
      leaseMs: options.leaseMs ?? integer(env.OUTBOX_LEASE_MS, 60000),
      timeoutMs: options.timeoutMs ?? integer(env.OUTBOX_TIMEOUT_MS, 45000),
      pollMs: options.pollMs ?? integer(env.OUTBOX_POLL_MS, 1000),
      baseDelayMs: options.baseDelayMs ?? integer(env.OUTBOX_BASE_DELAY_MS, 1000),
      capDelayMs: options.capDelayMs ?? integer(env.OUTBOX_CAP_DELAY_MS, 300000),
      ...(options.random ? { random: options.random } : {}),
      onError: options.onError ?? (code => app.log.warn({ code }, 'Outbox polling failed')),
    });
    app.decorate('outbox', worker);
    app.addHook('onClose', async () => {
      await worker.stop();
      if (!options.pool && !shared) await pool.end();
    });
    if (options.autoStart !== false) app.addHook('onReady', async () => { worker.start(); });
  } };
}
export default createOutboxModule();
