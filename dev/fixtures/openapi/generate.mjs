// Rebuild fixture-owned profiles/plans after normative schema changes. Never Live generation.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const normalized = JSON.parse(readFileSync('contracts/store-tools.schema.json', 'utf8')).$defs;
const id = { type: 'string', minLength: 1, maxLength: 256 };
const ref = name => ({ $ref: `#/components/schemas/${name}` });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const array = items => ({ type: 'array', items });
const schemas = JSON.parse(JSON.stringify(normalized).replaceAll('#/$defs/', '#/components/schemas/'));
const context = { logical_order_id: id, version_id: id, operation_key: id };
schemas.PrepareRequest = object({ ...context, items: { ...array(ref('Item')), minItems: 1, maxItems: 100 }, fulfillment: ref('Fulfillment'), requested_ttl_seconds: { type: 'integer', minimum: 1, maximum: 86400 } });
schemas.AllocateRequest = object({ ...context, estimate_key: id });
const quoteFields = { estimate_key: id, ...context, lines: array(ref('Line')), fulfillment: ref('Fulfillment'), delivery_fee: ref('Money'), total: ref('Money'), requested_ttl_seconds: { type: 'integer' }, calculated_at: { type: 'string', format: 'date-time' } };
schemas.Estimate = object(quoteFields);
const { requested_ttl_seconds, ...snapshotFields } = quoteFields;
schemas.StoreOrder = object({ ...snapshotFields, external_order_id: id, local_order_id: id, reservation_id: id,
  reservation_status: { enum: ['active', 'committed', 'released', 'expired'] }, store_status: { enum: ['reserved', 'canceled', 'fulfilled', 'cannot_fulfill'] },
  expires_at: { type: 'string', format: 'date-time' }, prepared_at: { type: 'string', format: 'date-time' }, store_version: id, payment_id: id, checked_at: { type: 'string', format: 'date-time' } },
  [...Object.keys(snapshotFields), 'external_order_id', 'local_order_id', 'reservation_id', 'reservation_status', 'store_status', 'expires_at', 'prepared_at', 'store_version']);
