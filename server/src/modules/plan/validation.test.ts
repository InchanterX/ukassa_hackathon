import { describe, expect, it, vi } from 'vitest';
import { canonicalPlan, InvalidPlan, sha256, validateEventAck, validatePlan, withValidatedPlan } from './index.js';
import { copy, fixture, obj, original, stepRef, str } from './test-fixtures.js';

function rejected(f: ReturnType<typeof fixture>) {
  const http = vi.fn();
  expect(() => withValidatedPlan(JSON.stringify(f.plan), f.context, http)).toThrow(InvalidPlan);
  expect(http).toHaveBeenCalledTimes(0);
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.valid).toBe(false);
  expect(report.diagnostics.length).toBeGreaterThan(0);
  return report;
}

describe('source provenance and complete proof gate', () => {
  it('accepts a fully typed response and freezes the exact validated candidate', () => {
    const f = fixture();
    const report = validatePlan(JSON.stringify(f.plan), f.context);
    expect(report.diagnostics).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.capabilities.get_product).toEqual({ enabled: true, reasons: [], depends_on: [] });
    withValidatedPlan(JSON.stringify(f.plan), f.context, plan => {
      expect(Object.isFrozen(plan.operations.get_product!.steps[0].request)).toBe(true);
      expect(plan).toEqual(f.plan);
    });
  });
  it('hashes source bytes including whitespace and canonicalizes with RFC8785 number/key rules', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(canonicalPlan({ z: -0, a: 1e-7, b: 1e30, c: '\u20ac\n' })).toBe('{"a":1e-7,"b":1e+30,"c":"€\\n","z":0}');
    const f = fixture(), a = validatePlan(JSON.stringify(f.plan), f.context), b = validatePlan(JSON.stringify(f.plan, null, 2), f.context);
    expect(a.plan_digest).toBe(b.plan_digest);
    expect(a.openapi_sha256).toBe(sha256(f.context.openapi));
    expect(a.docs_sha256).toBe(sha256(f.context.docs!));
    f.context.openapi = f.context.openapi + '\n';
    expect(rejected(f).diagnostics).toContainEqual(expect.objectContaining({ field: '/openapi_sha256' }));
  });
});

