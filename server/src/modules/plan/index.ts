import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import canonicalize from 'canonicalize';
import { parseJson } from './json.js';
import type { Expr, Step } from '../../generated/integration-plan.js';
import { infer, observed, type ExpressionScope } from './expressions.js';
import { forbiddenHeader, indexOpenApi, type HttpOperation } from './openapi.js';
import { compatible, ProofError, resolve, variants, type Schema } from './schema.js';
import { DEFAULT_LIMITS, InvalidPlan, type Diagnostic, type OperationName, type Plan, type Purpose, type ValidationContext, type ValidationReport } from './types.js';
export * from './types.js';

const contract = (name: string) => JSON.parse(readFileSync(new URL(`../../../../contracts/${name}`, import.meta.url), 'utf8'));
const planSchema = contract('integration-plan.schema.json');
const tools = contract('store-tools.schema.json');
const ajv = new Ajv2020({ strict: false, allErrors: false, validateFormats: true, ownProperties: true });
(formats as unknown as (a: Ajv2020) => void)(ajv);
const shape = ajv.compile<Plan>(planSchema);
const purpose: Record<OperationName, Purpose> = { search_products: 'search', get_product: 'detail', prepare_order: 'prepare', get_order: 'get', cancel_order: 'cancel', deliver_event: 'events', price_history: 'history' };
const inputNames: Record<OperationName, string> = { search_products: 'SearchInput', get_product: 'ProductInput', prepare_order: 'PrepareInput', get_order: 'OrderInput', cancel_order: 'CancelInput', deliver_event: 'BusinessEvent', price_history: 'ProductInput' };
const outputNames: Record<OperationName, string> = { search_products: 'SearchOutput', get_product: 'ProductOutput', prepare_order: 'PrepareOutput', get_order: 'OrderOutput', cancel_order: 'CancelOutput', deliver_event: 'BusinessAck', price_history: 'PriceHistory' };
const names = Object.keys(purpose) as OperationName[];
export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
function assertJson(value: unknown, seen = new Set<object>()): void {
  if (typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value)) throw new ProofError('Invalid Unicode for RFC8785');
  if (typeof value === 'number' && !Number.isFinite(value)) throw new ProofError('Non-finite JSON number');
  if (value === undefined || typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') throw new ProofError('Non-JSON value');
  if (value && typeof value === 'object') {
    if (seen.has(value)) throw new ProofError('Cyclic JSON value');
    seen.add(value);
    for (const [key, child] of Object.entries(value)) { assertJson(key, seen); assertJson(child, seen); }
    seen.delete(value);
  }
}
export function canonicalPlan(plan: unknown): string {
  assertJson(plan);
  const result = (canonicalize as unknown as (v: unknown) => string | undefined)(plan);
  if (result === undefined) throw new ProofError('Plan is not canonicalizable JSON');
  return result;
}
const text = (value: Uint8Array | string) => typeof value === 'string' ? value : new TextDecoder('utf-8', { fatal: true }).decode(value);
const bytes = (value: Uint8Array | string) => typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
function lexicalDepth(raw: string, depth: number, tick: () => void): void {
  let level = 0, quoted = false, escaped = false;
  for (let i = 0; i < raw.length; i++) {
    if (i % 1024 === 0) tick();
    const c = raw[i];
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === '[' || c === '{') { if (++level > depth) throw new ProofError('Document depth limit exceeded'); }
    else if (c === ']' || c === '}') level--;
  }
}
function parse(raw: string, json: boolean, tick: () => void): any {
  if (json || /^[\s]*[\[{]/.test(raw)) return parseJson(raw, tick);
  // YAML support is optional at runtime; a JSON installation has no dev-only decoder dependency.
  let decoder: typeof import('yaml');
  try { decoder = createRequire(import.meta.url)('yaml') as typeof import('yaml'); }
  catch { throw new ProofError('YAML decoder unavailable: provide JSON or retain the pinned yaml runtime package'); }
  const doc = decoder.parseDocument(raw, { uniqueKeys: true, strict: true });
  if (doc.errors.length) throw new ProofError('Invalid document or duplicate keys');
  return doc.toJS({ maxAliasCount: 0 });
}
function objectExpr(fields: Record<string, Expr>): Expr { return { source: 'object', fields }; }
function isOriginal(expr: Expr | undefined): boolean { return expr?.source === 'context' && expr.name === 'operation_key'; }
function binding(step: Step, op: HttpOperation, context: ValidationContext): Step['request'] {
  const request = structuredClone(step.request);
  for (const key of Object.keys(request.headers ?? {})) if (forbiddenHeader(key)) throw new ProofError('Server-owned header mapping forbidden');
  const mutating = op.method !== 'get';
  if (!mutating && step.idempotency) throw new ProofError('Read step cannot declare mutation binding');
  if (!mutating) return request;
  const b = step.idempotency;
  if (!b || !isOriginal(b.value)) throw new ProofError('Every mutation requires original operation_key binding');
  const field = b.location === 'header' ? b.field.toLowerCase() : b.field;
  if (!context.operationPolicy[op.id]?.idempotency?.some(e => e.location === b.location && (b.location === 'header' ? e.field.toLowerCase() : e.field) === field && e.evidence.trim().length)) throw new ProofError('Idempotency guarantee is not demonstrated');
  if (b.location === 'header' && forbiddenHeader(field)) throw new ProofError('Server-owned binding header forbidden');
  if (b.location === 'body') {
    if (!op.body || !Object.hasOwn(op.body.properties ?? {}, field)) throw new ProofError('Unknown idempotency body field');
    if (!request.body) request.body = objectExpr({});
    if (request.body.source !== 'object') throw new ProofError('Body binding requires explicit object mapping');
    const prior = Object.hasOwn(request.body.fields, field) ? request.body.fields[field] : undefined;
    if (prior && !isOriginal(prior)) throw new ProofError('False idempotency request binding');
    Object.defineProperty(request.body.fields, field, { value: b.value, enumerable: true, writable: true, configurable: true });
  } else {
    const target = b.location === 'header' ? op.headerSchema : op.querySchema;
    if (!Object.hasOwn(target.properties, field)) throw new ProofError('Unknown idempotency parameter');
    const key = b.location === 'header' ? 'headers' : 'query';
    const fields = request[key] ?? {};
    const entries = Object.entries(fields).filter(([k]) => (b.location === 'header' ? k.toLowerCase() : k) === field);
    if (entries.length > 1 || entries.some(([, v]) => !isOriginal(v))) throw new ProofError('False idempotency request binding');
    for (const [k] of entries) delete fields[k];
    Object.defineProperty(fields, field, { value: b.value, enumerable: true, writable: true, configurable: true }); request[key] = fields;
  }
  return request;
}
function requests(request: Step['request'], op: HttpOperation, scope: ExpressionScope): void {
  for (const [key, schema] of [['path', op.pathSchema], ['query', op.querySchema], ['headers', op.headerSchema]] as const) {
    let fields = request[key] ?? {};
    if (key === 'headers') {
      const lower = Object.keys(fields).map(k => k.toLowerCase());
      if (new Set(lower).size !== lower.length) throw new ProofError('Duplicate case-insensitive header');
      fields = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.toLowerCase(), v]));
    }
    compatible(infer(objectExpr(fields), scope), schema, scope.tick);
  }
  if (request.body) {
    if (!op.body) throw new ProofError('Undeclared request body');
    compatible(infer(request.body, scope), op.body, scope.tick);
  } else if (op.bodyRequired) throw new ProofError('Missing required request body');
}
function walk(value: any, depth: number, limit: number, tick: () => void, expression: () => void): void {
  tick();
  if (depth > limit) throw new ProofError('Document depth limit exceeded');
  if (value && typeof value === 'object') {
    if (typeof value.source === 'string') expression();
    for (const v of Object.values(value)) walk(v, depth + 1, limit, tick, expression);
  }
}

