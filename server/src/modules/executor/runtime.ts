import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import type { Expr } from '../../generated/integration-plan.js';
import { Money, checkOrderMoney } from '../../domain/money.js';
import { parseJson } from '../plan/json.js';
import { pointer } from '../plan/schema.js';
import type { OperationName } from '../plan/types.js';
import { ExecutorError } from './errors.js';

export interface RuntimeLimits { depth: number; work: number; arrayItems: number; bytes: number; milliseconds: number }
export const DEFAULT_RUNTIME_LIMITS: RuntimeLimits = { depth: 32, work: 100000, arrayItems: 1000, bytes: 2097152, milliseconds: 60000 };
export class Budget {
  readonly limits: RuntimeLimits;
  private work = 0;
  private readonly start = performance.now();
  constructor(limits: Partial<RuntimeLimits> = {}, private readonly signal?: AbortSignal) {
    this.limits = { ...DEFAULT_RUNTIME_LIMITS, ...limits };
    if (Object.values(this.limits).some(n => !Number.isSafeInteger(n) || n < 1)) throw new ExecutorError('invalid_request');
  }
  tick = (): void => {
    if (++this.work > this.limits.work || performance.now() - this.start >= this.limits.milliseconds || this.signal?.aborted) throw new ExecutorError('limit_exceeded');
  };
  check(value: unknown, depth = 0): void {
    this.tick();
    if (depth > this.limits.depth) throw new ExecutorError('limit_exceeded');
    if (Array.isArray(value) && value.length > this.limits.arrayItems) throw new ExecutorError('limit_exceeded');
    if (typeof value === 'string' && Buffer.byteLength(value) > this.limits.bytes) throw new ExecutorError('limit_exceeded');
    if (typeof value === 'number' && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) throw new ExecutorError('upstream_invalid');
    if (value && typeof value === 'object') for (const child of Object.values(value)) this.check(child, depth + 1);
  }
  json(raw: string): unknown {
    if (Buffer.byteLength(raw) > this.limits.bytes) throw new ExecutorError('limit_exceeded');
    // Bound nesting before recursive parsing/duplicate-key scanning.
    let depth = 0, quoted = false, escaped = false;
    for (const c of raw) {
      this.tick();
      if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; }
      else if (c === '"') quoted = true;
      else if (c === '[' || c === '{') { if (++depth > this.limits.depth) throw new ExecutorError('limit_exceeded'); }
      else if (c === ']' || c === '}') depth--;
    }
    let value: unknown;
    try { value = parseJson(raw, this.tick); } catch (e) { if (e instanceof ExecutorError) throw e; throw new ExecutorError('upstream_invalid'); }
    this.check(value); return value;
  }
}
function at(value: unknown, path: string): unknown {
  try { return pointer(value, path); } catch { throw new ExecutorError('upstream_invalid'); }
}
export function evaluate(expr: Expr, input: unknown, context: Readonly<Record<string, unknown>>, steps: ReadonlyMap<string, unknown>, budget: Budget, item?: unknown, depth = 0): unknown {
  budget.tick();
  if (depth > budget.limits.depth) throw new ExecutorError('limit_exceeded');
  const run = (child: Expr, current = item) => evaluate(child, input, context, steps, budget, current, depth + 1);
  switch (expr.source) {
    case 'input': return at(input, expr.path);
    case 'step': if (!steps.has(expr.step_id)) throw new ExecutorError('invalid_plan'); return at(steps.get(expr.step_id), expr.path);
    case 'context': if (!Object.hasOwn(context, expr.name)) throw new ExecutorError('state_conflict'); return context[expr.name];
    case 'literal': return structuredClone(expr.value);
    case 'item': return at(item, expr.path);
    case 'object': return Object.fromEntries(Object.entries(expr.fields).map(([k, v]) => [k, run(v)]));
    case 'map': {
      const values = run(expr.items);
      if (!Array.isArray(values)) throw new ExecutorError('upstream_invalid');
      if (values.length > budget.limits.arrayItems) throw new ExecutorError('limit_exceeded');
      return values.map(value => run(expr.project, value));
    }
    case 'transform': {
      const value = run(expr.value);
      if (expr.kind === 'identity') return value;
      if (expr.kind === 'decimal_to_minor') {
        try { return Money.fromDecimal(value, run(expr.currency!)).minor.toString(); } catch { throw new ExecutorError('upstream_invalid'); }
      }
      if (!['string', 'number', 'boolean'].includes(typeof value) || !Object.hasOwn(expr.mapping!, String(value))) throw new ExecutorError('upstream_invalid');
      return expr.mapping![String(value)];
    }
  }
}
const ajv = new Ajv2020({ strict: false, ownProperties: true, validateFormats: true, allErrors: false });
(formats as unknown as (a: Ajv2020) => void)(ajv);
const tools = JSON.parse(readFileSync(new URL('../../../../contracts/store-tools.schema.json', import.meta.url), 'utf8'));
const inputs: Record<OperationName, string> = { search_products: 'SearchInput', get_product: 'ProductInput', prepare_order: 'PrepareInput', get_order: 'OrderInput', cancel_order: 'CancelInput', deliver_event: 'BusinessEvent', price_history: 'ProductInput' };
const outputs: Record<OperationName, string> = { search_products: 'SearchOutput', get_product: 'ProductOutput', prepare_order: 'PrepareOutput', get_order: 'OrderOutput', cancel_order: 'CancelOutput', deliver_event: 'BusinessAck', price_history: 'PriceHistory' };
const normalized = new Map<string, ValidateFunction>();
export const compile = (schema: object): ValidateFunction => ajv.compile(schema);
function schema(name: string): ValidateFunction {
  if (!normalized.has(name)) normalized.set(name, compile({ ...tools.$defs[name], $defs: tools.$defs }));
  return normalized.get(name)!;
}
export function validateInput(operation: OperationName, input: unknown): void {
  if (!schema(inputs[operation])(input)) throw new ExecutorError('invalid_request');
}
function money(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if ('minor' in value && 'currency' in value) Money.fromJSON(value as { minor: string; currency: string });
  for (const child of Object.values(value)) money(child);
}
export function validateOutput(operation: OperationName, output: unknown, input: any, context: Readonly<Record<string, unknown>>, integrationVersionId: string): void {
  const out = output as any;
  const name = operation === 'deliver_event' && input.type === 'refund.succeeded' ? 'RefundAck' : outputs[operation];
  if (!schema(name)(output)) throw new ExecutorError('upstream_invalid');
  try {
    money(output);
    if (operation === 'prepare_order' || operation === 'get_order') checkOrderMoney(out.lines, out.total);
    if (operation === 'prepare_order') {
      const quantities = (items: { product_id: string; variant_id?: string; quantity: number }[]) => {
        const totals = new Map<string, number>();
        for (const item of items) {
          const key = JSON.stringify([item.product_id, item.variant_id ?? null]);
          const count = (totals.get(key) ?? 0) + item.quantity;
          if (!Number.isSafeInteger(count)) throw new Error();
          totals.set(key, count);
        }
        return JSON.stringify([...totals].sort(([a], [b]) => a.localeCompare(b)));
      };
      if (quantities(input.items) !== quantities(out.lines) || input.fulfillment.method !== out.fulfillment.method) throw new Error();
    }
    if (operation === 'prepare_order' && (out.local_order_id !== context.local_order_id || out.logical_order_id !== context.logical_order_id || out.version_id !== context.order_version_id || out.integration_version_id !== integrationVersionId || out.reservation.status !== 'active')) throw new Error();
    if ((operation === 'get_order' || operation === 'cancel_order') && out.external_order_id !== input.external_order_id) throw new Error();
    if ((operation === 'get_product' && (out.product.product_id !== input.product_id || input.variant_id !== undefined && out.product.variant_id !== input.variant_id)) || operation === 'price_history' && out.product_id !== input.product_id) throw new Error();
    if (operation === 'deliver_event' && out.event_id !== input.event_id) throw new Error();
    if (operation === 'price_history' && new Set(out.points.map((p: any) => p.price.currency)).size > 1) throw new Error();
  } catch { throw new ExecutorError('upstream_invalid'); }
}
/** Sources were already size/time bounded by SourceFetcher/validator. */
export function parseOpenApi(raw: string | Uint8Array): any {
  const text = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (/^\s*\{/.test(text)) return JSON.parse(text);
  const yaml = createRequire(import.meta.url)('yaml') as typeof import('yaml');
  return yaml.parse(text, { uniqueKeys: true, maxAliasCount: 0 });
}
