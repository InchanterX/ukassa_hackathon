import { describe, expect, it } from 'vitest';
import { checkRequestedProduct, conditions, continueRequest, extractRequest, groundedItems, pendingCondition } from './request.js';
export const pizzaRequest = 'Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и по квасу каждому. Самовывоз.';
export const soupRequest = 'Два овощных супа без сельдерея и три морса, доставка, до 1800 ₽';
export const pizzaProposal = { items: [{ query: 'пицца', source: 'пицца без грибов', quantity: 1 }, { query: 'квас', source: 'по квасу каждому', quantity: 2 }] };
export const soupProposal = { items: [{ query: 'суп', source: 'Два овощных супа', quantity: 2 }, { query: 'морс', source: 'три морса', quantity: 3 }] };

describe('current-request grounding without historical defaults', () => {
  it('independently extracts both changed fixture policies and grounds quantities', () => {
    expect(conditions(pizzaRequest)).toEqual({ excluded_ingredients: [], fulfillment: { method: 'pickup' }, budget: { minor: '120000', currency: 'RUB' } });
    expect(conditions(soupRequest)).toEqual({ excluded_ingredients: [], fulfillment: { method: 'delivery' }, budget: { minor: '180000', currency: 'RUB' } });
    expect(groundedItems(pizzaRequest, pizzaProposal).map(i => i.quantity)).toEqual([1, 2]);
    expect(groundedItems(soupRequest, soupProposal).map(i => i.quantity)).toEqual([2, 3]);
  });
  it('does not silently inherit fulfillment, budget, quantities, composition or products', () => {
    expect(() => conditions('Два супа')).toThrow('fulfillment_required');
    expect(conditions('Два супа, самовывоз')).toEqual({ excluded_ingredients: [], fulfillment: { method: 'pickup' } });
    expect(() => conditions('Два супа, самовывоз, до 12 USD')).toThrow('budget_required');
    expect(() => conditions('One soup, pickup, under $20')).toThrow('budget_required');
    expect(() => conditions('Два супа, самовывоз или доставка')).toThrow('fulfillment_required');
    expect(() => groundedItems(soupRequest, { items: [soupProposal.items[0]] })).toThrow('items_required');
    expect(() => groundedItems(soupRequest, pizzaProposal)).toThrow('items_required');
    expect(() => groundedItems(soupRequest, { items: [{ query: 'суп', source: 'супа', quantity: 1 }] })).toThrow('quantity_required');
    expect(() => groundedItems('Супы, самовывоз', { items: [{ query: 'суп', source: 'Супы', quantity: 1 }] })).toThrow('quantity_required');
  });
  it('retains multiple ingredient exclusions and refuses ungrounded composition', () => {
    expect(extractRequest('Одна пицца без грибов и сельдерея, самовывоз').positions[0].excluded_ingredients).toEqual(['грибов', 'сельдерея']);
    expect(extractRequest('Одна пицца без грибов, сельдерея, самовывоз').positions[0].excluded_ingredients).toEqual(['грибов', 'сельдерея']);
    expect(() => conditions('Одна пицца без, самовывоз')).toThrow('composition_required');
    expect(() => groundedItems('два три суп, самовывоз', { items: [{ query: 'суп', source: 'суп', quantity: 1 }] })).toThrow('quantity_required');
  });
  it('fills only an explicitly pending fulfillment condition, never a new complete request', () => {
    const pending = { text: soupRequest.replace('доставка', ''), field: 'fulfillment' as const };
    expect(conditions(continueRequest('Доставка', pending))).toMatchObject({ fulfillment: { method: 'delivery' }, budget: { minor: '180000' } });
    expect(continueRequest(pizzaRequest, pending)).toBe(pizzaRequest);
    expect(continueRequest('Доставка')).toBe('Доставка');
  });
  it('resolves only the pending quantity, budget or composition while retaining the rest of the request', () => {
    const quantity = { text: 'два супа и хлеб, самовывоз, до 900 ₽', field: 'quantity' as const, target: 'хлеб' };
    expect(continueRequest('три', quantity)).toBe('два супа и 3 хлеб, самовывоз, до 900 ₽');
    expect(continueRequest('0', quantity)).toBe('0');
    expect(continueRequest('1001', quantity)).toBe('1001');
    expect(continueRequest('три морса', quantity)).toBe('три морса');
    const budget = { text: soupRequest.replace('1800 ₽', '12 USD'), field: 'budget' as const };
    expect(conditions(continueRequest('1 800,05 ₽', budget))).toEqual({ excluded_ingredients: [], fulfillment: { method: 'delivery' }, budget: { minor: '180005', currency: 'RUB' } });
    expect(continueRequest('Самовывоз', budget)).toBe('Самовывоз');
    const composition = { text: 'Одна пицца без, самовывоз, до 1200 ₽', field: 'composition' as const };
    expect(conditions(continueRequest('грибов и сельдерея', composition))).toMatchObject({ excluded_ingredients: [], fulfillment: { method: 'pickup' }, budget: { minor: '120000' } });
    for (const pending of [quantity, budget, composition]) {
      expect(continueRequest(pizzaRequest, pending)).toBe(pizzaRequest);
      expect(continueRequest('Подтверждаю', pending)).toBe('Подтверждаю');
    }
  });
  it('keeps Money exact including decimal and grouped caps', () => {
    expect(conditions('Один суп, самовывоз, до 1 800,05 руб.').budget).toEqual({ minor: '180005', currency: 'RUB' });
    expect(() => conditions('Один суп, самовывоз, до 999999999999999999999 ₽')).toThrow();
  });
  it('requires every product clause including omitted uncounted products', () => {
    const onlySoup = { items: [{ query: 'суп', source: 'два супа', quantity: 2 }] };
    for (const suffix of [' и хлеб', ', хлеб', ' и сыр']) {
      expect(() => groundedItems(`два супа${suffix}, самовывоз`, onlySoup)).toThrow('quantity_required');
    }
    expect(() => groundedItems('два супа и три морса, самовывоз', onlySoup)).toThrow('items_required');
    expect(() => groundedItems('два супа, самовывоз', { items: [...onlySoup.items, ...onlySoup.items] })).toThrow('items_required');
  });
  it('keeps ambiguous clauses in the source ledger independently of a model omission', () => {
    for (const product of ['хлеб', 'сыр', 'булочка', 'неизвестный товар']) {
      const request = extractRequest(`два овощных супа без сельдерея и ${product}, самовывоз, до 900 ₽`);
      expect(request).toMatchObject({ clauses: ['два овощных супа', product], excluded: [], positions: [{ clause: 'два овощных супа', excluded_ingredients: ['сельдерея'] }, { clause: product, excluded_ingredients: [] }], ambiguities: [product] });
      expect(() => conditions(request)).toThrow('composition_ambiguous');
      expect(() => groundedItems(request, { items: [{ query: 'суп', source: 'два овощных супа', quantity: 2 }] })).toThrow('composition_ambiguous');
      const completed = continueRequest('три', { text: request.text, field: 'scope', target: product });
      expect(conditions(completed)).toMatchObject({ excluded_ingredients: [], fulfillment: { method: 'pickup' }, budget: { minor: '90000', currency: 'RUB' } });
      expect(extractRequest(completed).clauses).toEqual(['два овощных супа', `3 ${product}`]);
    }
  });
  it('verifies qualifiers from the entire request clause even if the model quotes only the noun', () => {
    const item = groundedItems(soupRequest, { items: [{ query: 'суп', source: 'супа', quantity: 2 }, soupProposal.items[1]] })[0];
    const product = { product_id: 'soup', name: 'Мясной суп', ingredients: ['говядина'], price: { minor: '10000', currency: 'RUB' }, availability: 'available' as const, url: 'https://store.invalid/soup' };
    expect(() => checkRequestedProduct(item, { ...product, description: 'овощной суп' })).toThrow('attributes_unverified');
    expect(() => checkRequestedProduct(item, { ...product, name: 'Овощной суп' })).not.toThrow();
    expect(() => checkRequestedProduct(item, { ...product, name: 'Суп', characteristics: [{ name: 'Вид', value: 'овощной', value_type: 'string' }] })).not.toThrow();
    const chicken = groundedItems('Два супа с курицей, самовывоз', { items: [{ query: 'суп', source: 'Два супа', quantity: 2 }] })[0];
    expect(() => checkRequestedProduct(chicken, { ...product, name: 'Суп с курицей', ingredients: null })).toThrow('composition_unknown');
    expect(() => checkRequestedProduct(chicken, { ...product, ingredients: ['курица'] })).not.toThrow();
  });
  it('distinguishes local and explicit global scope without model authority', () => {
    const request = extractRequest('два супа без лука и три морса без сахара, доставка. Во всём заказе исключить сельдерей');
    expect(conditions(request).excluded_ingredients).toEqual(['сельдерей']);
    expect(request.positions.map(p => p.excluded_ingredients)).toEqual([['лука'], ['сахара']]);
    expect(new Set(request.positions.map(p => p.request_item_id)).size).toBe(2);
    expect(groundedItems(request, { items: [{ query: 'морс', source: 'три морса', quantity: 3 }, { query: 'суп', source: 'два супа', quantity: 2 }] })
      .map(p => [p.request_item_id, p.excluded_ingredients])).toEqual([
        [request.positions[1].request_item_id, ['сахара']], [request.positions[0].request_item_id, ['лука']],
      ]);
  });
  it.each(['во всём заказе', 'только супа'])('retains stable positions through an explicit scope answer: %s', answer => {
    const request = extractRequest('два супа и три морса, без лука, доставка');
    expect(() => conditions(request)).toThrow('composition_ambiguous');
    const pending = JSON.parse(JSON.stringify(pendingCondition(request.text, 'composition_ambiguous', undefined, request)));
    pending.positions.reverse(); // persisted identity must not depend on order
    const completed = extractRequest(continueRequest(answer, pending), pending);
    expect(completed.positions.map(p => p.request_item_id)).toEqual(request.positions.map(p => p.request_item_id));
    expect(conditions(completed).excluded_ingredients).toEqual(answer.startsWith('во') ? ['лука'] : []);
    expect(completed.positions.map(p => p.excluded_ingredients)).toEqual(answer.startsWith('во') ? [[], []] : [['лука'], []]);
  });
  it('preserves target identity after quantity clarification and unrelated item reordering', () => {
    const request = extractRequest('супа без лука и три морса, доставка');
    const pending = pendingCondition(request.text, 'quantity_required', 'супа', request)!;
    pending.positions!.reverse();
    const completed = extractRequest(continueRequest('два', pending), pending);
    expect(completed.positions.find(p => p.clause === '2 супа')).toMatchObject({
      request_item_id: request.positions.find(p => p.clause === 'супа')!.request_item_id, excluded_ingredients: ['лука'],
    });
  });

  it('keeps unresolved scope behind a missing fulfillment question, with comma ingredient lists', () => {
    const request = extractRequest('два супа и три морса, без лука, чеснока');
    expect(() => conditions(request)).toThrow('fulfillment_required');
    const fulfillment = pendingCondition(request.text, 'fulfillment_required', undefined, request)!;
    expect(fulfillment.field).toBe('fulfillment');
    const delivered = extractRequest(continueRequest('доставка', fulfillment), fulfillment);
    expect(() => conditions(delivered)).toThrow('composition_ambiguous');
    const scope = pendingCondition(delivered.text, 'composition_ambiguous', undefined, delivered)!;
    const completed = extractRequest(continueRequest('только супа', scope), scope);
    expect(conditions(completed)).toMatchObject({ fulfillment: { method: 'delivery' }, excluded_ingredients: [] });
    expect(completed.positions.map(p => p.request_item_id)).toEqual(request.positions.map(p => p.request_item_id));
    expect(completed.positions.map(p => p.excluded_ingredients)).toEqual([['лука', 'чеснока'], []]);
  });

  it('does not attach a comma-separated standalone exclusion to the last of multiple restricted positions', () => {
    const request = extractRequest('два супа без лука и три морса без сахара, без чеснока, доставка');
    expect(request.positions.map(p => p.excluded_ingredients)).toEqual([['лука'], ['сахара']]);
    expect(request.unbound).toEqual(['чеснока']);
    expect(() => conditions(request)).toThrow('composition_ambiguous');
  });

});