describe('invalid declarations have zero HTTP effects', () => {
  const cases: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    route: f => { f.plan.operations.get_product.steps[0].operation_id = 'invented'; },
    method: f => { f.api.paths['/products/{id}'].trace = f.api.paths['/products/{id}'].get; f.refresh(); },
    'unsafe path': f => { f.api.paths['//metadata/private'] = f.api.paths['/products/{id}']; delete f.api.paths['/products/{id}']; f.refresh(); },
    'unknown request field': f => { f.plan.operations.get_product.steps[0].request.path.extra = { source: 'literal', value: 'x' }; },
    'missing request field': f => { delete f.plan.operations.get_product.steps[0].request.path.id; },
    'wrong request type': f => { f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value: 12 }; },
    'malformed required constraint': f => { f.api.components.schemas.ProductOutput.required = 'product checked_at'; f.refresh(); },
    'malformed schema constraint': f => { f.api.components.schemas.ProductOutput.properties.checked_at.minLength = 'many'; f.refresh(); },
    'unknown schema keyword': f => { f.api.components.schemas.ProductOutput.properties.checked_at.executable = true; f.refresh(); },
    'wrong response type': f => { f.api.components.schemas.ProductOutput.properties.checked_at = { type: 'integer' }; f.refresh(); },
    'missing response field': f => { delete f.api.components.schemas.ProductOutput.properties.product; f.refresh(); },
    'optional response field': f => { f.api.components.schemas.ProductOutput.required = ['checked_at']; f.refresh(); },
    'extra output field': f => { f.plan.operations.get_product.output = { source: 'object', fields: { product: stepRef('/product'), checked_at: stepRef('/checked_at'), extra: { source: 'literal', value: true } } }; },
    'missing output field': f => { f.plan.operations.get_product.output = { source: 'object', fields: { product: stepRef('/product') } }; },
    duplicate: f => { f.plan.operations.get_product.steps.push(copy(f.plan.operations.get_product.steps[0])); },
    forward: f => { f.plan.operations.get_product.steps[0].request.path.id = { source: 'step', step_id: 'later', path: '/product/product_id' }; f.plan.operations.get_product.steps.push({ ...copy(f.plan.operations.get_product.steps[0]), id: 'later' }); },
    cycle: f => { f.plan.operations.get_product.steps[0].request.path.id = stepRef('/product/product_id'); },
    pointer: f => { f.plan.operations.get_product.output = stepRef('/missing'); },
    'invalid pointer escape': f => { f.plan.operations.get_product.output = stepRef('/~2'); },
    'external ref': f => { f.api.components.schemas.ProductOutput = { $ref: 'https://example.invalid/schema' }; f.refresh(); },
    'schema cycle': f => { f.api.components.schemas.ProductOutput = { $ref: '#/components/schemas/ProductOutput' }; f.refresh(); },
    purpose: f => { f.context.operationPolicy.detail.purposes = ['cancel']; },
    code: f => { f.plan.operations.get_product.steps[0].code = 'throw new Error("must never run")'; },
    'expression code': f => { f.plan.operations.get_product.output = { source: 'eval', code: 'process.exit()' }; },
    'unknown transform': f => { f.plan.operations.get_product.output = { source: 'transform', kind: 'javascript', value: stepRef() }; },
    'item outside map': f => { f.plan.operations.get_product.output = { source: 'item', path: '' }; },
    'server auth header': f => { f.plan.operations.get_product.steps[0].request.headers = { Authorization: { source: 'literal', value: 'private' } }; },
    'unknown capability': f => { f.plan.capabilities.pay = { enabled: true, depends_on: [] }; },
    'missing operation': f => { f.plan.capabilities.prepare_order = { enabled: true, depends_on: [] }; },
    'missing capability': f => { delete f.plan.capabilities.get_product; f.plan.capabilities.price_history = { enabled: false, depends_on: [] }; },
    'untrusted dependencies': f => { f.plan.capabilities.get_product.depends_on = ['prepare_order']; },
    'dependency cycle': f => { f.plan.capabilities.get_product.depends_on = ['get_product']; f.context.dependencies = { get_product: ['get_product'] }; },
    'steps schema limit': f => { f.plan.operations.get_product.steps = Array.from({ length: 13 }, (_, i) => ({ ...copy(f.plan.operations.get_product.steps[0]), id: `step_${i}` })); },
    'steps config limit': f => { f.context.limits = { steps: 1 }; f.plan.operations.get_product.steps.push({ ...copy(f.plan.operations.get_product.steps[0]), id: 'next' }); },
    'byte limit': f => { f.context.limits = { planBytes: 16 }; },
    'source byte limit': f => { f.context.limits = { sourceBytes: 16 }; },
    'depth limit': f => { f.context.limits = { depth: 3 }; },
    'expression limit': f => { f.context.limits = { expressions: 1 }; },
    'time limit': f => { let time = 0; f.context.now = () => time++; f.context.limits = { milliseconds: 2 }; },
  };
  for (const [name, change] of Object.entries(cases)) it(name, () => { const f = fixture(); change(f); rejected(f); });
  it('rejects duplicate JSON keys and raw executable text before the gate', () => {
    const f = fixture(), http = vi.fn();
    for (const raw of ['{"schema_version":1,"schema_version":2}', 'process.exit(1)', '{"x": NaN}']) expect(() => withValidatedPlan(raw, f.context, http)).toThrow(InvalidPlan);
    expect(http).not.toHaveBeenCalled();
  });
});
it('rejects invalid I-JSON unicode/non-finite values and preserves RFC8785 UTF-16 key ordering', () => {
  expect(() => canonicalPlan({ bad: '\ud800' })).toThrow();
  expect(() => canonicalPlan({ bad: Infinity })).toThrow();
  expect(canonicalPlan({ '\ufb33': 1, '😀': 2, '\u20ac': 3 })).toBe('{"€":3,"😀":2,"דּ":1}');
  const f = fixture();
  f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value: '\ud800' };
  rejected(f);
});

it('enforces response combinations before entering the HTTP seam', () => {
  const f = fixture(); f.event(); f.context.limits = { branches: 1 };
  rejected(f);
});
it('rejects duplicate OpenAPI keys and optional schema references', () => {
  const f = fixture();
  f.context.openapi = '{"openapi":"3.1.0","openapi":"3.1.1","paths":{}}';
  f.plan.openapi_sha256 = sha256(f.context.openapi);
  rejected(f);
});
it('rejects escaped duplicate keys while accepting inert braces/quotes inside string data', () => {
  const f = fixture(), effect = vi.fn();
  const raw = '{"schema_version":1,"\\u0073chema_version":1}';
  expect(() => withValidatedPlan(raw, f.context, effect)).toThrow(InvalidPlan);
  expect(effect).not.toHaveBeenCalled();
  f.plan.operations.get_product.steps[0].request.path.id = { source: 'literal', value: 'braces:{[}] \\" quoted' };
  expect(validatePlan(JSON.stringify(f.plan), f.context).diagnostics).toEqual([]);
});
it('supports source YAML through the existing optional decoder and preserves original-byte checksum', async () => {
  const { stringify } = await import('yaml');
  const f = fixture(); f.context.openapi = stringify(f.api, { aliasDuplicateObjects: false }); f.plan.openapi_sha256 = sha256(f.context.openapi);
  const report = validatePlan(JSON.stringify(f.plan), f.context);
  expect(report.diagnostics).toEqual([]);
  expect(report.openapi_sha256).toBe(sha256(f.context.openapi));
});

it('rejects source YAML aliases before HTTP rather than expanding aliases without a byte bound', () => {
  const f = fixture(); f.context.openapi = 'openapi: 3.1.0\npaths: &paths {}\ncopy: *paths\n'; f.plan.openapi_sha256 = sha256(f.context.openapi);
  rejected(f);
});
