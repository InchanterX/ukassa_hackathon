import { Ajv2020 } from 'ajv/dist/2020.js';
import { expect, it, vi } from 'vitest';
import { InvalidPlan, validatePlan, withValidatedPlan } from './index.js';
import { copy, fixture, obj, str } from './test-fixtures.js';

const finiteFaults = {
  'const and enum': { type: 'string', const: 'a', enum: ['b'] },
  'const and type': { type: 'integer', const: 'a' },
  'enum and type': { type: 'integer', enum: ['a'] },
  'const and length': { type: 'string', const: 'a', minLength: 2 },
  'enum and maximum length': { type: 'string', enum: ['a'], maxLength: 0 },
  'const and numeric bound': { type: 'integer', const: 1, minimum: 2 },
  'const and exclusive bound': { type: 'integer', const: 1, exclusiveMaximum: 1 },
  'const and fixed pattern': { type: 'string', const: 'a', pattern: '^[A-Z]{3}$' },
  'const and Unicode length': { type: 'string', const: '😀', minLength: 2 },
};
for (const placement of ['parameter', 'body', 'response', 'default']) for (const [name, schema] of Object.entries(finiteFaults)) {
  it(`rejects contradictory ${name} in ${placement} with no HTTP effects`, () => {
    const f = fixture(); f.event();
    const value = 'const' in schema ? schema.const : schema.enum![0];
    // Independent JSON Schema evaluation establishes that the finite domain
    // is empty; it is never evidence for accepting this candidate.
    expect(new Ajv2020({ strict: false }).compile(schema)(value)).toBe(false);
    if (placement === 'parameter') {
      f.api.paths['/products/{id}'].get.parameters[0].schema = copy(schema);
      f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value };
    } else if (placement === 'body') {
      const body = f.api.paths['/events'].post.requestBody.content['application/json'];
      body.schema = obj({ key: str, bad: copy(schema) });
      f.context.operationPolicy.event.idempotency = [{ location: 'body', field: 'key', evidence: 'synthetic-replay' }];
      const step = f.plan.operations.deliver_event.steps[0];
      step.idempotency = { location: 'body', field: 'key', value: { source: 'context', name: 'operation_key' } };
      step.request = { headers: { 'Idempotency-Key': { source: 'context', name: 'operation_key' } }, body: { source: 'object', fields: { bad: { source: 'literal', value } } } };
    } else {
      const responses = f.api.paths['/events'].post.responses;
      if (placement === 'default') responses.default = copy(responses['200']);
      const response = responses[placement === 'default' ? 'default' : '200'];
      // Even an unused required field makes this whole documented response
      // impossible. Valid mapped acknowledgements cannot hide that fact.
      const responseSchema = response.content['application/json'].schema;
      responseSchema.properties.bad = copy(schema);
      responseSchema.required.push('bad');
    }
    f.refresh();
    const http = vi.fn();
    expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
    expect(http).toHaveBeenCalledTimes(0);
    const report = validatePlan(JSON.stringify(f.plan), f.context);
    expect(report.diagnostics).toContainEqual(expect.objectContaining({
      field: expect.stringMatching(/^\/operations\/(get_product|deliver_event)\//),
      message: expect.stringMatching(/finite|Impossible|Incompatible/),
    }));
    expect(Object.values(report.capabilities).every(cap => !cap.enabled)).toBe(true);
  });
}

for (const schema of [
  { type: 'string', const: 'a', enum: ['a', 'b'], minLength: 1, maxLength: 1 },
  { type: 'string', enum: ['a', 1], minLength: 1 },
  { type: 'integer', const: 2, enum: [1, 2], minimum: 1, exclusiveMaximum: 3 },
  { type: 'string', const: 'RUB', enum: ['RUB', 'USD'], pattern: '^[A-Z]{3}$' },
  { type: 'string', const: '😀', minLength: 1, maxLength: 1 },
  { type: 'boolean', const: false, enum: [false, true], minimum: 2, minLength: 3 },
  { type: 'null', const: null, enum: [null, 'a'], minimum: 2, minLength: 3 },
  { type: 'string', allOf: [{ const: 'a', enum: ['a', 'b'] }, { enum: ['a'] }] },
]) it(`accepts compatible finite siblings ${JSON.stringify(schema)}`, () => {
  const f = fixture();
  f.api.paths['/products/{id}'].get.parameters[0].schema = schema;
  f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value: 'const' in schema ? schema.const : 'a' };
  f.refresh();
  const http = vi.fn();
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
  withValidatedPlan(JSON.stringify(f.plan), f.context, http);
  expect(http).toHaveBeenCalledTimes(1);
});

