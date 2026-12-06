import { readFileSync } from 'node:fs';
import { sha256 } from './index.js';
import type { ValidationContext } from './types.js';
export const tools = JSON.parse(readFileSync(new URL('../../../../contracts/store-tools.schema.json', import.meta.url), 'utf8'));
export const copy = <T>(v: T): T => structuredClone(v);
export const obj = (properties: Record<string, any>, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties: JSON.parse(JSON.stringify(properties)), required });
export const str = { type: 'string', minLength: 1 };
export const stepRef = (path = '') => ({ source: 'step', step_id: 'read', path });
export const original = { source: 'context', name: 'operation_key' };
export function fixture() {
  const api: any = JSON.parse(JSON.stringify({ openapi: '3.1.0', info: { title: 'Synthetic store', version: '1' }, paths: {
    '/products/{id}': { get: { operationId: 'detail', parameters: [{ name: 'id', in: 'path', required: true, schema: str }], responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/ProductOutput' } } } } } } },
    '/events': { post: { operationId: 'event', parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: str }], requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/BusinessEvent' } } } }, responses: { '200': { content: { 'application/json': { schema: obj({ payment: { $ref: '#/components/schemas/BusinessAck' }, refund: { $ref: '#/components/schemas/RefundAck' } }) } } } } } },
  }, components: { schemas: copy(tools.$defs) } }));
  // Use OpenAPI-local references, distinct from the normalized schema document.
  const rewrite = (v: any) => { if (!v || typeof v !== 'object') return; for (const [k, item] of Object.entries(v)) { if (k === '$ref') v[k] = (item as string).replace('#/$defs/', '#/components/schemas/'); else rewrite(item); } };
  rewrite(api);
  const plan: any = { schema_version: 1, openapi_sha256: sha256(JSON.stringify(api)), operations: {
    get_product: { steps: [{ id: 'read', operation_id: 'detail', request: { path: { id: { source: 'input', path: '/product_id' } } } }], output: stepRef() },
  }, capabilities: { get_product: { enabled: true, depends_on: [] } } };
  const context: ValidationContext = { openapi: JSON.stringify(api), docs: 'Synthetic reviewed documentation\n', operationPolicy: {
    detail: { purposes: ['detail'] }, event: { purposes: ['events'], idempotency: [{ location: 'header', field: 'Idempotency-Key', evidence: 'synthetic-behavior:test-event-replay' }] },
  } };
  context.operationPolicy.event.acknowledgements = {
    payment: Object.fromEntries(['event_id', 'result', 'fulfillment_outcome', 'reservation_status', 'reason'].map(key => [key, { path: '/payment/' + key, evidence: 'synthetic-reviewed-' + key }])),
    refund: Object.fromEntries(['event_id', 'result'].map(key => [key, { path: '/refund/' + key, evidence: 'synthetic-reviewed-' + key }])),
  };
  const refresh = () => { context.openapi = JSON.stringify(api); plan.openapi_sha256 = sha256(context.openapi); };
  const event = () => {
    plan.operations.deliver_event = { steps: [{ id: 'read', operation_id: 'event', idempotency: { location: 'header', field: 'Idempotency-Key', value: copy(original) }, request: { body: { source: 'input', path: '' } } }], output: stepRef('/payment'), refund_output: stepRef('/refund') };
    plan.capabilities.deliver_event = { enabled: true, depends_on: [] };
  };
  return { api, plan, context, refresh, event };
}

export function compositeFixture() {
  const f = fixture();
  f.api.paths['/estimate'] = { post: { operationId: 'calculate_estimate', requestBody: { required: true, content: { 'application/json': { schema: obj({ request_key: str, items: { $ref: '#/components/schemas/PrepareInput/properties/items' } }) } } }, responses: { '200': { content: { 'application/json': { schema: obj({ estimate_id: str }) } } } } } };
  f.api.paths['/reserve'] = { post: { operationId: 'allocate_estimate', requestBody: { required: true, content: { 'application/json': { schema: obj({ request_key: str, estimate_id: str }) } } }, responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/PrepareOutput' } } } } } } };
  f.context.operationPolicy.calculate_estimate = { purposes: ['prepare'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic-estimate-replay' }] };
  f.context.operationPolicy.allocate_estimate = { purposes: ['prepare'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic-reserve-replay' }] };
  const binding = { location: 'body', field: 'request_key', value: copy(original) };
  f.plan.operations.prepare_order = { steps: [
    { id: 'quote', operation_id: 'calculate_estimate', idempotency: copy(binding), request: { body: { source: 'object', fields: { items: { source: 'input', path: '/items' } } } } },
    { id: 'reserve', operation_id: 'allocate_estimate', idempotency: copy(binding), request: { body: { source: 'object', fields: { estimate_id: { source: 'step', step_id: 'quote', path: '/estimate_id' } } } } },
  ], output: { source: 'step', step_id: 'reserve', path: '' } };
  f.plan.capabilities.prepare_order = { enabled: true, depends_on: ['get_product'] };
  f.context.dependencies = { prepare_order: ['get_product'] };
  f.refresh();
  return f;
}
