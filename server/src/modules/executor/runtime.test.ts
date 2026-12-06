import { describe, expect, it } from 'vitest';
import type { Expr } from '../../generated/integration-plan.js';
import { Budget, evaluate, validateOutput } from './runtime.js';
const literal = (value: string): Expr => ({ source: 'literal', value });
const transform = (value: string, currency: string): Expr => ({ source: 'transform', kind: 'decimal_to_minor', value: literal(value), currency: literal(currency) });
const run = (expr: Expr, input: unknown = {}) => evaluate(expr, input, {}, new Map(), new Budget());

describe('finite runtime expressions and normalized output contracts', () => {
  it('uses exact decimal Money and preserves opaque IDs in bounded maps', () => {
    expect(run(transform('92233720368547758.07', 'RUB'))).toBe('9223372036854775807');
    const expr: Expr = { source: 'map', items: { source: 'input', path: '/rows' }, project: { source: 'object', fields: { id: { source: 'item', path: '/id' }, price: transform('0.29', 'RUB') } } };
    expect(run(expr, { rows: [{ id: ' 000/ID ' }, { id: 'CaseSensitive' }] })).toEqual([{ id: ' 000/ID ', price: '29' }, { id: 'CaseSensitive', price: '29' }]);
  });
  it.each([['0.001', 'RUB'], ['92233720368547758.08', 'RUB'], ['1', 'XXX'], ['1e2', 'RUB'], ['-1.00', 'RUB']])('rejects invalid decimal/overflow/currency %s %s', (value, currency) => {
    expect(() => run(transform(value, currency))).toThrow('upstream_invalid');
  });
  it('rejects unknown enum, missing/forward steps and inherited JSON pointers', () => {
    expect(() => run({ source: 'transform', kind: 'enum_map', value: literal('unknown'), mapping: { known: 'available' } })).toThrow('upstream_invalid');
    expect(() => run({ source: 'step', step_id: 'future', path: '' })).toThrow('invalid_plan');
    expect(() => run({ source: 'input', path: '/toString' })).toThrow('upstream_invalid');
  });
  it('bounds arrays, bytes, nesting, duplicate JSON keys and work without evaluating code', () => {
    expect(() => new Budget({ arrayItems: 1 }).check([1, 2])).toThrow('limit_exceeded');
    expect(() => new Budget({ bytes: 2 }).json('"abcd"')).toThrow('limit_exceeded');
    expect(() => new Budget({ depth: 2 }).json('[[[0]]]')).toThrow('limit_exceeded');
    expect(() => new Budget().json('{"key":1,"key":2}')).toThrow('upstream_invalid');
    expect(() => new Budget({ work: 1 }).json('{}')).toThrow('limit_exceeded');
    expect(() => new Budget().json('{"id":9007199254740993}')).toThrow('upstream_invalid');
    expect(new Budget().json('{"characteristic":0.5}')).toEqual({ characteristic: 0.5 });
  });
  it('selects and validates payment/refund ack schema using the original event type', () => {
    const payment = { event_id: 'event-A', type: 'payment.succeeded' };
    const ack = { event_id: 'event-A', result: 'already_processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' };
    expect(() => validateOutput('deliver_event', ack, payment, {}, 'integration')).not.toThrow();
    for (const bad of [{ event_id: 'event-A', result: 'processed' }, { ...ack, event_id: 'foreign' }, { ...ack, reservation_status: 'active' }, { ...ack, fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released' }]) expect(() => validateOutput('deliver_event', bad, payment, {}, 'integration')).toThrow('upstream_invalid');
    expect(() => validateOutput('deliver_event', { event_id: 'event-A', result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'expired', reason: 'Reserve expired' }, payment, {}, 'integration')).not.toThrow();
    expect(() => validateOutput('deliver_event', { event_id: 'refund-A', result: 'processed' }, { event_id: 'refund-A', type: 'refund.succeeded' }, {}, 'integration')).not.toThrow();
  });
  it('does not convert opaque IDs or mix history currency', () => {
    const result = { product_id: ' 00/Id ', points: [{ date: '2026-12-03T00:00:00Z', price: { minor: '29', currency: 'RUB' } }] };
    expect(() => validateOutput('price_history', result, { product_id: ' 00/Id ' }, {}, 'integration')).not.toThrow();
    expect(() => validateOutput('price_history', result, { product_id: '00/Id' }, {}, 'integration')).toThrow('upstream_invalid');
    result.points.push({ date: '2026-12-04T00:00:00Z', price: { minor: '29', currency: 'USD' } });
    expect(() => validateOutput('price_history', result, { product_id: ' 00/Id ' }, {}, 'integration')).toThrow('upstream_invalid');
  });
});
