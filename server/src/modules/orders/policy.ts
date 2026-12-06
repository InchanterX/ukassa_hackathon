import type { Fulfillment, Item, Money as MoneyJSON, OrderOutput, PrepareOutput, Product } from '../../generated/store-tools.js';
import { checkOrderMoney, Money } from '../../domain/money.js';
import { fingerprint } from '../../domain/fingerprint.js';
import { compile } from '../executor/runtime.js';
import { compositionReason } from './composition.js';

export type OrdersReason = 'request_incomplete' | 'composition_unknown' | 'ingredient_excluded' | 'items_changed'
  | 'fulfillment_changed' | 'over_budget' | 'product_unavailable' | 'price_changed' | 'store_changed'
  | 'reservation_invalid' | 'confirmation_required' | 'reprepare_required' | 'integration_inactive';
export class OrdersError extends Error {
  readonly code: string;
  constructor(readonly reason: OrdersReason, code = 'state_conflict') { super(reason); this.code = code; }
}
/** Server-side extraction of the CURRENT buyer request, after product selection.
 * Product IDs come from store results. No pizza/quantity/fulfillment/budget defaults.
 * Each excluded term is checked against API ingredients, never against product names.
 */
export interface PolicyItem extends Item {
  request_item_id?: string;
  excluded_ingredients?: string[];
}
export interface RequestPolicy {
  constraint_version?: 1;
  items: PolicyItem[];
  excluded_ingredients: string[];
  fulfillment: Fulfillment;
  budget?: MoneyJSON;
}
const text = { type: 'string', minLength: 1, maxLength: 200 };
const money = { type: 'object', additionalProperties: false, required: ['minor', 'currency'], properties: {
  minor: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' }, currency: { type: 'string', pattern: '^[A-Z]{3}$' },
} };
const policySchema = compile({ type: 'object', additionalProperties: false,
  required: ['items', 'excluded_ingredients', 'fulfillment'], properties: {
    constraint_version: { const: 1 },
    items: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', additionalProperties: false,
      required: ['product_id', 'quantity'], properties: { product_id: text, variant_id: text,
        request_item_id: text, excluded_ingredients: { type: 'array', maxItems: 100, items: text }, quantity: { type: 'integer', minimum: 1, maximum: 1000 } } } },
    excluded_ingredients: { type: 'array', maxItems: 100, items: text },
    fulfillment: { type: 'object', additionalProperties: false, required: ['method'], properties: { method: text,
      details: { type: 'object', additionalProperties: { type: 'string' } } } }, budget: money,
  } });
export function requestPolicy(supplied: unknown): RequestPolicy {
  if (!policySchema(supplied)) throw new OrdersError('request_incomplete', 'invalid_request');
  const policy = structuredClone(supplied) as RequestPolicy;
  if (policy.budget) Money.fromJSON(policy.budget);
  if (new Set(policy.items.map(itemKey)).size !== policy.items.length) throw new OrdersError('request_incomplete', 'invalid_request');
  const scoped = policy.constraint_version === 1;
  if (policy.items.some(item => scoped
    ? typeof item.request_item_id !== 'string' || !Array.isArray(item.excluded_ingredients)
    : item.request_item_id !== undefined || item.excluded_ingredients !== undefined)) {
    throw new OrdersError('request_incomplete', 'invalid_request');
  }
  if (scoped && new Set(policy.items.map(item => item.request_item_id)).size !== policy.items.length) {
    throw new OrdersError('request_incomplete', 'invalid_request');
  }
  return policy;
}
export const itemKey = (item: { product_id: string; variant_id?: string }) => JSON.stringify([item.product_id, item.variant_id ?? null]);
const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е').trim();
function ingredientMatches(ingredient: string, excluded: string): boolean {
  const term = normalize(excluded);
  // Ingredient vocabularies, not a safety inference from a product name.
  const groups = [['гриб', 'шампиньон', 'вешенк', 'mushroom'], ['сельдер', 'celery']];
  const group = groups.find(values => values.some(value => term.includes(value)));
  return (group ?? [term]).some(value => normalize(ingredient).includes(value));
}
export function checkIngredients(ingredients: Product['ingredients'], excluded: string[]): void {
  if (!excluded.length) return;
  if (!Array.isArray(ingredients)) throw new OrdersError('composition_unknown');
  if (excluded.some(term => ingredients.some(ingredient => ingredientMatches(ingredient, term)))) throw new OrdersError('ingredient_excluded');
}
function checkItemIngredients(policy: RequestPolicy, item: PolicyItem, ingredients: Product['ingredients']): void {
  if (policy.constraint_version !== 1) return checkIngredients(ingredients, policy.excluded_ingredients);
  const reason = compositionReason(ingredients, [...policy.excluded_ingredients, ...item.excluded_ingredients!]);
  if (reason) throw new OrdersError(reason);
}
export function verifyProducts(policy: RequestPolicy, products: Product[]): void {
  if (products.length !== policy.items.length) throw new OrdersError('items_changed');
  for (const item of policy.items) {
    const product = products.find(product => itemKey(product) === itemKey(item));
    if (!product) throw new OrdersError('items_changed');
    if (product.availability !== 'available') throw new OrdersError('product_unavailable');
    Money.fromJSON(product.price);
    checkItemIngredients(policy, item, product.ingredients);
  }
}
/** Confirmed total is authoritative, including fulfillment. A line sum cannot
 * invent delivery charges, taxes or a breakdown absent from the store response.
 */
