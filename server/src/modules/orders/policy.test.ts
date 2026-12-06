import { describe, expect, it } from 'vitest';
import type { OrderOutput, PrepareOutput, Product } from '../../generated/store-tools.js';
import { consentAction, productComposition, requestPolicy, verifySnapshot, verifyUnchanged, type RequestPolicy } from './policy.js';

const rub = (minor: string) => ({ minor, currency: 'RUB' });
function fixture(kind: 'pizza' | 'soups') {
  const products: Product[] = kind === 'pizza' ? [
    { product_id: 'pizza', name: 'Пицца', price: rub('70000'), availability: 'available', url: 'https://store.invalid/pizza', ingredients: ['тесто', 'томат', 'сыр'] },
    { product_id: 'kvass', name: 'Квас', price: rub('10000'), availability: 'available', url: 'https://store.invalid/kvass', ingredients: ['вода', 'солод'] },
  ] : [
    { product_id: 'soup', name: 'Овощной суп', price: rub('40000'), availability: 'available', url: 'https://store.invalid/soup', ingredients: ['картофель', 'морковь'] },
    { product_id: 'mors', name: 'Морс', price: rub('20000'), availability: 'available', url: 'https://store.invalid/mors', ingredients: ['вода', 'клюква'] },
  ];
  const policy: RequestPolicy = { items: products.map((p, i) => ({ product_id: p.product_id, quantity: kind === 'pizza' ? i === 0 ? 1 : 2 : i === 0 ? 2 : 3 })),
    excluded_ingredients: [kind === 'pizza' ? 'грибы' : 'сельдерей'], fulfillment: { method: kind === 'pizza' ? 'pickup' : 'delivery', ...(kind === 'soups' ? { details: { address: 'Тестовая 1' } } : {}) }, budget: rub(kind === 'pizza' ? '120000' : '180000') };
  const snapshot: PrepareOutput = { local_order_id: 'logical', logical_order_id: 'logical', version_id: 'version', external_order_id: 'external', integration_version_id: 'integration',
    lines: products.map((product, i) => ({ product_id: product.product_id, name: product.name, quantity: policy.items[i].quantity,
      unit_price: product.price, line_total: rub((BigInt(product.price.minor) * BigInt(policy.items[i].quantity)).toString()), ingredients: product.ingredients })),
    // Soups+drinks=140000; the store confirms 170000 INCLUDING delivery.
    total: rub(kind === 'pizza' ? '90000' : '170000'), fulfillment: policy.fulfillment,
    reservation: { reservation_id: 'reserve', status: 'active', expires_at: '2100-01-01T00:00:00Z' }, prepared_at: '2026-12-01T00:00:00Z', store_version: '1' };
  return { products, policy, snapshot };
}

