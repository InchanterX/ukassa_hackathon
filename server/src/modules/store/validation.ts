import type { Product } from '../../generated/store-tools.js';
import type { Plan } from '../plan/types.js';
import { ExecutorError } from '../executor/errors.js';

const invalid = (): never => { throw new ExecutorError('upstream_invalid'); };

/** Date.parse alone accepts impossible dates such as February 30. */
export function validDate(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) invalid();
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) invalid();
}

export function product(value: Product): Product {
  for (const uri of [value.url, value.image_url].filter((v): v is string => v !== undefined)) {
    try {
      const url = new URL(uri);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) invalid();
    } catch { invalid(); }
  }
  for (const c of value.characteristics ?? []) if (typeof c.value !== c.value_type) invalid();
  // Missing composition stays unknown. Never infer it from product text.
  return { ...value, ingredients: value.ingredients ?? null };
}

/** Only explicit input dependencies prove that an optional argument is consumed.
 * Whole-object mappings delegate the supported fields to the validated upstream schema.
 */
export function consumes(plan: Plan, path: string, operation: 'search_products' | 'get_product' = 'search_products'): boolean {
  const visit = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    const expr = value as { source?: string; path?: string };
    if (expr.source === 'input' && typeof expr.path === 'string'
      && (expr.path === '' || expr.path === path || path.startsWith(`${expr.path}/`))) return true;
    return Object.values(value).some(visit);
  };
  return (plan.operations[operation]?.steps ?? []).some(step => visit(step.request));
}
