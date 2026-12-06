import type { ServerModule } from '../../ports.js';
import { installSecurity, protectedHandler, type SecurityOptions } from '../../platform/security/runtime.js';
import { GUEST_COOKIE, SecurityError, setCookie } from '../../platform/security/primitives.js';
import { readState } from './state.js';

export { SessionRepository } from './repository.js';
export { readState } from './state.js';
export function createSessionsModule(options: SecurityOptions = {}): ServerModule {
  return {
    name: 'sessions',
    async register(app, config) {
      const security = installSecurity(app, config, options);
      app.post('/api/session', protectedHandler(async (request, reply) => {
        if (request.body !== undefined && request.body !== null && (typeof request.body !== 'object' || Object.keys(request.body).length)) throw new SecurityError(400, 'invalid_request');
        await security.limit(request, 'session-create');
        const issued = await security.repository.create('guest', security.sessionSeconds, security.dialogueSeconds);
        const state = await readState(security.repository, issued.identity, security.dialogueSeconds, security.checkoutReadiness);
        setCookie(reply, GUEST_COOKIE, issued.token, security.sessionSeconds);
        return reply.code(201).send(state);
      }));
      app.get('/api/session/state', protectedHandler(async request => readState(security.repository, security.guest(request), security.dialogueSeconds, security.checkoutReadiness)));
      app.post('/api/session/logout', protectedHandler(async (request, reply) => {
        await security.repository.revoke(security.guest(request));
        setCookie(reply, GUEST_COOKIE, '', 0);
        return reply.code(204).send();
      }));
      app.post('/api/session/mcp-tokens', protectedHandler(async (request, reply) => {
        if (request.body !== undefined && request.body !== null && (typeof request.body !== 'object' || Object.keys(request.body).length)) throw new SecurityError(400, 'invalid_request');
        return reply.code(201).send(await security.repository.issueMachine(security.guest(request)));
      }));
      // Each replica may run this idempotent cleanup. Financial tables/jobs and
      // expired session/principal links are never removed by retention.
      const cleanup = setInterval(() => { void security.repository.cleanup().catch(() => undefined); }, 60000);
      cleanup.unref();
      app.addHook('onClose', async () => { clearInterval(cleanup); });
    },
  };
}
export default createSessionsModule();
