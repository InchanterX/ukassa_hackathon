import Fastify from 'fastify';
import type { AppConfig, ServerModule } from './ports.js';

export async function buildApp(config: AppConfig, modules: ServerModule[] = []) {
  const app = Fastify({ disableRequestLogging: true, logger: { redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers.set-cookie', '*.password', '*.token', '*.secret', '*.apiKey'], censor: '[REDACTED]' } } });
  app.setErrorHandler((error, request, reply) => {
    const statusCode = typeof error === 'object' && error !== null && 'statusCode' in error ? error.statusCode : undefined;
    const status = typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 ? statusCode : 500;
    void reply.code(status).send({ error: { code: status === 500 ? 'internal_error' : 'invalid_request', message: status === 500 ? 'Internal error' : 'Invalid request', request_id: request.id, retryable: false } });
  });
  app.get('/health/live', async () => ({ status: 'live' }));
  app.get('/health/ready', async (_request, reply) => {
    try {
      if (!config.databaseUrl || !config.redisUrl || modules.length === 0 || !modules.some(m => m.name === 'infrastructure' && m.ready)) throw new Error('dependencies unavailable');
      await Promise.all(modules.map(m => m.ready?.()));
      return { status: 'ready' };
    } catch { return reply.code(503).send({ status: 'unavailable' }); }
  });
  for (const module of modules) await module.register(app, config);
  app.setNotFoundHandler((request, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'Not found', request_id: request.id, retryable: false } }));
  return app;
}