for (const placement of ['root', 'allOf', 'nested branch']) it(`retains every conditional ${placement} constraint`, () => {
  const f = fixture(); f.event();
  const ack = f.api.components.schemas.BusinessAck;
  const clause = copy(ack.allOf[0]);
  if (placement === 'nested branch') {
    clause.then = { anyOf: [{ properties: { reservation_status: { const: 'released' } } }] };
    ack.allOf = [clause];
  } else {
    // A sibling anyOf must intersect with the condition, rather than disappear
    // when an allOf clause is recognized as conditional.
    clause.anyOf = [{ properties: { result: { const: 'accepted' } } }];
    if (placement === 'root') { delete ack.allOf; Object.assign(ack, clause); }
    else ack.allOf = [clause];
  }
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  expect(validatePlan(JSON.stringify(f.plan), f.context).capabilities.deliver_event?.enabled).toBe(false);
});

it('preserves compatible constraints on a conditional clause and nested then branches', () => {
  const f = fixture(); f.event();
  const clause = f.api.components.schemas.BusinessAck.allOf[0];
  clause.properties = { result: { type: 'string', const: 'processed', enum: ['processed', 'already_processed'] } };
  clause.then = { allOf: [clause.then] };
  f.refresh();
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
});

it('validates constraints on a discriminator domain before selecting a branch', () => {
  const f = fixture(); f.event();
  f.api.components.schemas.BusinessAck.properties.fulfillment_outcome = { type: 'string', const: 'fulfilled', enum: ['cannot_fulfill'] };
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
});

for (const schema of [
  { type: 'string', const: 'abc', pattern: '^abc$' },
  { type: 'string', const: '2026-12-03T00:00:00Z', format: 'date-time' },
  { type: 'number', const: 2, multipleOf: 2 },
  { type: 'object', const: { a: 1 } },
  { type: 'array', enum: [[1, 2]] },
]) it(`explicitly refuses unsupported finite proof ${JSON.stringify(schema)}`, () => {
  const f = fixture();
  f.api.paths['/products/{id}'].get.parameters[0].schema = schema;
  f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value: 'const' in schema ? schema.const : schema.enum![0] };
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toContainEqual(expect.objectContaining({
    operation: 'get_product', step: 'read', message: expect.stringContaining('Unsupported finite'),
  }));
});

it('intersects source finite siblings before a reviewed enum_map', () => {
  const f = fixture(); f.event();
  f.api.components.schemas.RefundAck.properties.result = { type: 'string', enum: ['done', 'x'], minLength: 4 };
  const mapping = { done: 'processed' };
  f.plan.operations.deliver_event.refund_output = { source: 'object', fields: {
    event_id: { source: 'step', step_id: 'read', path: '/refund/event_id' },
    result: { source: 'transform', kind: 'enum_map', value: { source: 'step', step_id: 'read', path: '/refund/result' }, mapping },
  } };
  f.context.operationPolicy.event.acknowledgements!.refund!.result!.enum_map = copy(mapping);
  f.refresh();
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
  // Neither finite consumer may use const alone for this now-empty domain.
  f.api.components.schemas.RefundAck.properties.result.const = 'x';
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
});

