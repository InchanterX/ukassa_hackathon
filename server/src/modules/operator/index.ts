import argon2 from 'argon2';
import type { ServerModule } from '../../ports.js';
import { installSecurity, protectedHandler, type SecurityOptions } from '../../platform/security/runtime.js';
import { OPERATOR_COOKIE, SecurityError, positiveInteger, setCookie, unauthorized } from '../../platform/security/primitives.js';

export function createOperatorModule(options: SecurityOptions = {}): ServerModule {
  return {
    name: 'operator',
    async register(app, config) {
      const security = installSecurity(app, config, options);
      const env = options.env ?? process.env;
      const loginPerMinute = positiveInteger(env.OPERATOR_LOGIN_REQUESTS_PER_MINUTE, 5);
      const loginBurst = positiveInteger(env.OPERATOR_LOGIN_BURST, 5);
      // Only Argon2id encoded hashes from trusted deployment configuration. No
      // plaintext password, SSO, guest fallback or hash supplied over HTTP.
      if (security.operatorPasswordHash && !/^\$argon2id\$v=19\$/.test(security.operatorPasswordHash)) throw new Error('OPERATOR_PASSWORD_HASH must be Argon2id');
      app.post('/api/operator/login', { schema: { body: {
        type: 'object', additionalProperties: false, required: ['password'],
        properties: { password: { type: 'string', minLength: 1, maxLength: 4096, writeOnly: true } },
      } } }, protectedHandler(async (request, reply) => {
        // Both buckets are distributed. Forwarded IP headers never choose a
        // bucket; the store-wide bucket also bounds distributed password work.
        await security.limiter.consume('operator-login-global', security.storeId, 'operator-login', loginPerMinute, loginBurst);
        await security.limiter.consume('operator-login-ip', security.storeId, request.raw.socket.remoteAddress ?? 'unknown', loginPerMinute, loginBurst);
        if (!security.operatorPasswordHash) throw new SecurityError(503, 'dependency_unavailable');
        const { password } = request.body as { password: string };
        if (!await argon2.verify(security.operatorPasswordHash, password)) throw unauthorized();
        const issued = await security.repository.create('operator', security.operatorSeconds, security.dialogueSeconds);
        setCookie(reply, OPERATOR_COOKIE, issued.token, security.operatorSeconds);
        return { expires_at: issued.identity.expiresAt.toISOString(), role: 'operator' };
      }));
      app.post('/api/operator/logout', protectedHandler(async (request, reply) => {
        await security.repository.revoke(security.operator(request));
        setCookie(reply, OPERATOR_COOKIE, '', 0);
        return reply.code(204).send();
      }));
    },
  };
}
export default createOperatorModule();
