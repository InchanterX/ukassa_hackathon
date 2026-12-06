import { randomUUID } from 'node:crypto';
import { canonicalPlan, sha256, withValidatedPlan } from '../plan/index.js';
import { pointer, resolve } from '../plan/schema.js';
import type { ValidateFunction } from 'ajv';
import { forbiddenHeader, indexOpenApi, type HttpOperation } from '../plan/openapi.js';
import type { Plan, OperationName, ValidationContext } from '../plan/types.js';
import type { Step } from '../../generated/integration-plan.js';
import type { IntentStep, IntentToken, OrderContext, PersistencePort } from '../../platform/persistence/ports.js';
import { ExecutorError } from './errors.js';
import { BoundedHttp, type NetworkPolicy } from './transport.js';
import { Budget, compile, evaluate, parseOpenApi, validateInput, validateOutput, type RuntimeLimits } from './runtime.js';
import type { GuardedIntent, OrdersPolicy, PolicyRequest, CartOrigin } from './policy.js';
import { BROWSER_INPUT_STEP, executionFingerprint } from './policy.js';
import type { Pool } from 'pg';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { PostgresOrdersPolicy } from './orders-policy.js';
export * from './errors.js';
export * from './transport.js';
export * from './policy.js';
export { PostgresOrdersPolicy } from './orders-policy.js';
export type { RuntimeLimits } from './runtime.js';