/** No HTTP, code evaluation, credential access, or mutation occurs during validation. */
export function validatePlan(raw: string | Uint8Array, context: ValidationContext): ValidationReport {
  const diagnostics: Diagnostic[] = [];
  const report: ValidationReport = { valid: false, diagnostics, capabilities: {} };
  let field = '/', operation: string | undefined, step: string | undefined;
  const fail = (code: string, message: string) => diagnostics.push({ code, field, ...(operation ? { operation } : {}), ...(step ? { step } : {}), message });
  try {
    const limits = { ...DEFAULT_LIMITS, ...context.limits };
    if (Object.values(limits).some(n => !Number.isSafeInteger(n) || n < 1)) throw new ProofError('Limits must be positive safe integers');
    const now = context.now ?? (() => performance.now()), start = now();
    let work = 0, expressions = 0;
    const tick = () => { if (++work > 100000 || now() - start >= limits.milliseconds) throw new Error('Validation time/work limit exceeded'); };
    field = '/sources';
    if (bytes(raw) > limits.planBytes || bytes(context.openapi) > limits.sourceBytes || context.docs !== undefined && bytes(context.docs) > limits.sourceBytes) throw new ProofError('Document byte limit exceeded');
    report.openapi_sha256 = sha256(context.openapi);
    if (context.docs !== undefined) report.docs_sha256 = sha256(context.docs);
    const rawText = text(raw), apiText = text(context.openapi);
    lexicalDepth(rawText, limits.depth, tick);
    const plan = parse(rawText, true, tick);
    walk(plan, 0, limits.depth, tick, () => { if (++expressions > limits.expressions) throw new ProofError('Expression count limit exceeded'); });
    field = '/';
    // Even malformed candidates report known capabilities as suspended; no untrusted names/values escape.
    for (const name of names) if (plan?.capabilities && Object.hasOwn(plan.capabilities, name)) {
      report.capabilities[name] = { enabled: false, reasons: ['invalid_plan'], depends_on: [] };
    }
    if (!shape(plan)) {
      for (const error of shape.errors ?? []) {
        const path = error.instancePath || '/';
        const segments = path.split('/');
        const stepId = segments[3] === 'steps' ? plan?.operations?.[segments[2]]?.steps?.[Number(segments[4])]?.id : undefined;
        diagnostics.push({ code: 'invalid_schema', field: path, ...(segments[1] === 'operations' ? { operation: segments[2] } : {}), ...(typeof stepId === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(stepId) ? { step: stepId } : {}), message: `Schema validation failed: ${error.keyword}` });
      }
      return report;
    }
    report.canonical_plan = canonicalPlan(plan); report.plan_digest = sha256(report.canonical_plan);
    field = '/openapi_sha256';
    if (plan.openapi_sha256 !== report.openapi_sha256) throw new ProofError('OpenAPI source checksum mismatch');
    field = '/sources/openapi';
    lexicalDepth(apiText, limits.depth, tick);
    const document = parse(apiText, false, tick);
    walk(document, 0, limits.depth, tick, () => {});
    const ops = indexOpenApi(document, tick);
    const schema = (name: string) => resolve(tools.$defs[name], tools, tick);
    for (const name of names) {
      const cap = plan.capabilities[name], op = plan.operations[name];
      if (cap) report.capabilities[name] = { enabled: false, reasons: [], depends_on: cap.depends_on };
      if (op && !cap || cap?.enabled && !op) { field = `/capabilities/${name}`; fail('invalid_capability', 'Capability and operation do not match'); }
      if (cap) {
        const expected = [...new Set(context.dependencies?.[name] ?? [])].sort();
        if (JSON.stringify([...cap.depends_on].sort()) !== JSON.stringify(expected)) { field = `/capabilities/${name}/depends_on`; fail('invalid_dependency', 'Dependencies differ from trusted operation dependencies'); }
      }
    }
    const visiting = new Set<string>(), visited = new Set<string>();
    const visit = (name: OperationName) => {
      tick(); field = `/capabilities/${name}/depends_on`;
      if (visiting.has(name)) throw new ProofError('Cyclic capability dependency');
      if (visited.has(name)) return;
      visiting.add(name);
      for (const dep of plan.capabilities[name]?.depends_on ?? []) {
        if (!plan.capabilities[dep]) throw new ProofError('Unknown capability dependency');
        if (plan.capabilities[name]?.enabled && !plan.capabilities[dep]?.enabled) fail('invalid_dependency', 'Enabled capability has disabled dependency');
        visit(dep);
      }
      visiting.delete(name); visited.add(name);
    };
    for (const name of names) if (plan.capabilities[name]) visit(name);
    for (const name of names) {
      const operationPlan = plan.operations[name]; if (!operationPlan) continue;
      operation = name; step = undefined; field = `/operations/${name}`;
      try {
        if (operationPlan.steps.length > limits.steps) throw new ProofError('Step count limit exceeded');
        const ids = new Set<string>();
        // Event type is selected only by the caller's persisted event; each path is proven separately.
        for (const eventType of name === 'deliver_event' ? ['payment.succeeded', 'refund.succeeded'] : [undefined]) {
          let input = schema(inputNames[name]);
          if (eventType) {
            input.properties.type = { type: 'string', const: eventType };
            if (eventType === 'refund.succeeded') input.required = [...input.required, 'refund_id'];
            // Conditions have been specialized by trusted event type.
            delete input.allOf;
          }
          let scopes: ExpressionScope[] = [{ input, steps: new Map(), tick }]; ids.clear();
          for (let i = 0; i < operationPlan.steps.length; i++) {
            const s = operationPlan.steps[i]; step = s.id; field = `/operations/${name}/steps/${i}`;
            if (ids.has(s.id)) throw new ProofError('Duplicate step ID'); ids.add(s.id);
            const http = ops.get(s.operation_id);
            if (!http) throw new ProofError('Unknown OpenAPI operation');
            field += '/operation_id';
            if (!context.operationPolicy[http.id]?.purposes.includes(purpose[name])) throw new ProofError('Unsupported or unproven operation purpose');
            if (['search', 'detail', 'get', 'history'].includes(purpose[name]) && http.method !== 'get') throw new ProofError('Read operation contains a mutation');
            field = `/operations/${name}/steps/${i}/idempotency`;
            const request = binding(s, http, context);
            field = `/operations/${name}/steps/${i}/request`;
            for (const scope of scopes) requests(request, http, scope);
            const responses = http.responses.flatMap(r => variants(r, tick));
            if (scopes.length * responses.length > limits.branches) throw new ProofError('Response branch limit exceeded');
            scopes = scopes.flatMap(scope => responses.map(response => ({ ...scope, steps: new Map([...scope.steps, [s.id, response]]) })));
          }
          step = undefined;
          const isRefund = eventType === 'refund.succeeded';
          const output = isRefund ? (operationPlan as Plan['operations']['deliver_event'])!.refund_output : operationPlan.output;
          field = `/operations/${name}/${isRefund ? 'refund_output' : 'output'}`;
          for (const scope of scopes) {
            compatible(infer(output, scope), schema(isRefund ? 'RefundAck' : outputNames[name]), tick);
            if (name === 'deliver_event') {
              const approved = (key: string) => (stepId: string, path: string, mapping?: Record<string, string | number | boolean>) => {
                const source = operationPlan.steps.find(s => s.id === stepId);
                const evidence = source && context.operationPolicy[source.operation_id]?.acknowledgements?.[isRefund ? 'refund' : 'payment'];
                const proof = evidence && (evidence as Record<string, import('./types.js').EventFieldEvidence>)[key];
                return !!proof?.evidence.trim() && proof.path === path && canonicalPlan(mapping ?? null) === canonicalPlan(proof.enum_map ?? null);
              };
              for (const key of isRefund ? ['event_id', 'result'] : ['event_id', 'result', 'fulfillment_outcome', 'reservation_status']) if (!observed(output, '/' + key, scope, approved(key))) throw new ProofError('Acknowledgement field semantics are not demonstrated');
              const result = infer(output, scope);
              const outcomes = result.properties?.fulfillment_outcome;
              if (!isRefund && outcomes && JSON.stringify(outcomes).includes('cannot_fulfill') && !observed(output, '/reason', scope, approved('reason'))) throw new ProofError('Refusal requires an observed reason');
            }
          }
        }
      } catch (error) {
        if (!(error instanceof ProofError)) throw error;
        fail('invalid_semantics', error.message);
      }
    }
    operation = undefined; step = undefined; field = '/'; tick();
    report.valid = diagnostics.length === 0;
    for (const name of names) if (report.capabilities[name]) {
      report.capabilities[name]!.enabled = report.valid && plan.capabilities[name]!.enabled;
      report.capabilities[name]!.reasons = report.valid ? (plan.capabilities[name]!.enabled ? [] : ['disabled']) : ['invalid_plan'];
    }
  } catch (error) {
    fail(error instanceof ProofError ? 'invalid_plan' : 'invalid_document_or_limit', error instanceof ProofError ? error.message : 'Document parsing or validation budget failed');
  }
  return report;
}