for (const schema of [
  { type: 'string', minLength: 2, maxLength: 1 },
  { type: 'number', minimum: 2, maximum: 1 },
  { type: 'number', minimum: 1, exclusiveMaximum: 1 },
  { type: 'integer', minimum: 0.1, maximum: 0.9 },
  { type: 'integer', exclusiveMinimum: 1, exclusiveMaximum: 2 },
  { type: 'string', pattern: '^[A-Z]{3}$', maxLength: 2 },
  { type: 'object', additionalProperties: false, properties: {}, minProperties: 1 },
]) it(`rejects contradictory nonfinite bounds even in unused response fields ${JSON.stringify(schema)}`, () => {
  const f = fixture(); f.event();
  const response = f.api.paths['/events'].post.responses['200'].content['application/json'].schema;
  response.properties.bad = schema; response.required.push('bad');
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toContainEqual(expect.objectContaining({ message: 'Impossible schema bounds' }));
});

it('does not infer an object type from properties alone', () => {
  const f = fixture();
  delete f.api.components.schemas.ProductOutput.type;
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
});

for (const location of ['items', 'additionalProperties']) it(`checks finite ${location} domains even outside the output projection`, () => {
  const f = fixture(); f.event();
  const response = f.api.paths['/events'].post.responses['200'].content['application/json'].schema;
  const impossible = { type: 'string', const: 'a', enum: ['b'] };
  response.properties.bad = location === 'items'
    ? { type: 'array', minItems: 1, items: impossible }
    : { type: 'object', minProperties: 1, additionalProperties: impossible };
  response.required.push('bad'); f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toContainEqual(expect.objectContaining({ message: 'Impossible finite schema constraints' }));
});

for (const [value, schema] of [
  [{ a: 'x' }, obj({ a: str })],
  [['a', 'b'], { type: 'array', items: str, minItems: 2, maxItems: 2 }],
] as const) it(`still proves a structural literal ${JSON.stringify(value)}`, () => {
  const f = fixture();
  f.api.paths['/products/{id}'].get.parameters[0].schema = copy(schema);
  f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value };
  f.refresh();
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
});

for (const schema of [
  { type: 'string', pattern: '^$', minLength: 1 },
  { type: 'string', format: 'date-time', maxLength: 0 },
  { type: 'number', multipleOf: 3, minimum: 1, maximum: 2 },
  { type: 'array', uniqueItems: true, minItems: 2, items: { const: 'a' } },
]) it(`refuses unsupported nonfinite constraint combinations ${JSON.stringify(schema)}`, () => {
  const f = fixture(); f.event();
  const response = f.api.paths['/events'].post.responses['200'].content['application/json'].schema;
  response.properties.bad = schema; response.required.push('bad'); f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining('Unsupported') }));
});

for (const keyword of ['if', 'then', 'else', 'items']) it(`rejects unsupported false schema at ${keyword} before HTTP`, () => {
  const f = fixture(); f.event();
  if (keyword === 'items') f.api.components.schemas.Product.properties.ingredients = { type: 'array', minItems: 1, items: false };
  else f.api.components.schemas.BusinessAck.allOf[0][keyword] = false;
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toContainEqual(expect.objectContaining({ field: '/sources/openapi', message: 'Unprovable schema' }));
});

for (const kind of ['resource id', 'schema dialect', 'OpenAPI dialect']) it(`refuses unsupported reference semantics from ${kind}`, () => {
  const f = fixture();
  const parameter = f.api.paths['/products/{id}'].get.parameters[0];
  f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value: 'a' };
  if (kind === 'resource id') {
    // Inside this resource #/$defs/id denotes an integer. Resolving against
    // the containing OpenAPI document would incorrectly find a string schema.
    f.api.$defs = { id: str };
    parameter.schema = { $id: 'urn:synthetic:resource', $defs: { id: { type: 'integer' } }, allOf: [{ $ref: '#/$defs/id' }] };
  } else if (kind === 'schema dialect') parameter.schema.$schema = 'http://json-schema.org/draft-04/schema#';
  else f.api.jsonSchemaDialect = 'http://json-schema.org/draft-04/schema#';
  f.refresh();
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toContainEqual(expect.objectContaining({
    field: '/sources/openapi', message: expect.stringMatching(/unsupported|Unsupported/),
  }));
});
