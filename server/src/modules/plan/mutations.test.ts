import { expect, it, vi } from 'vitest';
import { InvalidPlan, validatePlan, withValidatedPlan } from './index.js';
import { compositeFixture, copy, original } from './test-fixtures.js';

it('proves both mutations in estimate → reserve, the response ref and capability dependencies', () => {
  const f = compositeFixture();
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.diagnostics).toEqual([]);
  expect(report.valid).toBe(true);
  expect(report.capabilities.prepare_order).toEqual({ enabled: true, reasons: [], depends_on: ['get_product'] });
});
for (const index of [0, 1]) {
  const faults: Record<string, (step: any, f: ReturnType<typeof compositeFixture>) => void> = {
    absent: step => { delete step.idempotency; },
    literal: step => { step.idempotency.value = { source: 'literal', value: 'fixed' }; },
    'model input key': step => { step.idempotency.value = { source: 'input', path: '/operation_key' }; },
    'false request key': step => { step.request.body.fields.request_key = { source: 'literal', value: 'different' }; },
    'unknown binding field': step => { step.idempotency.field = 'invented'; },
    'unknown binding property': step => { step.idempotency.enabled = true; },
    'absent guarantee': (step, f) => { f.context.operationPolicy[step.operation_id].idempotency = []; },
    'unsubstantiated guarantee': (step, f) => { f.context.operationPolicy[step.operation_id].idempotency![0].evidence = ' '; },
    'wrong binding type': (step, f) => { f.api.paths[index === 0 ? '/estimate' : '/reserve'].post.requestBody.content['application/json'].schema.properties.request_key = { type: 'integer' }; f.refresh(); },
    'unknown request field': step => { step.request.body.fields.javascript = { source: 'literal', value: 'ignored?' }; },
  };
  for (const [name, fault] of Object.entries(faults)) it(`mutation ${index + 1}: rejects ${name} before any HTTP`, () => {
    const f = compositeFixture(); fault(f.plan.operations.prepare_order.steps[index], f);
    const http = vi.fn();
    expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
    expect(http).toHaveBeenCalledTimes(0);
    const report = validatePlan(JSON.stringify(f.plan), f.context);
    expect(report.capabilities.prepare_order?.enabled).toBe(false);
    expect(report.diagnostics.some(d => d.operation === 'prepare_order' && d.field.startsWith(`/operations/prepare_order/steps/${index}`))).toBe(true);
  });
}
it('accepts a binding to a real query parameter and rejects a conflicting header spelling', () => {
  const f = compositeFixture(), step = f.plan.operations.prepare_order.steps[0];
  const api = f.api.paths['/estimate'].post;
  delete api.requestBody.content['application/json'].schema.properties.request_key;
  api.requestBody.content['application/json'].schema.required = ['items'];
  api.parameters = [{ name: 'replay', in: 'query', required: true, schema: { type: 'string', minLength: 1 } }];
  step.idempotency = { location: 'query', field: 'replay', value: copy(original) };
  f.context.operationPolicy.calculate_estimate.idempotency = [{ location: 'query', field: 'replay', evidence: 'synthetic-query-replay' }];
  f.refresh();
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
  step.request.query = { replay: { source: 'literal', value: 'decoy' } };
  expect(validatePlan(JSON.stringify(f.plan), f.context).valid).toBe(false);
});
it('suspends capabilities if a dependency is disabled', () => {
  const f = compositeFixture(); f.plan.capabilities.get_product.enabled = false;
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.valid).toBe(false);
  expect(report.capabilities.prepare_order?.enabled).toBe(false);
});
it('enforces a root conditional request schema before HTTP', () => {
  const f = compositeFixture();
  const quote = f.api.paths['/estimate'].post.responses['200'].content['application/json'].schema;
  quote.properties.estimate_id.enum = ['needs_reason'];
  const body = f.api.paths['/reserve'].post.requestBody.content['application/json'].schema;
  body.properties.reason = { type: 'string', minLength: 1 };
  body.if = { properties: { estimate_id: { const: 'needs_reason' } } };
  body.then = { required: ['reason'] };
  f.refresh(); const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).not.toHaveBeenCalled();
});
it('does not weaken intersected string constraints', () => {
  const f = compositeFixture();
  const body = f.api.paths['/reserve'].post.requestBody.content['application/json'].schema;
  body.properties.estimate_id.minLength = 1;
  body.properties.estimate_id.allOf = [{ minLength: 10 }, { minLength: 1 }];
  f.refresh(); const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).not.toHaveBeenCalled();
});
it('cannot pass unknown optional field types through an open response object', () => {
  const f = compositeFixture();
  const quote = f.api.paths['/estimate'].post.responses['200'].content['application/json'].schema;
  quote.additionalProperties = true;
  const body = f.api.paths['/reserve'].post.requestBody.content['application/json'].schema;
  body.properties.payload = { type: 'object', additionalProperties: true, properties: { count: { type: 'integer' } } };
  f.plan.operations.prepare_order.steps[1].request.body.fields.payload = { source: 'step', step_id: 'quote', path: '' };
  f.refresh(); const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).not.toHaveBeenCalled();
});
it('rejects overlapping oneOf request alternatives before HTTP', () => {
  const f = compositeFixture();
  f.api.paths['/reserve'].post.requestBody.content['application/json'].schema.properties.estimate_id = { oneOf: [ { type: 'string', minLength: 1 }, { type: 'string', minLength: 1 } ] };
  f.refresh(); const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).not.toHaveBeenCalled();
});
it('accepts provably exclusive typed oneOf request alternatives', () => {
  const f = compositeFixture();
  f.api.paths['/reserve'].post.requestBody.content['application/json'].schema.properties.estimate_id = { oneOf: [ { type: 'string', minLength: 1 }, { type: 'integer' } ] };
  f.refresh();
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
});