export function verifySnapshot(policy: RequestPolicy, snapshot: Pick<PrepareOutput, 'lines' | 'total' | 'fulfillment' | 'reservation'>, products: Product[], now: number): void {
  verifyProducts(policy, products);
  const amount = checkOrderMoney(snapshot.lines, snapshot.total);
  if (fingerprint(snapshot.fulfillment) !== fingerprint(policy.fulfillment)) throw new OrdersError('fulfillment_changed');
  const quantities = new Map<string, number>();
  for (const line of snapshot.lines) quantities.set(itemKey(line), (quantities.get(itemKey(line)) ?? 0) + line.quantity);
  if (quantities.size !== policy.items.length || policy.items.some(item => quantities.get(itemKey(item)) !== item.quantity)) throw new OrdersError('items_changed');
  for (const line of snapshot.lines) {
    const product = products.find(product => itemKey(product) === itemKey(line))!;
    if (!Money.fromJSON(line.unit_price).equals(Money.fromJSON(product.price))) throw new OrdersError('price_changed');
    if (line.ingredients !== undefined) {
      checkItemIngredients(policy, policy.items.find(item => itemKey(item) === itemKey(line))!, line.ingredients);
      if (fingerprint(line.ingredients) !== fingerprint(product.ingredients)) throw new OrdersError('store_changed');
    }
  }
  if (policy.budget) {
    const budget = Money.fromJSON(policy.budget); amount.sameCurrency(budget);
    if (amount.minor > budget.minor) throw new OrdersError('over_budget');
  }
  if (snapshot.reservation.status !== 'active' || !Number.isFinite(Date.parse(snapshot.reservation.expires_at))
    || Date.parse(snapshot.reservation.expires_at) <= now) throw new OrdersError('reservation_invalid');
}
/** Only material store fields participate; checked_at is an observation timestamp. */
export function verifyUnchanged(saved: PrepareOutput, current: OrderOutput): void {
  const fields = (value: PrepareOutput | OrderOutput) => ({ external_order_id: value.external_order_id, lines: value.lines,
    total: value.total, fulfillment: value.fulfillment, reservation: { ...value.reservation, expires_at: new Date(value.reservation.expires_at).toISOString() }, store_version: value.store_version ?? null });
  if (fingerprint(fields(saved)) !== fingerprint(fields(current))) throw new OrdersError('store_changed');
}
export function productComposition(products: Product[]): string {
  return fingerprint(products.map(product => ({ key: itemKey(product), ingredients: product.ingredients ?? null,
    price: product.price, availability: product.availability })).sort((a, b) => a.key.localeCompare(b.key)));
}
/** Text is accepted only with one explicitly shown CURRENT card. “Buy” prepares.
 * Ambiguous model replies cannot grant consent; the server still checks version.
 */
export function consentAction(text: string, currentVersionId: string, shownVersionIds: readonly string[]): 'prepare' | 'confirm' | 'decline' | 'clarify' {
  const value = normalize(text).replace(/[.!]+$/u, '').trim();
  if (/^(купи|купить|buy)$/u.test(value)) return 'prepare';
  if (shownVersionIds.length !== 1 || shownVersionIds[0] !== currentVersionId) return 'clarify';
  if (['не подтверждать', 'не подтверждаю', 'нет', 'decline'].includes(value)) return 'decline';
  if (['подтверждаю', 'подтвердить', 'да', 'confirm'].includes(value)) return 'confirm';
  return 'clarify';
}
