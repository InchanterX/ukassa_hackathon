import type { Expr } from '../../generated/integration-plan.js';
import { atSchema, compatible, finite, literalSchema, ProofError, variants, type Schema, type Tick } from './schema.js';

export interface ExpressionScope { input: Schema; steps: Map<string, Schema>; item?: Schema; tick: Tick }
const context: Record<string, Schema> = {
  local_order_id: { type: 'string', minLength: 1 }, logical_order_id: { type: 'string', minLength: 1 },
  order_version_id: { type: 'string', minLength: 1 }, operation_key: { type: 'string', minLength: 1 },
  requested_ttl_seconds: { type: 'integer', minimum: 1 }, store_id: { type: 'string', minLength: 1 },
};
export function infer(expr: Expr, scope: ExpressionScope): Schema {
  scope.tick();
  switch (expr.source) {
    case 'input': return atSchema(scope.input, expr.path, scope.tick);
    case 'step': {
      const schema = scope.steps.get(expr.step_id);
      if (!schema) throw new ProofError('Unknown, forward or cyclic step reference');
      return atSchema(schema, expr.path, scope.tick);
    }
    case 'context': return context[expr.name];
    case 'literal': return literalSchema(expr.value);
    case 'object': return { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.entries(expr.fields).map(([k, v]) => [k, infer(v, scope)])), required: Object.keys(expr.fields) };
    case 'item': {
      if (!scope.item) throw new ProofError('Item reference outside map');
      return atSchema(scope.item, expr.path, scope.tick);
    }
    case 'map': {
      const items = infer(expr.items, scope);
      compatible(items, { type: 'array', items: {} }, scope.tick);
      if (!items.items) throw new ProofError('Map requires typed array');
      const schemas = variants(items.items, scope.tick).map(item => infer(expr.project, { ...scope, item }));
      return { type: 'array', minItems: Math.min(items.minItems ?? 0, expr.max_items), maxItems: expr.max_items, items: schemas.length === 1 ? schemas[0] : { anyOf: schemas } };
    }
    case 'transform': {
      const value = infer(expr.value, scope);
      if (expr.kind === 'identity') return value;
      if (expr.kind === 'enum_map') {
        const values = finite(value, scope.tick);
        if (!values || !values.length || values.some(v => !Object.hasOwn(expr.mapping!, String(v)))) throw new ProofError('Enum map must cover a finite source domain');
        return { anyOf: values.map(v => literalSchema(expr.mapping![String(v)])) };
      }
      compatible(value, { type: 'string' }, scope.tick);
      const currency = infer(expr.currency!, scope), currencies = finite(currency, scope.tick);
      // Supported scales must be proven, rather than assuming every currency uses two decimals.
      if (!currencies?.length || currencies.some(c => !['RUB', 'USD', 'EUR'].includes(c))) throw new ProofError('Unproven currency scale');
      return { type: 'string', pattern: '^(0|[1-9][0-9]*)$' };
    }
  }
}
/** Trace each ack field to an observed response and its reviewed semantic mapping. */
export function observed(
  expr: Expr, path: string, scope: ExpressionScope,
  approve: (step: string, pointer: string, mapping?: Record<string, string | number | boolean>) => boolean,
  mapping?: Record<string, string | number | boolean>,
): boolean {
  scope.tick();
  if (expr.source === 'transform' && expr.kind === 'identity') return observed(expr.value, path, scope, approve, mapping);
  if (expr.source === 'transform' && expr.kind === 'enum_map') {
    if (path || mapping) return false; // Nested/composed transforms require a separately demonstrable mapping.
    return observed(expr.value, path, scope, approve, expr.mapping);
  }
  if (expr.source === 'object') {
    const [head, ...tail] = path.slice(1).split('/');
    return Object.hasOwn(expr.fields, head) && observed(expr.fields[head], tail.length ? '/' + tail.join('/') : '', scope, approve, mapping);
  }
  if (expr.source === 'step') {
    const schema = scope.steps.get(expr.step_id);
    if (!schema) return false;
    try { atSchema(schema, expr.path + path, scope.tick); return approve(expr.step_id, expr.path + path, mapping); } catch { return false; }
  }
  return false;
}