/** Gate for consumers: callback is unreachable unless the entire immutable candidate validates. */
export function withValidatedPlan<T>(raw: string | Uint8Array, context: ValidationContext, effect: (plan: Readonly<Plan>, report: ValidationReport) => T): T {
  const report = validatePlan(raw, context);
  if (!report.valid) throw new InvalidPlan(report);
  const plan = JSON.parse(report.canonical_plan!) as Plan;
  const freeze = (value: any): any => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };
  return effect(freeze(plan), report);
}

const ackValidators = Object.fromEntries(['BusinessAck', 'RefundAck'].map(name => [name, ajv.compile({ ...tools.$defs[name], $defs: tools.$defs })]));
/** Executor/worker seam: malformed/mismatched ack never proves delivery or fulfillment. */
export function validateEventAck(event: { event_id: string; type: 'payment.succeeded' | 'refund.succeeded' }, ack: unknown): boolean {
  if (!event || !['payment.succeeded', 'refund.succeeded'].includes(event.type)) return false;
  const validator = ackValidators[event.type === 'payment.succeeded' ? 'BusinessAck' : 'RefundAck'];
  return validator(ack) === true && (ack as { event_id: string }).event_id === event.event_id;
}

/** Pure service module; integration/executor call the named exports. No public routes. */
export default { name: 'plan', async register() {} };