describe('current-request checkout policy', () => {
  it.each(['pizza', 'soups'] as const)('verifies %s fixture with its quantities, ingredients, fulfillment and total', kind => {
    const { policy, snapshot, products } = fixture(kind);
    expect(requestPolicy(policy)).toEqual(policy);
    expect(() => verifySnapshot(policy, snapshot, products, Date.parse('2026-12-04'))).not.toThrow();
  });
  it.each(['ingredients', 'budget', 'quantity', 'fulfillment', 'address', 'expiry', 'reserve', 'availability', 'price'] as const)('denies %s violation', fault => {
    const { policy, snapshot, products } = fixture('soups');
    const reason = { ingredients: 'composition_unknown', budget: 'over_budget', quantity: 'items_changed', fulfillment: 'fulfillment_changed', address: 'fulfillment_changed', expiry: 'reservation_invalid', reserve: 'reservation_invalid', availability: 'product_unavailable', price: 'price_changed' }[fault];
    if (fault === 'ingredients') products[0].ingredients = null;
    if (fault === 'budget') snapshot.total = rub('180001');
    if (fault === 'quantity') { snapshot.lines[0].quantity = 1; snapshot.lines[0].line_total = rub('40000'); }
    if (fault === 'fulfillment') snapshot.fulfillment = { method: 'pickup' };
    if (fault === 'address') snapshot.fulfillment = { method: 'delivery', details: { address: 'Другая 2' } };
    if (fault === 'expiry') snapshot.reservation.expires_at = '2026-12-04T00:00:00Z';
    if (fault === 'reserve') snapshot.reservation.status = 'released';
    if (fault === 'availability') products[0].availability = 'unknown';
    if (fault === 'price') products[0].price = rub('40001');
    expect(() => verifySnapshot(policy, snapshot, products, Date.parse('2026-12-04'))).toThrow(reason);
  });
  it('uses ingredient data even when a reassuring product name says otherwise', () => {
    const { policy, snapshot, products } = fixture('pizza');
    products[0].name = 'Пицца без грибов'; products[0].ingredients = ['сыр', 'шампиньоны'];
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow('ingredient_excluded');
  });
  it('supports explicitly empty ingredients and rejects missing composition under an exclusion', () => {
    const { policy, snapshot, products } = fixture('pizza');
    products[0].ingredients = []; snapshot.lines[0].ingredients = [];
    expect(() => verifySnapshot(policy, snapshot, products, 0)).not.toThrow();
    delete products[0].ingredients;
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow('composition_unknown');
  });
  it('cannot count saved cart prices as checkout proof or infer delivery from line sums', () => {
    const { policy, snapshot, products } = fixture('soups');
    snapshot.total = rub('180001'); // 140000 line sum is within budget, confirmed delivery total is not.
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow('over_budget');
    snapshot.total = rub('170000'); snapshot.lines[0].line_total = rub('79999');
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow('invalid_money');
  });
  it.each(['XXX', 'USD'])('rejects unknown/mixed %s currency', currency => {
    const { policy, snapshot, products } = fixture('pizza'); snapshot.total.currency = currency;
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow();
  });
  it('requires explicit current request and accepts arbitrary supported request values', () => {
    expect(() => requestPolicy({})).toThrow('request_incomplete');
    const { policy } = fixture('soups'); policy.items = [{ product_id: 'other', quantity: 7 }]; policy.fulfillment = { method: 'locker' }; delete policy.budget;
    expect(requestPolicy(policy)).toEqual(policy);
  });
  it.each(['lines', 'total', 'store_version', 'reservation', 'fulfillment'] as const)('detects material %s drift', field => {
    const { snapshot } = fixture('pizza');
    const current: OrderOutput = { ...structuredClone(snapshot), store_status: 'reserved', checked_at: '2026-12-04T00:00:00Z' };
    expect(() => verifyUnchanged(snapshot, current)).not.toThrow();
    if (field === 'lines') current.lines[0].ingredients = ['грибы'];
    if (field === 'total') current.total.minor = '90001';
    if (field === 'store_version') delete current.store_version;
    if (field === 'reservation') current.reservation.expires_at = '2100-01-02T00:00:00Z';
    if (field === 'fulfillment') current.fulfillment.method = 'delivery';
    expect(() => verifyUnchanged(snapshot, current)).toThrow('store_changed');
  });
  it('detects composition drift even if the get_order line omits ingredients', () => {
    const { products } = fixture('soups'); const original = productComposition(products);
    products[0].ingredients = ['картофель', 'капуста'];
    expect(productComposition(products)).not.toBe(original);
  });
});

