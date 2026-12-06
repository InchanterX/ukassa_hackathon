import { readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createClient } from 'redis';
import type { FastifyInstance } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { installCorrelation } from './logging.js';
import { DistributedLimiter } from '../security/limiter.js';

/** Both src/platform/runtime and dist/platform/runtime resolve this explicit
 * package path. Production images retain server/db separately from the build. */
export async function migrationNames(moduleUrl = import.meta.url): Promise<string[]> {
  const names = (await readdir(new URL('../../../../server/db/migrations/', moduleUrl)))
    .filter(name => /^\d+[-_][a-zA-Z0-9_-]+\.sql$/.test(name)).sort();
  if (!names.length) throw new Error('Migration files unavailable');
  return names;
}

/** Infrastructure probes never invoke external business integrations. */
export function createRuntimeModule(): ServerModule {
  let check: (() => Promise<void>) | undefined;
  return {
    name: 'infrastructure',
    async register(app, config) {
      if (!config.databaseUrl || !config.redisUrl) throw new Error('Infrastructure configuration unavailable');
      const pool = new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 1000, statement_timeout: 1000, query_timeout: 1000 });
      // pg emits errors for idle connections on dependency loss. These must
      // remove readiness, never crash the process or disclose the database URL.
      const dependencyError = () => {};
      pool.on('error', dependencyError);
      // The service modules share security's pool, rather than the probe pool.
      // Handling only the probe connection would leave a liveness cascade on
      // idle business connections when PostgreSQL restarts.
      const sharedPool = app.hasDecorator('security') ? app.security.repository.pool : undefined;
      sharedPool?.on('error', dependencyError);
      const redis = createClient({ url: config.redisUrl, disableOfflineQueue: true, socket: { connectTimeout: 1000, reconnectStrategy: false } });
      redis.on('error', () => { /* Connection errors can contain credentials. */ });
      const limiter = new DistributedLimiter(redis, 1000);
      const probeId = randomUUID(); // Synthetic bucket; never consumes a shopper's quota.
      const storeId = app.hasDecorator('security') ? app.security.storeId : process.env.STORE_ID ?? 'default';
      let connecting: Promise<unknown> | undefined;
      let probing: Promise<void> | undefined;
      check = async () => {
        probing ??= Promise.allSettled([
          (async () => {
            // A broken/missing schema deployment is unready, but still live.
            const migrations = await migrationNames();
            const result = await pool.query<{ name: string }>('SELECT name FROM schema_migrations WHERE name = ANY($1::text[])', [migrations]);
            if (new Set(result.rows.map(row => row.name)).size !== migrations.length) throw new Error('Schema unavailable');
          })(),
          (async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                (async () => {
                  if (!redis.isReady) {
                    connecting ??= redis.connect().finally(() => { connecting = undefined; });
                    await connecting;
                  }
                  // Exercise the real limiter's Lua/TIME/hash/expiry capability,
                  // with a bounded-TTL synthetic bucket unique to this replica.
                  await limiter.consume('runtime-readiness', storeId, probeId, 60000, 10000);
                })(),
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(() => {
                    // Bound handshake/command stalls too, and allow a fresh
                    // connection after dependency recovery on the next probe.
                    if (redis.isOpen) redis.destroy();
                    reject(new Error('Limiter unavailable'));
                  }, 1000);
                }),
              ]);
            } catch (error) {
              // The limiter has its own deadline, which can reject before the
              // outer probe timer. Discard that connection too: otherwise a
              // stalled command can survive every subsequent readiness check.
              if (redis.isOpen) redis.destroy();
              throw error;
            } finally {
              clearTimeout(timer);
            }
          })(),
        ]).then(results => {
          if (results.some(result => result.status === 'rejected')) throw new Error('Infrastructure unavailable');
        }).finally(() => { probing = undefined; });
        await probing;
      };
      installLifecycle(app);
      installCorrelation(app);
      app.addHook('onClose', async () => {
        await pool.end();
        if (redis.isOpen) redis.destroy();
        sharedPool?.off('error', dependencyError);
      });
    },
    async ready() { if (!check) throw new Error('Infrastructure unavailable'); await check(); },
  };
}

/** Stop claiming before draining HTTP; unfinished work remains fenced by its DB lease. */
export function installLifecycle(app: FastifyInstance): void {
  let stopping = false;
  const raw = Number(process.env.SHUTDOWN_GRACE_MS ?? 25000);
  const grace = Number.isSafeInteger(raw) && raw > 0 ? raw : 25000;
  app.addHook('onRequest', async (request, reply) => {
    // Keep the process-only probe live while the process drains. Readiness and
    // every work route stop accepting work immediately.
    if (stopping && request.routeOptions.url !== '/health/live') return reply.code(503).send({ error: { code: 'shutting_down', message: 'Service unavailable', retryable: true } });
  });
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => { process.exitCode = 1; process.exit(1); }, grace);
    deadline.unref();
    // stop() disables polling synchronously before its first await.
    const worker = app.hasDecorator('outbox') ? app.outbox.stop() : Promise.resolve();
    void worker.catch(() => { process.exitCode = 1; }).then(() => app.close()).then(
      () => clearTimeout(deadline),
      () => { process.exitCode = 1; }, // A failed close still has the hard deadline.
    );
  };
  process.on('SIGTERM', shutdown);
  app.addHook('onClose', async () => { process.off('SIGTERM', shutdown); });
}

export default createRuntimeModule();