export interface ReplayProof {
  /** Operator-reviewed contract/behavior evidence; never a model-generated field. */
  evidence: string;
  originalKey: true;
  sameResult: true;
  concurrentSafe: true;
}
export interface ExecutorConfig {
  storeId: string;
  integrationVersionId: string;
  serverUrl: string;
  destinations: NetworkPolicy;
  authHeaders?: Readonly<Record<string, string>>;
  replay?: Readonly<Record<string, ReplayProof>>;
  limits?: Partial<RuntimeLimits>;
}
const digest = (v: unknown) => sha256(canonicalPlan(v));
const tokenOf = (intent: GuardedIntent['intent']): IntentToken => ({ id: intent.id, revision: intent.revision, fence: intent.fence });
function scalar(value: unknown): string {
  if (!['string', 'number', 'boolean'].includes(typeof value)) throw new ExecutorError('invalid_request');
  return String(value);
}
/** A validated immutable plan plus trusted server config, never arbitrary HTTP input. */
export class Executor {
  private readonly config: ExecutorConfig;
  private readonly plan: Readonly<Plan>;
  private readonly operations: Map<string, HttpOperation>;
  private readonly http: BoundedHttp;
  private readonly responses = new Map<string, Map<string, ValidateFunction>>();
  constructor(raw: string | Uint8Array, validation: ValidationContext, config: ExecutorConfig, private readonly persistence: PersistencePort, private readonly orders?: OrdersPolicy) {
    this.config = structuredClone(config);
    this.plan = withValidatedPlan(raw, validation, plan => plan);
    const document = parseOpenApi(validation.openapi);
    this.operations = indexOpenApi(document, () => undefined);
    const deref = (value: any): any => {
      const seen = new Set<string>();
      while (value?.$ref) {
        if (seen.has(value.$ref) || !value.$ref.startsWith('#/')) throw new ExecutorError('invalid_plan');
        seen.add(value.$ref); value = pointer(document, value.$ref.slice(1));
      }
      return value;
    };
    const used = new Set(Object.values(this.plan.operations).flatMap(operation => operation?.steps.map(step => step.operation_id) ?? []));
    for (const http of this.operations.values()) {
      if (!used.has(http.id)) continue;
      const rawOperation = deref(document.paths[http.path][http.method]);
      const responses = new Map<string, ValidateFunction>();
      const defaultCanSucceed = !Object.hasOwn(rawOperation.responses, '2XX') && Object.keys(rawOperation.responses).filter(status => /^2\d\d$/.test(status)).length < 100;
      for (const [status, response] of Object.entries(rawOperation.responses)) {
        if (!/^2\d\d$/.test(status) && status !== '2XX' && !(status === 'default' && defaultCanSucceed)) continue;
        const schema = deref(response)?.content?.['application/json']?.schema;
        if (schema) responses.set(status, compile(resolve(schema, document, () => undefined)));
      }
      this.responses.set(http.id, responses);
    }
    this.http = new BoundedHttp(this.config.destinations);
    const base = new URL(config.serverUrl);
    if (!config.storeId || !config.integrationVersionId || base.username || base.password || base.search || base.hash || !['https:', 'http:'].includes(base.protocol)) throw new ExecutorError('invalid_request');
    const headerNames = Object.keys(config.authHeaders ?? {}).map(k => k.toLowerCase());
    if (new Set(headerNames).size !== headerNames.length) throw new ExecutorError('invalid_request');
    for (const [k, v] of Object.entries(config.authHeaders ?? {})) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) || /[\r\n\u0000]/.test(v) || /^(host|connection|content-length|transfer-encoding|forwarded|x-forwarded-.*)$/i.test(k)) throw new ExecutorError('invalid_request');
    }
    const securityFields = Object.values(document.components?.securitySchemes ?? {}).map(deref).filter((scheme: any) => scheme?.type === 'apiKey');
    for (const operation of Object.values(this.plan.operations)) for (const step of operation?.steps ?? []) {
      for (const scheme of securityFields) {
        const mapping = scheme.in === 'header' ? step.request.headers : scheme.in === 'query' ? step.request.query : undefined;
        if (Object.keys(mapping ?? {}).some(k => scheme.in === 'header' ? k.toLowerCase() === scheme.name.toLowerCase() : k === scheme.name) || step.idempotency && step.idempotency.location === (scheme.in === 'header' ? 'header' : 'query') && step.idempotency.field.toLowerCase() === scheme.name.toLowerCase()) throw new ExecutorError('invalid_plan');
      }
      for (const k of Object.keys(step.request.headers ?? {})) if (headerNames.includes(k.toLowerCase())) throw new ExecutorError('invalid_plan');
      // Suffix semantics are not yet proven by the shared validator. Send the original key exactly.
      if (step.idempotency?.step_suffix) throw new ExecutorError('invalid_plan');
    }
  }
  async execute(operation: OperationName, suppliedInput: unknown, principal: OrderContext, signal?: AbortSignal, suppliedCart?: CartOrigin): Promise<unknown> {
    if (!principal || principal.storeId !== this.config.storeId || !['owner', 'financial-worker'].includes(principal.kind) || principal.kind === 'owner' && !principal.principalId) throw new ExecutorError('state_conflict');
    if (operation === 'deliver_event' && principal.kind !== 'financial-worker') throw new ExecutorError('state_conflict');
    principal = structuredClone(principal);
    const plan = this.plan.operations[operation];
    if (!plan || !this.plan.capabilities[operation]?.enabled) throw new ExecutorError('unsupported_capability');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const budget = new Budget(this.config.limits, controller.signal);
    const timer = setTimeout(abort, budget.limits.milliseconds);
    let guard: GuardedIntent | undefined, token: IntentToken | undefined, request: PolicyRequest | undefined;
    try {
      // Snapshot before awaits so callers cannot change arguments after fingerprinting.
      budget.check(suppliedInput);
      const input = budget.json(canonicalPlan(suppliedInput)) as any;
      const cart = suppliedCart && structuredClone(suppliedCart);
      validateInput(operation, input);
      const mutates = plan.steps.some(s => this.operations.get(s.operation_id)!.method !== 'get');
      // The normalized action owns its state policy even if a reviewed store
      // happens to expose it through GET. HTTP method cannot bypass orders guards.
      const guarded = mutates || ['prepare_order', 'cancel_order', 'deliver_event'].includes(operation);
      request = { operation, input, ...(cart ? { cart } : {}), principal: structuredClone(principal), argsFingerprint: executionFingerprint(input, cart), storeId: this.config.storeId, integrationVersionId: this.config.integrationVersionId };
      let context: Readonly<Record<string, unknown>> = { store_id: this.config.storeId };
      if (guarded) {
        if (!this.orders) throw new ExecutorError('dependency_unavailable');
        guard = structuredClone(await this.orders.prepare(request));
        this.checkGuard(guard, request);
        context = guard.context;
        if (guard.intent.status === 'completed') {
          validateOutput(operation, guard.intent.result, input, context, this.config.integrationVersionId);
          return structuredClone(guard.intent.result);
        }
        if (guard.intent.status === 'failed') throw new ExecutorError('state_conflict');
        // An in-flight duplicate/crash may only recover via proven store replay.
        if (['processing', 'unknown'].includes(guard.intent.status) && plan.steps.some(s => this.operations.get(s.operation_id)!.method !== 'get' && guard!.steps.find(saved => saved.stepId === s.id)?.status !== 'completed' && !this.proven(s))) throw new ExecutorError('operation_unknown');
        const claimed = await this.persistence.fenceIntent(principal, guard.intent.logical_order_id, tokenOf(guard.intent));
        token = tokenOf(claimed);
        guard = { ...guard, intent: claimed };
        if (cart) {
          // Persist the original browser normalization before effects. Replays
          // must not rebuild it from a cart that may have changed after commit.
          const original = guard.steps.find(step => step.stepId === BROWSER_INPUT_STEP);
          if (original && (original.argsFingerprint !== request.argsFingerprint || original.derivedKey !== guard.intent.operation_key || original.status !== 'completed')) throw new ExecutorError('idempotency_conflict');
          if (!original) await this.persistence.saveStep(principal, guard.intent.logical_order_id, token, {
            id: randomUUID(), stepId: BROWSER_INPUT_STEP, derivedKey: guard.intent.operation_key,
            argsFingerprint: request.argsFingerprint, status: 'completed', result: { input, cart },
          });
        }
      } else if (operation === 'get_order') {
        if (!this.orders) throw new ExecutorError('dependency_unavailable');
        context = await this.orders.authorizeRead(request);
      }
      const results = new Map<string, unknown>();
      for (const step of plan.steps) {
        budget.tick();
        const http = this.operations.get(step.operation_id)!;
        const mapped = this.mapRequest(step, http, input, context, results, budget);
        const argsFingerprint = digest(mapped);
        const prior = guard?.steps.find(s => s.stepId === step.id);
        let saved: IntentStep | undefined;
        if (guard) {
          saved = { id: prior?.id ?? randomUUID(), stepId: step.id, derivedKey: guard.intent.operation_key, argsFingerprint, status: 'processing', result: null };
          if (prior && (prior.argsFingerprint !== argsFingerprint || prior.derivedKey !== saved.derivedKey)) throw new ExecutorError('idempotency_conflict');
          if (prior?.status === 'completed') {
            this.checkResponse(http, prior.result, budget);
            results.set(step.id, structuredClone(prior.result)); continue;
          }
          if (prior?.status === 'failed') throw new ExecutorError('state_conflict');
          if (prior && http.method !== 'get' && !this.proven(step)) throw new ExecutorError('operation_unknown');
          // Commits the effect intent and checks order revision/fence BEFORE every send.
          await this.persistence.saveStep(principal, guard.intent.logical_order_id, token!, saved);
        }
        const response = await this.http.request(mapped.url, http.method.toUpperCase(), { ...mapped.headers, ...this.config.authHeaders }, mapped.body, controller.signal);
        if (response.contentType !== 'application/json') throw new ExecutorError('upstream_invalid');
        const value = budget.json(new TextDecoder('utf-8', { fatal: true }).decode(response.body));
        this.checkResponse(http, value, budget, response.status);
        if (guard) {
          // Late/stale responses cannot become reusable step results or mutate orders.
          await this.persistence.saveStep(principal, guard.intent.logical_order_id, token!, { ...saved!, status: 'completed', result: value });
        }
        results.set(step.id, value);
      }
      const expr = operation === 'deliver_event' && input.type === 'refund.succeeded' ? this.plan.operations.deliver_event!.refund_output : plan.output;
      const result = evaluate(expr, input, context, results, budget);
      budget.check(result);
      if (Buffer.byteLength(canonicalPlan(result)) > budget.limits.bytes) throw new ExecutorError('limit_exceeded');
      validateOutput(operation, result, input, context, this.config.integrationVersionId);
      if (guard) {
        budget.tick();
        await this.orders!.complete(request, guard, token!, result);
      }
      return structuredClone(result);
    } catch (error) {
      if (guard && token) {
        // Unknown persists even for malformed replies: a POST may already have taken effect.
        await this.persistence.finishIntent(principal, guard.intent.logical_order_id, token, 'unknown', { code: 'operation_unknown' }).catch(() => undefined);
      }
      if (error instanceof ExecutorError || error instanceof Error && 'code' in error && ['state_conflict', 'stale_version', 'idempotency_conflict', 'not_found'].includes(String(error.code))) throw error;
      throw new ExecutorError('upstream_invalid');
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  private checkGuard(guard: GuardedIntent, request: PolicyRequest): void {
    const i = guard.intent, c = guard.context, input = request.input as any;
    if (!i || !c || typeof c.order_version_id !== 'string' || !c.order_version_id || !Array.isArray(guard.steps)) throw new ExecutorError('state_conflict');
    if (request.operation === 'prepare_order' && !['prepare', 'reprepare'].includes(i.scope) || request.operation === 'cancel_order' && i.scope !== 'cancel') throw new ExecutorError('state_conflict');
    if (!i || !i.mutates || i.store_id !== request.storeId || i.integration_version_id !== request.integrationVersionId || i.tool !== request.operation || i.args_fingerprint !== request.argsFingerprint || !i.operation_key || !i.id || !i.logical_order_id || !i.revision || !i.fence || c.store_id !== i.store_id || c.local_order_id !== i.logical_order_id || c.logical_order_id !== i.logical_order_id || c.operation_key !== i.operation_key || i.order_version_id !== null && c.order_version_id !== i.order_version_id || input.operation_key !== undefined && input.operation_key !== i.operation_key || input.local_order_id !== undefined && input.local_order_id !== i.logical_order_id) throw new ExecutorError('state_conflict');
    if (request.operation === 'deliver_event' && (input.event_id !== i.operation_key || input.logical_order_id !== i.logical_order_id || input.order_version_id !== c.order_version_id)) throw new ExecutorError('state_conflict');
  }
  private proven(step: Step): boolean {
    const proof = this.config.replay?.[step.operation_id];
    return !!proof?.evidence.trim() && proof.originalKey === true && proof.sameResult === true && proof.concurrentSafe === true;
  }
  private checkResponse(http: HttpOperation, value: unknown, budget: Budget, status?: number): void {
    budget.check(value);
    const responses = this.responses.get(http.id)!;
    const schema = status === undefined ? undefined : responses.get(String(status)) ?? responses.get('2XX') ?? responses.get('default');
    if (status !== undefined ? !schema || !schema(value) : !http.responses.some(schema => compile(schema)(value))) throw new ExecutorError('upstream_invalid');
  }
  private mapRequest(step: Step, http: HttpOperation, input: unknown, context: Readonly<Record<string, unknown>>, results: Map<string, unknown>, budget: Budget) {
    const run = (expr: Parameters<typeof evaluate>[0]) => evaluate(expr, input, context, results, budget);
    const fields = (mapping: Record<string, Parameters<typeof evaluate>[0]> = {}) => Object.fromEntries(Object.entries(mapping).map(([k, v]) => [k, run(v)]));
    const path = fields(step.request.path), query = fields(step.request.query), headers = fields(step.request.headers);
    let body = step.request.body ? run(step.request.body) : undefined;
    const binding = step.idempotency;
    if (http.method !== 'get') {
      if (!binding || typeof context.operation_key !== 'string') throw new ExecutorError('invalid_plan');
      if (binding.location === 'body') {
        if (body === undefined) body = {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ExecutorError('invalid_plan');
        body = { ...body, [binding.field]: context.operation_key };
      } else {
        const target = binding.location === 'header' ? headers : query;
        for (const key of Object.keys(target)) if (binding.location === 'header' && key.toLowerCase() === binding.field.toLowerCase()) delete target[key];
        target[binding.location === 'header' ? binding.field.toLowerCase() : binding.field] = context.operation_key;
      }
    }
    for (const key of Object.keys(headers)) if (forbiddenHeader(key) || Object.keys(this.config.authHeaders ?? {}).some(k => k.toLowerCase() === key.toLowerCase())) throw new ExecutorError('invalid_plan');
    const lowerHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    for (const [value, schema] of [[path, http.pathSchema], [query, http.querySchema], [lowerHeaders, http.headerSchema]] as const) if (!compile(schema)(value)) throw new ExecutorError('invalid_request');
    if (body !== undefined && (!http.body || !compile(http.body)(body))) throw new ExecutorError('invalid_request');
    let route = http.path.replace(/\{([^{}]+)\}/g, (_match, key: string) => {
      const value = scalar(path[key]);
      if (value === '.' || value === '..' || /[\\/%\u0000-\u001f]/.test(value)) throw new ExecutorError('invalid_request');
      return encodeURIComponent(value);
    });
    const base = new URL(this.config.serverUrl);
    route = base.pathname.replace(/\/$/, '') + route;
    const url = new URL(base.origin + route);
    if (url.pathname !== route || url.origin !== base.origin) throw new ExecutorError('destination_denied');
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, scalar(value));
    const mappedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      const rendered = scalar(value);
      if (/[\r\n\u0000]/.test(rendered)) throw new ExecutorError('invalid_request');
      mappedHeaders[key] = rendered;
    }
    if (body !== undefined) mappedHeaders['content-type'] = 'application/json';
    return { url: url.href, headers: mappedHeaders, ...(body !== undefined ? { body: canonicalPlan(body) } : {}) };
  }
}

/** Common production entrypoint for browser, agent, MCP and worker adapters.
 * Transport adapters supply authenticated context; they cannot select another policy.
 * Both persistence and policy use the same PostgreSQL pool and order-lock protocol.
 */
export function createPostgresExecutor(raw: string | Uint8Array, validation: ValidationContext, config: ExecutorConfig, pool: Pool): Executor {
  return new Executor(raw, validation, config, new PostgresPersistence(pool), new PostgresOrdersPolicy(pool));
}

export { createExecutorModule } from './entrypoints.js';
export type { ExecutorBindings, BoundStoreTools, StoreTools, BuyerTool } from './service.js';
import { createExecutorModule } from './entrypoints.js';
export default createExecutorModule();