schemas.CancelRequest = object({ external_order_id: id, operation_key: id, reason: id });
schemas.CancelResult = object({ external_order_id: id, canceled: { const: true }, reservation_status: { enum: ['released', 'expired'] } });
schemas.Error = object({ error: id });
const bProduct = structuredClone(schemas.Product);
for (const [from, to] of Object.entries({ product_id: 'sku', name: 'title', ingredients: 'composition', price: 'amount' })) {
  bProduct.properties[to] = bProduct.properties[from]; delete bProduct.properties[from]; bProduct.required = bProduct.required.map(k => k === from ? to : k);
}
schemas.BProduct = bProduct;
const content = schema => ({ 'application/json': { schema } });
const response = (schema, description) => ({ description, content: content(schema) });
const keyParam = { name: 'Idempotency-Key', in: 'header', required: true, schema: id, description: 'Original operation_key, unchanged on BOTH B POSTs. Scoped to role+route. Same body replays saved result; changed body is 409 before a new effect. Event IDs separately deduplicate.' };
function op(operationId, output, input, pathParams = []) {
  return { operationId, ...(input ? { parameters: [...pathParams, keyParam], requestBody: { required: true, content: content(ref(input)) }, 'x-idempotency': { scope: 'role+path', header: 'Idempotency-Key', ...(['PrepareRequest', 'AllocateRequest', 'CancelRequest'].includes(input) ? { original_body_field: 'operation_key' } : {}), immutable_payload: true, durable: true } } : pathParams.length ? { parameters: pathParams } : {}),
    responses: { '200': response(output, 'Synthetic result; validate event context and typed outcomes'), '400': response(ref('Error'), 'Invalid input'), '404': response(ref('Error'), 'Not found/unsupported optional data'), '409': response(ref('Error'), 'Idempotency/context/stock conflict, no new effect'), '503': response(ref('Error'), 'Synthetic outage; retry/reconcile'), },
    ...(input === 'BusinessEvent' ? { description: 'Payment returns BusinessAck; refund returns separate RefundAck. Fault contradictory_ack intentionally violates the success schema; lost_ack drops the connection after durable effect. Neither proves fulfillment.' } : {}) };
}
const param = name => ({ name, in: 'path', required: true, schema: id });
function spec(profile) {
  const a = profile === 'store-a', catalog = a ? '/products' : '/catalog';
  const paths = {
    [catalog]: { get: op(a ? 'searchProducts' : 'browseCatalog', object({ [a ? 'products' : 'items']: array(ref(a ? 'Product' : 'BProduct')) })) },
    [`${catalog}/{id}`]: { get: op(a ? 'getProduct' : 'readCatalogItem', ref('ProductOutput'), undefined, [param('id')]) },
    [`${catalog}/{id}/history`]: { get: op(a ? 'productHistory' : 'catalogHistory', ref('PriceHistory'), undefined, [param('id')]) },
    '/orders/{id}': { get: op(a ? 'getOrder' : 'readAllocation', ref('StoreOrder'), undefined, [param('id')]) },
    '/cancel': { post: op(a ? 'cancelOrder' : 'releaseAllocation', ref('CancelResult'), 'CancelRequest') },
    '/events': { post: op(a ? 'deliverEvent' : 'applyBusinessEvent', { oneOf: [ref('BusinessAck'), ref('RefundAck')] }, 'BusinessEvent') },
  };
  if (a) paths['/prepare'] = { post: op('prepareOrder', ref('StoreOrder'), 'PrepareRequest') };
  else {
    paths['/calculate'] = { post: op('calculate_estimate', ref('Estimate'), 'PrepareRequest') };
    paths['/allocate'] = { post: op('allocate_estimate', ref('StoreOrder'), 'AllocateRequest') };
  }
  return { openapi: '3.1.0', info: { title: `Synthetic internal ${profile}`, version: '1.0.0', description: 'Test-only internal HTTP profile; not a real provider schema or Live evidence. See /docs for clock/fault/barrier/persistence controls.' }, servers: [{ url: `http://${profile}:8080` }], paths, components: { schemas } };
}
const input = path => ({ source: 'input', path });
const contextExpr = name => ({ source: 'context', name });
const literal = value => ({ source: 'literal', value });
const step = (step_id, path) => ({ source: 'step', step_id, path });
const obj = fields => ({ source: 'object', fields });
const binding = { location: 'header', field: 'Idempotency-Key', value: contextExpr('operation_key') };
const postStep = (id, operation_id, body) => ({ id, operation_id, request: { body }, idempotency: binding });
function plan(profile, bytes) {
  const a = profile === 'store-a';
  const prepareBody = obj({ logical_order_id: contextExpr('logical_order_id'), version_id: contextExpr('order_version_id'), operation_key: contextExpr('operation_key'), items: input('/items'), fulfillment: input('/fulfillment'), requested_ttl_seconds: contextExpr('requested_ttl_seconds') });
  const fields = Object.fromEntries(['local_order_id', 'version_id', 'external_order_id', 'lines', 'fulfillment', 'total', 'prepared_at', 'logical_order_id', 'store_version'].map(k => [k, step('reserve', `/${k}`)]));
  fields.integration_version_id = literal(`synthetic-${profile}-v1`);
  fields.reservation = obj({ reservation_id: step('reserve', '/reservation_id'), status: step('reserve', '/reservation_status'), expires_at: step('reserve', '/expires_at') });
  const paymentFields = Object.fromEntries(['event_id', 'result', 'fulfillment_outcome', 'reservation_status', 'reason'].map(k => [k, step('event', `/${k}`)]));
  const ops = {
    search_products: { steps: [{ id: 'search', operation_id: a ? 'searchProducts' : 'browseCatalog', request: {} }], output: obj({ result_id: literal(`synthetic-${profile}-search`), expires_at: literal('2099-01-01T00:00:00Z'), products: a ? step('search', '/products') : { source: 'map', items: step('search', '/items'), max_items: 100, project: obj(Object.fromEntries(['product_id','name','ingredients','price','availability','url','description','image_url','discount','characteristics'].map(k => [k, { source: 'item', path: `/${({product_id:'sku',name:'title',ingredients:'composition',price:'amount'})[k] ?? k}` }]))) } }) },
    get_product: { steps: [{ id: 'detail', operation_id: a ? 'getProduct' : 'readCatalogItem', request: { path: { id: input('/product_id') } } }], output: step('detail', '') },
    prepare_order: { steps: a ? [postStep('reserve', 'prepareOrder', prepareBody)] : [postStep('estimate', 'calculate_estimate', prepareBody), postStep('reserve', 'allocate_estimate', obj({ logical_order_id: contextExpr('logical_order_id'), version_id: contextExpr('order_version_id'), operation_key: contextExpr('operation_key'), estimate_key: step('estimate', '/estimate_key') }))], output: obj(fields) },
    get_order: { steps: [{ id: 'order', operation_id: a ? 'getOrder' : 'readAllocation', request: { path: { id: input('/external_order_id') } } }], output: obj({ ...Object.fromEntries(['external_order_id','store_status','lines','fulfillment','total','checked_at','store_version'].map(k => [k,step('order',`/${k}`)])), reservation: obj({ reservation_id:step('order','/reservation_id'),status:step('order','/reservation_status'),expires_at:step('order','/expires_at') }) }) },
    cancel_order: { steps: [postStep('cancel', a ? 'cancelOrder' : 'releaseAllocation', obj({ external_order_id: input('/external_order_id'), reason: input('/reason'), operation_key: contextExpr('operation_key') }))], output: step('cancel', '') },
    deliver_event: { steps: [postStep('event', a ? 'deliverEvent' : 'applyBusinessEvent', input(''))], output: obj(paymentFields), refund_output: obj({ event_id: step('event', '/event_id'), result: step('event', '/result') }) },
    price_history: { steps: [{ id: 'history', operation_id: a ? 'productHistory' : 'catalogHistory', request: { path: { id: input('/product_id') } } }], output: step('history', '') },
  };
  return { schema_version: 1, openapi_sha256: createHash('sha256').update(bytes).digest('hex'), operations: ops, capabilities: Object.fromEntries(Object.keys(ops).map(k => [k, { enabled: true, depends_on: k === 'prepare_order' ? ['get_product'] : [] }])) };
}
for (const profile of ['store-a', 'store-b']) {
  const bytes = JSON.stringify(spec(profile), null, 2) + '\n';
  writeFileSync(`dev/fixtures/openapi/${profile}.json`, bytes);
  writeFileSync(`dev/fixtures/data/${profile}.plan.json`, JSON.stringify(plan(profile, bytes), null, 2) + '\n');
}
const amount = schemas.Money;
const paymentInput = object({ operation_key: id, attempt_id: id, logical_order_id: id, order_version_id: id, correlation: id, amount, reservation_id: id }, ['operation_key', 'attempt_id', 'logical_order_id', 'order_version_id', 'correlation', 'amount']);
const payment = object({ ...paymentInput.properties, id, status: { enum: ['pending','succeeded'] }, payment_url: { type: 'string', format: 'uri' }, created_at: { type: 'string', format: 'date-time' }, expires_at: { type: 'string', format: 'date-time' }, profile: { const: 'synthetic-internal-only' } }, [...paymentInput.required, 'id', 'status', 'payment_url', 'created_at', 'expires_at', 'profile']);
const refund = object({ id, payment_id: id, correlation: id, amount, status: { const:'succeeded' }, occurred_at: {type:'string',format:'date-time'}, profile: {const:'synthetic-internal-only'} });
writeFileSync('dev/fixtures/openapi/payment-tools.json', JSON.stringify([
  { name: 'synthetic_create_payment', description: 'INTERNAL fixture only. Original operation_key, exact Money, immutable attempt/correlation. Durable replay, changed args conflict; lost reply requires status recovery.', inputSchema: paymentInput, outputSchema: payment },
  { name: 'synthetic_get_payment', description: 'INTERNAL authenticated-status substitute; no real provider guarantee. Unknown/held results are unresolved, never definitely absent.', inputSchema: object({payment_id:id,correlation:id},[]), outputSchema: {type:'object',oneOf:[payment,object({status:{const:'unresolved'},complete:{const:false}})]} },
  { name: 'synthetic_list_refunds', description: 'INTERNAL complete scan of external fixture refunds; no buyer refund creation tool.', inputSchema: object({payment_id:id}), outputSchema: object({refunds:array(refund),complete:{const:true}}) }
], null, 2) + '\n');