describe('scoped request composition', () => {
  const scoped = () => {
    const data = fixture('soups');
    data.policy.constraint_version = 1;
    data.policy.excluded_ingredients = [];
    data.policy.items = data.policy.items.map((item, index) => ({
      ...item, request_item_id: index === 0 ? 'soup-request' : 'drink-request',
      excluded_ingredients: index === 0 ? ['лука'] : [],
    }));
    return data;
  };
  it.each([{ ingredients: null }, { ingredients: ['лук'] }, { ingredients: ['неизвестный компонент'] }])('restricts only its matching item with drink composition %j', ({ ingredients }) => {
    const { policy, products, snapshot } = scoped();
    products[1].ingredients = ingredients; snapshot.lines[1].ingredients = ingredients;
    expect(requestPolicy(policy)).toEqual(policy);
    expect(() => verifySnapshot(policy, snapshot, products, 0)).not.toThrow();
    products.reverse(); policy.items.reverse(); snapshot.lines.reverse();
    expect(() => verifySnapshot(policy, snapshot, products, 0)).not.toThrow();
  });
  it.each([{ ingredients: null }, { ingredients: ['лук'] }, { ingredients: ['неизвестный компонент'] }])('refuses unproven restricted composition %j', ({ ingredients }) => {
    const { policy, products, snapshot } = scoped();
    products[0].ingredients = ingredients; snapshot.lines[0].ingredients = ingredients;
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow(ingredients?.includes('лук') ? 'ingredient_excluded' : 'composition_unknown');
  });
  it('keeps distinct variants of the same product separate even with identical names', () => {
    const { policy, products, snapshot } = scoped();
    for (const [index, variant_id] of ['small', 'large'].entries()) {
      Object.assign(policy.items[index], { product_id: 'same', variant_id });
      Object.assign(products[index], { product_id: 'same', variant_id, name: 'Одинаковое название' });
      Object.assign(snapshot.lines[index], { product_id: 'same', variant_id, name: 'Одинаковое название' });
    }
    products[1].ingredients = null; snapshot.lines[1].ingredients = null;
    expect(requestPolicy(policy)).toEqual(policy);
    expect(() => verifySnapshot(policy, snapshot, products, 0)).not.toThrow();
    products[0].ingredients = ['лук']; snapshot.lines[0].ingredients = ['лук'];
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow('ingredient_excluded');
  });
  it('combines global and local restrictions and checks order lines too', () => {
    const { policy, products, snapshot } = scoped();
    policy.excluded_ingredients = ['клюквы'];
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow('ingredient_excluded');
    policy.excluded_ingredients = [];
    snapshot.lines[0].ingredients = ['луком'];
    expect(() => verifySnapshot(policy, snapshot, products, 0)).toThrow('ingredient_excluded');
  });
  it('rejects partial, duplicate and unversioned scoped fields without changing legacy policy bytes', () => {
    const { policy: old } = fixture('soups');
    const before = JSON.stringify(old);
    expect(JSON.stringify(requestPolicy(old))).toBe(before);
    for (const change of [
      (p: RequestPolicy) => { delete p.constraint_version; },
      (p: RequestPolicy) => { delete p.items[0].request_item_id; },
      (p: RequestPolicy) => { delete p.items[0].excluded_ingredients; },
      (p: RequestPolicy) => { p.items[1].request_item_id = p.items[0].request_item_id; },
      (p: RequestPolicy) => { p.items[1].product_id = p.items[0].product_id; },
    ]) {
      const { policy } = scoped(); change(policy);
      expect(() => requestPolicy(policy)).toThrow('request_incomplete');
    }
  });
});

describe('separate and unambiguous owner consent', () => {
  it('buy only prepares; declines and ambiguous replies never confirm', () => {
    expect(consentAction('Купи', 'A', ['A'])).toBe('prepare');
    expect(consentAction('Не подтверждать', 'A', ['A'])).toBe('decline');
    expect(consentAction('да', 'A', [])).toBe('clarify');
    expect(consentAction('да', 'B', ['A'])).toBe('clarify');
    expect(consentAction('да', 'B', ['A', 'B'])).toBe('clarify');
    expect(consentAction('пожалуй', 'B', ['B'])).toBe('clarify');
    expect(consentAction('Подтверждаю', 'B', ['B'])).toBe('confirm');
  });
});
