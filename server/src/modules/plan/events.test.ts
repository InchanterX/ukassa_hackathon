import { expect, it, vi } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { InvalidPlan, validateEventAck, validatePlan, withValidatedPlan } from './index.js';
import { copy, fixture, obj, stepRef, str } from './test-fixtures.js';

it('proves EventOperation payment and refund outputs against independent typed schemas', () => {
  const f = fixture(); f.event();
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.diagnostics).toEqual([]);
  expect(report.valid).toBe(true);
});
const defaultFaults = {
  'incomplete payment': { field: 'payment', schema: obj({ event_id: str, result: { enum: ['processed', 'already_processed'] } }) },
  'fulfilled with released reservation': { field: 'payment', schema: obj({ event_id: str, result: { const: 'processed' }, fulfillment_outcome: { const: 'fulfilled' }, reservation_status: { const: 'released' } }) },
  'refusal without reason': { field: 'payment', schema: obj({ event_id: str, result: { const: 'processed' }, fulfillment_outcome: { const: 'cannot_fulfill' }, reservation_status: { const: 'expired' } }) },
  'incomplete refund': { field: 'refund', schema: obj({ event_id: str }) },
  'unknown refund result': { field: 'refund', schema: obj({ event_id: str, result: { const: 'accepted' } }) },
};
for (const referenced of [false, true]) for (const [name, fault] of Object.entries(defaultFaults)) {
  it(`rejects ${name} in ${referenced ? 'referenced' : 'inline'} default success response before HTTP`, () => {
    const f = fixture(); f.event();
    const responses = f.api.paths['/events'].post.responses;
    const fallback = copy(responses['200']);
    fallback.content['application/json'].schema.properties[fault.field] = copy(fault.schema);
    if (referenced) {
      f.api.components.responses = { Fallback: fallback };
      responses.default = { $ref: '#/components/responses/Fallback' };
    } else responses.default = fallback;
    f.refresh();

    // Explicit 200 remains complete. An unlisted success such as 201 uses
    // default, so it must independently prove both normalized acknowledgements.
    const http = vi.fn();
    expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
    expect(http).toHaveBeenCalledTimes(0);
    const report = validatePlan(JSON.stringify(f.plan), f.context);
    expect(report.capabilities.deliver_event?.enabled).toBe(false);
    expect(report.diagnostics).toContainEqual(expect.objectContaining({
      operation: 'deliver_event',
      field: `/operations/deliver_event/${fault.field === 'payment' ? 'output' : 'refund_output'}`,
    }));
  });
}
for (const fallback of [{ description: 'No JSON acknowledgement' }, { content: { 'application/json': {} } }]) {
  it(`rejects applicable default without a JSON schema: ${JSON.stringify(fallback)}`, () => {
    const f = fixture(); f.event();
    f.api.paths['/events'].post.responses.default = fallback;
    f.refresh();
    const http = vi.fn();
    expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
    expect(http).toHaveBeenCalledTimes(0);
    expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toContainEqual(expect.objectContaining({
      field: '/sources/openapi', message: 'Every successful response requires a JSON schema',
    }));
  });
}
for (const defaultOnly of [false, true]) it(`accepts complete default acknowledgements (${defaultOnly ? 'default only' : 'with explicit 200'})`, () => {
  const f = fixture(); f.event();
  const responses = f.api.paths['/events'].post.responses;
  responses.default = copy(responses['200']);
  if (defaultOnly) delete responses['200'];
  f.refresh();
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.diagnostics).toEqual([]);
  expect(report.valid).toBe(true);
  expect(report.capabilities.deliver_event?.enabled).toBe(true);
});
for (const coverage of ['2XX', 'every explicit 2xx']) it(`ignores error-only default when ${coverage} covers all successes`, () => {
  const f = fixture(); f.event();
  const responses = f.api.paths['/events'].post.responses;
  if (coverage === '2XX') responses['2XX'] = copy(responses['200']);
  else {
    for (let status = 201; status <= 299; status++) responses[String(status)] = copy(responses['200']);
    f.context.limits = { branches: 512 };
  }
  responses.default = { description: 'Error responses have no acknowledgement' };
  f.refresh();
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.diagnostics).toEqual([]);
  expect(report.valid).toBe(true);
});
const conditionSiblings = {
  enum: { enum: ['cannot_fulfill'] },
  type: { type: 'integer' },
  minLength: { minLength: 10 },
  maxLength: { maxLength: 0 },
  pattern: { pattern: '^cannot_fulfill$' },
  allOf: { allOf: [{ const: 'cannot_fulfill' }] },
  anyOf: { anyOf: [{ const: 'cannot_fulfill' }] },
  oneOf: { oneOf: [{ const: 'cannot_fulfill' }] },
};
for (const placement of ['root', 'allOf']) for (const [keyword, sibling] of Object.entries(conditionSiblings)) {
  it(`rejects ${placement} condition with const/${keyword} siblings before HTTP`, () => {
    const f = fixture(); f.event();
    const ackSchema = f.api.components.schemas.BusinessAck;
    const clause = ackSchema.allOf[0];
    Object.assign(clause.if.properties.fulfillment_outcome, copy(sibling));
    if (placement === 'root') { delete ackSchema.allOf; Object.assign(ackSchema, clause); }
    f.refresh();

    // The full JSON Schema condition is false, so else permits this invalid
    // state.md combination. Looking only at const would incorrectly prove then.
    const unsafeAck = { event_id: 'paid-A', result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'released', reason: 'release' };
    const sourceAccepts = new Ajv2020({ strict: false }).compile(ackSchema);
    expect(sourceAccepts(unsafeAck)).toBe(true);
    expect(validateEventAck({ type: 'payment.succeeded', event_id: 'paid-A' }, unsafeAck)).toBe(false);

    const http = vi.fn();
    expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
    expect(http).toHaveBeenCalledTimes(0);
    const report = validatePlan(JSON.stringify(f.plan), f.context);
    expect(report.valid).toBe(false);
    expect(report.capabilities.deliver_event?.enabled).toBe(false);
    expect(report.diagnostics).toContainEqual(expect.objectContaining({
      operation: 'deliver_event', step: 'read', field: '/operations/deliver_event/steps/0/request',
      message: expect.stringContaining('Unsupported condition discriminator constraints'),
    }));
  });
}
const faults: Record<string, (f: ReturnType<typeof fixture>) => void> = {
  'missing refund output': f => { delete f.plan.operations.deliver_event.refund_output; },
  'incomplete payment output': f => { f.plan.operations.deliver_event.output = stepRef('/refund'); },
  'payment as refund output': f => { f.plan.operations.deliver_event.refund_output = stepRef('/payment'); },
  'unknown outcome': f => { f.api.components.schemas.BusinessAck.properties.fulfillment_outcome.enum = ['unknown']; f.refresh(); },
  'untyped order_status only': f => { delete f.api.components.schemas.BusinessAck.properties.fulfillment_outcome; f.api.components.schemas.BusinessAck.required = ['event_id', 'result', 'reservation_status']; delete f.api.components.schemas.BusinessAck.allOf; f.refresh(); },
  'unproven combinations': f => { delete f.api.components.schemas.BusinessAck.allOf; f.refresh(); },
  'fulfilled plus released': f => { f.api.components.schemas.BusinessAck.allOf[0].then.properties.reservation_status.const = 'released'; f.refresh(); },
  'cannot fulfill plus active': f => { f.api.components.schemas.BusinessAck.allOf[0].else.properties.reservation_status.enum = ['active']; f.refresh(); },
  'missing refusal reason': f => { delete f.api.components.schemas.BusinessAck.allOf[0].else.required; f.refresh(); },
  'unknown result': f => { f.api.components.schemas.BusinessAck.properties.result.enum.push('accepted'); f.refresh(); },
  'literal outcome fabrication': f => { f.plan.operations.deliver_event.output = { source: 'object', fields: { event_id: stepRef('/payment/event_id'), result: stepRef('/payment/result'), fulfillment_outcome: { source: 'literal', value: 'fulfilled' }, reservation_status: { source: 'literal', value: 'committed' } } }; },
  'undemonstrated mapping': f => { delete f.context.operationPolicy.event.acknowledgements; },
  'wrong mapped semantics': f => { f.context.operationPolicy.event.acknowledgements!.payment!.fulfillment_outcome!.path = '/payment/order_status'; },
  'unreviewed refund mapping': f => { f.context.operationPolicy.event.acknowledgements!.refund!.result!.evidence = ''; },
  'model event echo': f => { f.plan.operations.deliver_event.refund_output = { source: 'object', fields: { event_id: { source: 'input', path: '/event_id' }, result: stepRef('/refund/result') } }; },
};
for (const [name, fault] of Object.entries(faults)) it(`rejects ${name} and suspends the dependent action before HTTP`, () => {
  const f = fixture(); f.event(); fault(f);
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.capabilities.deliver_event?.enabled ?? false).toBe(false);
});
for (const result of ['processed', 'already_processed']) {
  for (const [outcome, reservation, reason] of [['fulfilled', 'committed', undefined], ['cannot_fulfill', 'released', 'out of stock'], ['cannot_fulfill', 'expired', 'reservation expired']]) it(`accepts observed ${result}/${outcome}/${reservation}`, () => {
    const event = { type: 'payment.succeeded' as const, event_id: 'paid-A' };
    const ack = { event_id: 'paid-A', result, fulfillment_outcome: outcome, reservation_status: reservation, ...(reason ? { reason } : {}) };
    expect(validateEventAck(event, ack)).toBe(true);
    expect(validateEventAck({ ...event, event_id: 'other' }, ack)).toBe(false);
  });
}
for (const ack of [null, {}, { event_id: 'paid-A', result: 'processed' }, { event_id: 'paid-A', result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'active' }, { event_id: 'paid-A', result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released' }, { event_id: 'paid-A', result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'expired', reason: '' }]) it(`rejects malformed/unresolved runtime ack ${JSON.stringify(ack)}`, () => {
  expect(validateEventAck({ type: 'payment.succeeded', event_id: 'paid-A' }, ack)).toBe(false);
});
it('keeps refund delivery separate from fulfillment and does not synthesize outage results', () => {
  const event = { type: 'refund.succeeded' as const, event_id: 'refund-A' };
  expect(validateEventAck(event, { event_id: 'refund-A', result: 'already_processed' })).toBe(true);
  expect(validateEventAck(event, { event_id: 'refund-A', result: 'processed', reservation_status: 'committed' })).toBe(false);
  expect(validateEventAck(event, undefined)).toBe(false);
});
it('accepts a reviewed finite enum translation while rejecting an unreviewed translation', () => {
  const f = fixture(); f.event();
  f.api.components.schemas.BusinessAck.properties.result.enum = ['done', 'duplicate'];
  f.api.components.schemas.BusinessAck.required.push('reason');
  const mapping = { done: 'processed', duplicate: 'already_processed' };
  f.plan.operations.deliver_event.output = { source: 'object', fields: {
    event_id: stepRef('/payment/event_id'),
    result: { source: 'transform', kind: 'enum_map', value: stepRef('/payment/result'), mapping },
    fulfillment_outcome: stepRef('/payment/fulfillment_outcome'), reservation_status: stepRef('/payment/reservation_status'), reason: stepRef('/payment/reason'),
  } };
  f.context.operationPolicy.event.acknowledgements!.payment!.result!.enum_map = copy(mapping);
  f.refresh();
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
  delete f.context.operationPolicy.event.acknowledgements!.payment!.result!.enum_map;
  expect(validatePlan(JSON.stringify(f.plan), f.context).valid).toBe(false);
});
