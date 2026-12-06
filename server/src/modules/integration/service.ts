import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Identity } from '../../platform/security/primitives.js';
import { SecurityError } from '../../platform/security/primitives.js';
import type { OrderContext } from '../../platform/persistence/ports.js';
import type { ModelService } from '../model/service.js';
import { canonicalPlan, sha256, validatePlan, type OperationName, type ValidationContext, type ValidationReport } from '../plan/index.js';
import { indexOpenApi } from '../plan/openapi.js';
import { createPostgresExecutor, type ExecutorConfig } from '../executor/index.js';
import type { CartOrigin } from '../executor/policy.js';
import { ExecutorError } from '../executor/errors.js';
import { generatePlan } from './model.js';
import { IntegrationRepository, conflict, type Activation, type Candidate } from './repository.js';
import { destination, fetchSources, parseOpenApi, validateSources, type Sources, type Snapshot } from './sources.js';
export interface ReviewedPolicy extends Pick<ValidationContext, 'operationPolicy' | 'dependencies'> {
  /** Reviewed semantics must be pinned to these exact source bytes. */
  openapi_sha256: string; docs_sha256: string;
}
export interface IntegrationOptions {
  policy(): Promise<ReviewedPolicy>;
  model(): Pick<ModelService, 'execute'>;
  fetch?: typeof fetchSources;
  /** Trusted deployment configuration only, never candidate/model/request data. */
  execution?: Pick<ExecutorConfig, 'authHeaders' | 'replay' | 'limits'>;
}
interface ValidationEvidence extends ValidationReport {
  source: { openapi: string; docs: string; config: Sources }; policy: ReviewedPolicy;
  mappings: { code: string; message: string; step_id: string; field: string; severity: 'warning' }[];
}
export class IntegrationService {
  readonly repository: IntegrationRepository;
  constructor(pool: Pool, storeId: string, private readonly options: IntegrationOptions) {
    this.repository = new IntegrationRepository(pool, storeId);
  }
  async configure(sources: Sources): Promise<Sources> {
    validateSources(sources);
    await this.repository.configure(sources);
    return sources;
  }
  async refresh() {
    const expected = await this.repository.source();
    const snapshot = await (this.options.fetch ?? fetchSources)(expected.config);
    return this.repository.observe(expected, snapshot);
  }
  private context(snapshot: Snapshot, policy: ReviewedPolicy): ValidationContext {
    const matches = policy.openapi_sha256 === sha256(snapshot.openapi) && policy.docs_sha256 === sha256(snapshot.docs);
    return { ...snapshot, operationPolicy: matches ? policy.operationPolicy : {}, dependencies: policy.dependencies };
  }
  async create(owner: Identity, request: { action: 'generate' | 'edit'; base_version_id?: string; plan?: unknown }): Promise<Candidate> {
    if (owner.kind !== 'operator' || owner.storeId !== this.repository.storeId) throw new SecurityError(401, 'unauthenticated');
    if (request.action === 'edit') await this.repository.get(request.base_version_id!);
    const state = await this.refresh();
    const snapshot = { openapi: state.openapi!, docs: state.docs! };
    const policy = await this.options.policy();
    const context = this.context(snapshot, policy);
    const raw = request.action === 'generate' ? await generatePlan(this.options.model(), owner, snapshot,
      { operationPolicy: context.operationPolicy, ...(context.dependencies ? { dependencies: context.dependencies } : {}) }) : request.plan;
    const report = validatePlan(JSON.stringify(raw), context);
    const mappings: ValidationEvidence['mappings'] = [];
    if (report.canonical_plan) {
      try {
        const operations = indexOpenApi(parseOpenApi(snapshot.openapi), () => undefined);
        for (const [name, op] of Object.entries(JSON.parse(report.canonical_plan).operations) as [string, any][]) for (const [i, step] of op.steps.entries()) {
          const route = operations.get(step.operation_id);
          if (route) mappings.push({ code: 'route_mapping', severity: 'warning', step_id: step.id,
            field: `/operations/${name}/steps/${i}/request`,
            message: `${route.method.toUpperCase()} ${route.path} (${route.id}); request fields and step/output references are shown in the plan` });
        }
      } catch { /* Validation diagnostics describe invalid sources. */ }
    }
    const evidence: ValidationEvidence = { ...report, mappings,
      source: { openapi: snapshot.openapi.toString('base64'), docs: snapshot.docs.toString('base64'), config: state.config }, policy };
    let apiVersion: string | undefined;
    try { const version = parseOpenApi(snapshot.openapi).info?.version; if (typeof version === 'string' && version.length) apiVersion = version; } catch { /* Invalid sources remain diagnosable. */ }
    const candidate = await this.repository.save(randomUUID(), state, raw, evidence, sha256(canonicalPlan(policy)), apiVersion);
    return this.report(candidate.version_id);
  }
  async activate(tuple: Activation): Promise<Candidate> {
    // Fetch and revalidate outside SQL; the source revision CAS rejects concurrent config/drift/generation changes.
    const state = await this.refresh();
    const candidate = await this.repository.get(tuple.version_id);
    if (!candidate.plan) throw conflict();
    const policy = await this.options.policy();
    const fresh = validatePlan(JSON.stringify(candidate.plan), this.context({ openapi: state.openapi!, docs: state.docs! }, policy));
    await this.repository.activate(tuple, state, sha256(canonicalPlan(policy)), fresh);
    return this.report(tuple.version_id);
  }
  async reject(id: string): Promise<Candidate> { await this.repository.reject(id); return this.report(id); }
  async report(id: string): Promise<Candidate> {
    const candidate = await this.repository.get(id);
    for (const capability of candidate.capabilities) if (capability.status !== 'healthy') candidate.diagnostics.push({
      code: capability.status, message: `${capability.name}: ${capability.reason ?? capability.status}`,
      field: `/capabilities/${capability.name}`, severity: 'warning',
    });
    if (candidate.plan) {
      // Report routes from the immutable candidate's source, never the currently fetched replacement.
      const validation = await this.repository.validation(id);
      candidate.diagnostics.push(...((validation.report as ValidationEvidence).mappings ?? []));
    }
    return candidate;
  }
  async list() {
    const list = await this.repository.list();
    list.versions = await Promise.all(list.versions.map(v => this.report(v.version_id)));
    return list;
  }
  /** For server adapters: explicit old-version selection preserves order refs. Never choose current for an old order.
   * Sources are observed before every execution; runtime faults suspend only this operation and its dependents.
   */
  async execute(versionId: string | undefined, operation: OperationName, input: unknown, principal: OrderContext,
    trusted: Pick<ExecutorConfig, 'authHeaders' | 'replay' | 'limits'> = {}, signal?: AbortSignal, cart?: CartOrigin): Promise<unknown> {
    if (principal.storeId !== this.repository.storeId) throw new ExecutorError('state_conflict');
    // No HTTP/store effects can use an unobserved binding. Failure to observe fails this call closed.
    await this.refresh();
    const list = await this.repository.list();
    const id = versionId ?? list.active_version_id;
    if (!id) throw new ExecutorError('dependency_unavailable');
    const candidate = await this.repository.get(id);
    const saved = await this.repository.validation(id);
    // Explicit IDs are for retained order bindings, never a bypass of operator confirmation.
    if (!saved.activated_at || candidate.state === 'rejected') throw new ExecutorError('dependency_unavailable');
    if (candidate.capabilities.find(c => c.name === operation)?.status !== 'healthy') throw new ExecutorError('unsupported_capability');
    const source = saved.report as Partial<ValidationEvidence>;
    if (!candidate.plan || !source.source || !source.policy) throw new ExecutorError('dependency_unavailable');
    const snapshot = { openapi: Buffer.from(source.source.openapi, 'base64'), docs: Buffer.from(source.source.docs, 'base64') };
    const config = source.source.config;
    const executor = createPostgresExecutor(JSON.stringify(candidate.plan), this.context(snapshot, source.policy), {
      ...trusted, storeId: this.repository.storeId, integrationVersionId: id, serverUrl: config.store_api_url,
      destinations: { allowlist: config.allowed_api_urls.map(url => destination(url, config.allow_internal_addresses)), timeoutMs: 10000, maxResponseBytes: 2097152, maxRequestBytes: 262144 },
    }, this.repository.pool);
    try { return await executor.execute(operation, input, principal, signal, cart); }
    catch (error) {
      if (error instanceof ExecutorError && ['upstream_invalid', 'invalid_plan'].includes(error.code)) await this.repository.drift(id, [operation]);
      throw error;
    }
  }
}
