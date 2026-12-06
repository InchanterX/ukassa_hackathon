import { readFile, stat } from 'node:fs/promises';
import type { FastifyRequest } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { installSecurity, protectedHandler, type SecurityOptions } from '../../platform/security/runtime.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { mountedBindings } from '../executor/service.js';
import { installServing } from './serving.js';
import { compile } from '../executor/runtime.js';
import { IntegrationService, type IntegrationOptions, type ReviewedPolicy } from './service.js';
import type { Sources } from './sources.js';
import type { Activation } from './repository.js';
export { IntegrationService } from './service.js';
export type { ReviewedPolicy, IntegrationOptions } from './service.js';
export type { Candidate, Activation } from './repository.js';
export type { Sources } from './sources.js';
export { IntegrationRepository } from './repository.js';
const url = { type: 'string', format: 'uri', maxLength: 2048 };
const id = { type: 'string', minLength: 1, maxLength: 200 };
const sourcesSchema = compile({ type: 'object', additionalProperties: false,
  required: ['store_api_url', 'openapi_url', 'docs_urls', 'allowed_api_urls', 'allowed_source_urls', 'allow_internal_addresses'],
  properties: { store_api_url: url, openapi_url: url, docs_urls: { type: 'array', maxItems: 8, items: url },
    allowed_api_urls: { type: 'array', minItems: 1, maxItems: 32, items: url }, allowed_source_urls: { type: 'array', minItems: 1, maxItems: 32, items: url }, allow_internal_addresses: { type: 'boolean' } } });
const candidateSchema = compile({ type: 'object', additionalProperties: false, required: ['action'],
  properties: { action: { enum: ['generate', 'edit'] }, base_version_id: id, plan: {} },
  allOf: [{ if: { properties: { action: { const: 'edit' } } }, then: { required: ['base_version_id', 'plan'] } },
    { if: { properties: { action: { const: 'generate' } } }, then: { not: { required: ['plan'] } } }] });
const activationSchema = compile({ type: 'object', additionalProperties: false, required: ['version_id', 'openapi_hash', 'plan_digest'],
  properties: { version_id: id, openapi_hash: { type: 'string', pattern: '^[0-9a-f]{64}$' }, plan_digest: { type: 'string', pattern: '^[0-9a-f]{64}$' } } });
async function mountedPolicy(path: string | undefined): Promise<ReviewedPolicy> {
  if (!path) return { openapi_sha256: '', docs_sha256: '', operationPolicy: {} };
  const maximum = 1048576;
  const info = await stat(path);
  if (!info.isFile() || info.size > maximum) throw new Error('Invalid integration policy');
  const bytes = await readFile(path);
  if (bytes.length > maximum) throw new Error('Invalid integration policy');
  const policy = JSON.parse(bytes.toString('utf8')) as ReviewedPolicy;
  if (!policy.operationPolicy || typeof policy.operationPolicy !== 'object' || !/^[0-9a-f]{64}$/.test(policy.openapi_sha256) || !/^[0-9a-f]{64}$/.test(policy.docs_sha256)) throw new Error('Invalid integration policy');
  return policy;
}
declare module 'fastify' { interface FastifyInstance { integration: IntegrationService } }
export function createIntegrationModule(options: SecurityOptions & Partial<IntegrationOptions> = {}): ServerModule {
  return { name: 'integration', async register(app, config) {
    const security = installSecurity(app, config, options);
    const env = options.env ?? process.env;
    const service = new IntegrationService(security.repository.pool, security.storeId, {
      policy: options.policy ?? (() => mountedPolicy(env.INTEGRATION_POLICY_FILE)),
      model: options.model ?? (() => app.model), fetch: options.fetch,
    });
    await service.repository.install();
    app.decorate('integration', service);
    const execution = options.execution ?? (await mountedBindings(env.EXECUTOR_BINDINGS_FILE))?.config ?? {};
    const ttl = Number(env.RESERVATION_TTL_SECONDS ?? 7200);
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400) throw new Error('Invalid reservation TTL');
    installServing(app, service, security, { authHeaders: execution.authHeaders, replay: execution.replay, limits: execution.limits }, ttl);
    const operator = (request: FastifyRequest) => security.operator(request);
    const body = <T>(request: FastifyRequest, validate: (v: unknown) => boolean): T => {
      operator(request);
      if (!validate(request.body)) throw new SecurityError(400, 'invalid_request');
      return request.body as T;
    };
    const version = (request: FastifyRequest) => {
      operator(request);
      const value = (request.params as { version_id: string }).version_id;
      if (!value || value.length > 200) throw new SecurityError(400, 'invalid_request');
      return value;
    };
    app.put('/api/operator/integration/sources', protectedHandler(async request => service.configure(body<Sources>(request, sourcesSchema))));
    app.get('/api/operator/integration/versions', protectedHandler(async request => { operator(request); return service.list(); }));
    app.get('/api/operator/integration/versions/:version_id', protectedHandler(async request => service.report(version(request))));
    app.post('/api/operator/integration/candidates', { bodyLimit: 262144 }, protectedHandler(async (request, reply) => {
      const input = body<Parameters<IntegrationService['create']>[1]>(request, candidateSchema);
      return reply.code(201).send(await service.create(operator(request), input));
    }));
    app.post('/api/operator/integration/activate', protectedHandler(async request => service.activate(body<Activation>(request, activationSchema))));
    app.post('/api/operator/integration/versions/:version_id/reject', protectedHandler(async request => service.reject(version(request))));
  } };
}
export default createIntegrationModule();
