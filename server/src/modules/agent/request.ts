import { randomUUID } from 'node:crypto';
import { Money } from '../../domain/money.js';
import type { RequestPolicy } from '../orders/policy.js';
import { compile } from '../executor/runtime.js';
import type { Product } from '../../generated/store-tools.js';
import { exclusionContinuation } from './composition.js';
import { count, counts, extractHeadcount, extractQuantities, type Headcount, type ItemQuantity } from './quantities.js';

export class DialogueError extends Error { constructor(readonly reason: string, readonly target?: string) { super(reason); } }
export const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
export interface RequestedItem { query: string; quantity: number; source: string }
export interface ShoppingProposal { items: RequestedItem[] }
export interface RequestPosition { request_item_id: string; clause: string; excluded_ingredients: string[] }
export interface GroundedItem extends RequestedItem { request_item_id: string; excluded_ingredients: string[]; required_terms: string[]; ingredient_terms: string[] }
export interface PendingCondition { text: string; field: 'fulfillment' | 'quantity' | 'budget' | 'composition' | 'scope' | 'people' | 'quantity_scope' | 'exclusion_scope'; target?: string; target_request_item_id?: string; positions?: RequestPosition[]; unbound?: string[] }
export function pendingCondition(text: string, reason: string, target?: string, request?: ExtractedRequest): PendingCondition | undefined {
  const fields: Record<string, PendingCondition['field']> = { fulfillment_required: 'fulfillment', quantity_required: 'quantity', budget_required: 'budget', composition_required: 'composition', composition_ambiguous: 'scope', people_required: 'people', quantity_scope_required: 'quantity_scope' };
  const field = fields[reason];
  return field ? { text, field: reason === 'composition_ambiguous' && request?.unbound.length ? 'exclusion_scope' : field, ...(target ? { target } : {}),
    ...(request ? { positions: structuredClone(request.positions), unbound: [...request.unbound],
      target_request_item_id: request.positions.find(item => item.clause === target)?.request_item_id } : {}) } : undefined;
}
export const proposalSchema = { type: 'object', additionalProperties: false, required: ['items'], properties: {
  items: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', additionalProperties: false,
    required: ['query', 'quantity', 'source'], properties: {
      query: { type: 'string', minLength: 2, maxLength: 120 }, source: { type: 'string', minLength: 2, maxLength: 300 },
      quantity: { type: 'integer', minimum: 1, maximum: 1000 },
    } } },
} };
export const validateProposal = compile(proposalSchema);
const emptyComposition = () => /(?:без|without)(?=\s*[,.;!?]|\s*$|\s+(?:и|and)\s)/giu;
const cap = () => /(?:до|бюджет(?:ом)?|under|budget)\s*\d[\d \u00a0]*(?:[.,]\d{1,2})?\s*(?:₽|руб[\p{L}]*\.?|rub)/gu;
export interface ExtractedRequest {
  readonly text: string;
  readonly clauses: readonly string[];
  readonly positions: RequestPosition[];
  readonly unbound: readonly string[];
  readonly excluded: readonly string[];
  readonly ambiguities: readonly string[];
  readonly incompleteComposition: boolean;
  readonly people: Headcount;
  readonly quantities: readonly ItemQuantity[];
}
/** Extract a source ledger before inspecting any model proposal. Only explicit
 * exclusions and supported list grammar are removed from product clauses. An
 * uncounted continuation with uncertain scope stays in BOTH the clause ledger
 * and ambiguity ledger; no proposal may resolve or silently discard it.
 */
export function extractRequest(text: string, previous?: PendingCondition): ExtractedRequest {
  const value = normalize(text);
  const { content: withoutPeople, people } = extractHeadcount(value);
  const content = withoutPeople.replace(cap(), '')
    .replace(/самовывоз[\p{L}]*|доставк[\p{L}]*|pickup|delivery/gu, '')
    .replace(/(?:собери|собрать|оформи)\s+заказ/gu, '');
  const clauses: string[] = [], excluded: string[] = [], ambiguities: string[] = [], unbound: string[] = [];
  const positions: RequestPosition[] = [];
  let destination: string[] | undefined, connector: string | undefined;
  let excluding = false, incompleteComposition = emptyComposition().test(value);
  const addPosition = (clause: string) => {
    clauses.push(clause);
    // Persisted identity is reused only for one unambiguous source-ledger match.
    // Neither catalogue names nor array order assign ingredient restrictions.
    const prior = previous?.positions?.filter(item => item.clause === clause
      || (item.request_item_id === previous.target_request_item_id
        && JSON.stringify(itemWords(item.clause).filter(word => !['или', 'or'].includes(word))) === JSON.stringify(itemWords(clause).filter(word => !['или', 'or'].includes(word)))));
    const identity = prior?.length === 1 ? prior[0].request_item_id : randomUUID();
    positions.push({ request_item_id: identity, clause, excluded_ingredients: [] });
    return positions.at(-1)!.excluded_ingredients;
  };
  for (const raw of content.split(/([.,;!?/]|\s+(?:и|and)\s+)/u)) {
    const part = raw.trim();
    if (/^[.;!?]$/u.test(part)) { excluding = false; destination = undefined; continue; }
    if (!part) continue;
    if (/^[,/]|^(?:и|and)$/u.test(part)) { connector = part; continue; }
    const global = /^(?:во всем заказе|для всего заказа)\s+(?:исключить|без)\s+(.+)$/u.exec(part);
    if (global) { excluded.push(global[1]); destination = excluded; excluding = true; continue; }
    const marker = /(?<![\p{L}])(?:без|without)(?![\p{L}])/u.exec(part);
    if (marker) {
      const product = part.slice(0, marker.index).trim(), ingredient = part.slice(marker.index + marker[0].length).trim();
      destination = product ? addPosition(product) : excluding && destination
        && (positions.length === 1 || destination === excluded || connector === 'и' || connector === 'and') ? destination : unbound;
      if (ingredient) destination.push(ingredient); else incompleteComposition = true;
      excluding = true;
    } else {
      const first = words(part)[0];
      const explicitProduct = first !== undefined && (counts[first] !== undefined || /^\d+$/u.test(first)
        || /^(?:по|нужна|нужен|нужно|нужны|хочу|закажи|купи|добавь|мне|a|an|the)$/u.test(first));
      if (excluding && !explicitProduct && exclusionContinuation(part)) destination!.push(part);
      else {
        if (excluding && !explicitProduct) ambiguities.push(part);
        addPosition(part);
        excluding = false; destination = undefined;
      }
    }
  }
  return { text: value, clauses, positions, unbound, excluded, ambiguities, incompleteComposition, people, quantities: extractQuantities(clauses, people) };
}
const words = (value: string) => value.match(/[\p{L}]+|\d+/gu) ?? [];
const itemWords = (value: string) => words(value).filter(word => counts[word] === undefined && !/^\d+$/.test(word)
  && !/^(?:нужна|нужен|нужно|нужны|хочу|закажи|купи|добавь|мне|пожалуйста|по|кажд[\p{L}]*|each|per|person|всего|итого|total|a|an|the|с|со|with)$/u.test(word));
// Conservative inflection matching for request terms, not semantic model guesses.
const stem = (word: string) => word.replace(/(?:ыми|ими|ого|его|ому|ему|ых|их|ая|яя|ое|ее|ые|ие|ой|ий|ый|ую|юю|ом|ем|ам|ям|ах|ях|ов|ев|а|я|ы|и|у|ю|е|о)$/u, '').slice(0, 4);
export function checkRequestedProduct(item: GroundedItem, product: Product): void {
  const attributes = words(normalize([product.name, ...(product.characteristics ?? []).filter(c => c.value_type === 'string').map(c => String(c.value))].join(' '))).map(stem);
  if (item.required_terms.some(term => !attributes.includes(stem(term)))) throw new DialogueError('attributes_unverified');
  if (item.ingredient_terms.length) {
    if (!Array.isArray(product.ingredients)) throw new DialogueError('composition_unknown');
    const ingredients = product.ingredients.flatMap(value => words(normalize(value))).map(stem);
    if (item.ingredient_terms.some(term => !ingredients.includes(stem(term)))) throw new DialogueError('attributes_unverified');
  }
}
/** Only the current request supplies conditions. Model arguments never set Money,
 * fulfillment or exclusions; quantity proposals require literal request evidence.
 */
export function conditions(source: string | ExtractedRequest): Omit<RequestPolicy, 'items'> {
  const request = typeof source === 'string' ? extractRequest(source) : source;
  const value = request.text;
  const pickup = /самовывоз|pickup|pick.up/u.test(value), delivery = /доставк|delivery/u.test(value);
  if (pickup === delivery) throw new DialogueError('fulfillment_required');
  if (request.incompleteComposition) throw new DialogueError('composition_required');
  if (request.unbound.length) throw new DialogueError('composition_ambiguous');
  if (request.ambiguities.length) throw new DialogueError('composition_ambiguous', request.ambiguities[0]);
  if (request.people.sources.length && request.people.value === undefined) throw new DialogueError('people_required');
  const excluded = [...request.excluded];
  if (/(?:^|[^\p{L}])(?:без|without)(?=[^\p{L}]|$)/u.test(value) && !excluded.length && !request.positions.some(item => item.excluded_ingredients.length)) throw new DialogueError('composition_required');
  const budgets = [...value.matchAll(/(?:до|бюджет(?:ом)?|under|budget)\s*(\d[\d \u00a0]*(?:[.,]\d{1,2})?)\s*(₽|руб(?:лей|ля|ль)?\.?|rub)/gu)];
  if (budgets.length > 1) throw new DialogueError('budget_required');
  // An unrecognized stated cap must not silently become an unlimited request.
  if (!budgets.length && /(?:^|[^\p{L}])(?:до|бюджет[\p{L}]*|under|budget)(?=[^\p{L}]|$)/u.test(value)) throw new DialogueError('budget_required');
  let budget: RequestPolicy['budget'];
  if (budgets.length) {
    const [whole, fraction = ''] = budgets[0][1].replace(/[ \u00a0]/g, '').replace(',', '.').split('.');
    budget = { minor: (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))).toString(), currency: 'RUB' };
    Money.fromJSON(budget);
  }
  return { excluded_ingredients: excluded, fulfillment: { method: pickup ? 'pickup' : 'delivery' }, ...(budget ? { budget } : {}) };
}
/** Verify the untrusted structured proposal against the independent source
 * ledger, including every product and its complete positive constraints.
 */
export function groundedItems(sourceRequest: string | ExtractedRequest, proposal: ShoppingProposal): GroundedItem[] {
  if (!validateProposal(proposal)) throw new DialogueError('items_required');
  const request = typeof sourceRequest === 'string' ? extractRequest(sourceRequest) : sourceRequest;
  if (request.incompleteComposition) throw new DialogueError('composition_required');
  if (request.unbound.length) throw new DialogueError('composition_ambiguous');
  if (request.ambiguities.length) throw new DialogueError('composition_ambiguous', request.ambiguities[0]);
  if (request.people.sources.length && request.people.value === undefined) throw new DialogueError('people_required');
  for (const fact of request.quantities) {
    if (fact.problem) throw new DialogueError(fact.problem, fact.clause);
  }
  const value = request.text, clauses = request.clauses;
  const used = new Set<string>();
  const grounded = proposal.items.map(item => {
    const source = normalize(item.source), at = value.indexOf(source);
    if (at < 0 || value.indexOf(source, at + 1) >= 0) throw new DialogueError('items_required');
    const terms = normalize(item.query).match(/[\p{L}]+/gu) ?? [];
    if (!terms.length || terms.some(term => !source.includes(term.slice(0, Math.min(4, term.length))))) throw new DialogueError('items_required');
    const quoted = extractRequest(source).clauses;
    if (quoted.length !== 1) throw new DialogueError('items_required');
    const core = quoted[0];
    const matches = clauses.filter(clause => clause.includes(core) || core.includes(clause));
    if (matches.length !== 1 || used.has(matches[0])) throw new DialogueError('items_required');
    const clause = matches[0]; used.add(clause);
    // The full independent clause ledger, never the model's shorter quote,
    // supplies headcount, per-person units and the scope of multiplication.
    const evidence = request.quantities.find(fact => fact.clause === clause)!;
    if (evidence.problem) throw new DialogueError(evidence.problem, clause);
    const quantity = evidence.total;
    if (quantity !== item.quantity) throw new DialogueError('quantity_required', clause);
    const [attributes, ingredients = ''] = clause.split(/\s+(?:с|со|with)\s+/u);
    const position = request.positions.find(position => position.clause === clause)!;
    return { ...item, quantity, request_item_id: position.request_item_id, excluded_ingredients: [...position.excluded_ingredients], required_terms: itemWords(attributes), ingredient_terms: itemWords(ingredients) };
  });
  // Every remaining product clause must be represented, even without a count or
  // a request prefix. An omitted uncounted bread is a missing quantity, not assent
  // to preparing just the soups. Unsupported clauses also fail closed.
  for (const clause of clauses) {
    if (!used.has(clause)) throw new DialogueError(count(clause) === undefined ? 'quantity_required' : 'items_required', clause);
  }
  return grounded;
}
export const reasonText: Record<string, string> = {
  fulfillment_required: 'Уточните способ получения: самовывоз или доставка.',
  budget_required: 'Уточните бюджет в рублях.', items_required: 'Уточните, какие товары нужны.',
  quantity_required: 'Уточните количество каждого товара.', composition_required: 'Уточните, какие ингредиенты нужно исключить.', composition_unknown: 'Магазин не подтвердил состав. Без проверки исключённых ингредиентов оформить заказ нельзя.',
  people_required: 'Уточните точное число людей. Остальные товары и условия запроса сохранены.',
  quantity_scope_required: 'Уточните, количество указано всего или на каждого человека. Ответьте, например, «всего 2» или «по 2». Остальной запрос сохранён.',
  composition_ambiguous: 'Уточните область исключения: «во всём заказе» или «только» и однозначно указанный товар из запроса. Для одинаковых товаров уточните разные варианты; автоматически объединять позиции нельзя.',
  ingredient_excluded: 'Подходящих товаров без указанных ингредиентов не найдено.', no_basket: 'Подходящей корзины из доступных товаров не найдено.',
  attributes_unverified: 'Магазин не подтвердил запрошенный вид или характеристики товара. Подходящий товар не выбран.',
  over_budget: 'Подтверждённая стоимость превышает ваш бюджет. Уменьшите заказ или измените бюджет.',
  reservation_invalid: 'Резерв не действует. Подготовьте заказ заново.', store_changed: 'Данные магазина изменились. Нужна новая карточка и новое подтверждение.',
  stale_version: 'Карточка устарела. Проверьте текущий заказ и подтвердите его отдельно.',
  state_conflict: 'Операция с заказом ещё не завершена или карточка изменилась. Обновите состояние заказа.',
  integration_inactive: 'Интеграция магазина недоступна. Попробуйте позже.',
  confirmation_required: 'Для оплаты нужно отдельно подтвердить текущую карточку заказа.',
  reprepare_required: 'Заказ изменился. Подготовьте новую карточку перед подтверждением.',
};
export function failureText(reason: string, target?: string): string {
  return ((reason === 'composition_ambiguous' && target
    ? `Уточните смысл «${target}» после списка исключений: это отдельный товар? Если да, укажите количество, например «3 ${target}»; если это исключение, ответьте «без ${target}». Остальной запрос сохранён.`
    : reason === 'quantity_scope_required' && target ? `Для товара «${target}» уточните, количество указано всего или на каждого человека. Ответьте «всего 2» или «по 2», указав нужное число. Остальной запрос сохранён.`
    : reason === 'quantity_required' && target ? `Уточните количество товара «${target}».${/(?:по|кажд|each)/u.test(target) ? ' Укажите количество на одного человека.' : ''}` : reasonText[reason]) ?? (/limit|session_tokens|session_cost/.test(reason)
    ? `Обработка остановлена: ${reason}. Новые действия не выполняются.`
    : 'Не удалось проверить результат операции. Обновите состояние заказа и попробуйте позже.')) + ' Оплата не запускалась.';
}

/** A short answer fills only the condition explicitly requested by the last turn. */
export function continueRequest(text: string, pending?: PendingCondition): string {
  const value = normalize(text).trim().replace(/[.!]+$/u, '').trim();
  if (!pending) return text;
  if (pending.field === 'exclusion_scope' && pending.unbound?.length && pending.positions) {
    const global = /^(?:во всем заказе|для всего заказа|для всех)$/u.test(value);
    const local = /^(?:только для|только|для)\s+(.+)$/u.exec(value);
    const targets = local ? pending.positions.filter(item => {
      const requested = itemWords(local[1]).map(stem), clause = itemWords(item.clause).map(stem);
      return requested.length > 0 && requested.every(term => clause.includes(term));
    }) : [];
    if (!global && targets.length !== 1) return text;
    const previous = normalize(pending.text);
    const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const list = pending.unbound.map(escape).join('(?:\\s*,\\s*|\\s+(?:и|and)\\s+)(?:(?:без|without)\\s+)?');
    const matches = [...previous.matchAll(new RegExp(`(?:без|without)\\s+${list}(?![\\p{L}])`, 'gu'))];
    if (matches.length !== 1) return text;
    const marker = matches[0][0];
    const at = previous.indexOf(marker);
    if (at < 0 || previous.indexOf(marker, at + 1) >= 0) return text;
    const cleared = previous.slice(0, at) + previous.slice(at + marker.length);
    if (global) return `${cleared}. Во всем заказе исключить ${pending.unbound.join(' и ')}`;
    const target = targets[0];
    const clauseAt = cleared.indexOf(target.clause);
    if (clauseAt < 0 || cleared.indexOf(target.clause, clauseAt + 1) >= 0) return text;
    return cleared.slice(0, clauseAt) + target.clause + ` без ${pending.unbound.join(' и ')}` + cleared.slice(clauseAt + target.clause.length);
  }
  if (pending.field === 'people') {
    const answer = value.replace(/^(?:на|for)\s+/u, '').replace(/\s+(?:человек[\p{L}]*|людей|people|persons?)$/u, '');
    const quantity = count(answer);
    if (words(answer).length !== 1 || quantity === undefined || quantity < 1 || quantity > 1000) return text;
    const previous = normalize(pending.text), { people } = extractHeadcount(previous);
    let replaced = false;
    const resolved = people.sources.reduce((result, source) => result.replace(source, () => {
      if (replaced) return '';
      replaced = true; return `на ${quantity} человек`;
    }), previous);
    return replaced ? resolved : `На ${quantity} человек. ${previous}`;
  }
  if (pending.field === 'fulfillment' && ['самовывоз', 'доставка', 'pickup', 'delivery'].includes(value)) {
    const previous = pending.text.replace(/самовывоз[\p{L}]*|доставк[\p{L}]*|pickup|delivery/giu, '');
    return `${previous}. ${text}`;
  }
  if ((pending.field === 'quantity' || pending.field === 'scope' || pending.field === 'quantity_scope') && pending.target) {
    const previous = normalize(pending.text), at = previous.indexOf(pending.target);
    if (at < 0 || previous.indexOf(pending.target, at + 1) >= 0) return text;
    const matchesTarget = (answer: string) => {
      const actual = itemWords(answer).map(stem), expected = itemWords(pending.target!).map(stem);
      return actual.length === expected.length && actual.every((term, index) => term === expected[index]);
    };
    if (pending.field === 'scope' && /^(?:без|without)\s/u.test(value)) {
      const ingredient = value.replace(/^(?:без|without)\s+/u, '');
      if (!matchesTarget(ingredient)) return text;
      return `${previous.slice(0, at)}без ${ingredient}${previous.slice(at + pending.target.length)}`;
    }
    const scope = /^(?:всего|по)\s+/u.exec(value)?.[0].trim();
    if (pending.field === 'quantity_scope' && !scope) return text;
    const quantity = count(value);
    const remainder = words(value.replace(/^(?:всего|по)\s+/u, '')).filter(word => counts[word] === undefined && !/^\d+$/.test(word) && !/^(?:штук[аи]?|шт|pieces?)$/u.test(word)).join(' ');
    if (quantity === undefined || quantity < 1 || quantity > 1000 || (remainder && !matchesTarget(remainder))) return text;
    const targetWords = words(pending.target);
    const isNumber = (word: string) => counts[word] !== undefined || /^\d+$/.test(word);
    const target = targetWords.filter((word, index) => !isNumber(word)
      && !/^(?:по|кажд[\p{L}]*|each|per|person|всего|итого|total)$/u.test(word)
      && !(/^(?:или|or)$/u.test(word) && isNumber(targetWords[index - 1] ?? '') && isNumber(targetWords[index + 1] ?? ''))).join(' ');
    const mode = scope ?? (/(?<![\p{L}])(?:по|кажд[\p{L}]*|each)(?![\p{L}])/u.test(pending.target) ? 'по'
      : /(?<![\p{L}])(?:всего|итого|total)(?![\p{L}])/u.test(pending.target) ? 'всего' : '');
    return `${previous.slice(0, at)}${mode ? `${mode} ` : ''}${quantity} ${target}${previous.slice(at + pending.target.length)}`;
  }
  if (pending.field === 'budget' && /^(?:(?:до|бюджет|under|budget)\s*)?\d[\d \u00a0]*(?:[.,]\d{1,2})?\s*(?:₽|руб(?:лей|ля|ль)?\.?|rub)?$/u.test(value)) {
    const amount = value.match(/\d[\d \u00a0]*(?:[.,]\d{1,2})?/u)![0].trim();
    const previous = pending.text.replace(/(?<![\p{L}])(?:до|бюджет(?:ом)?|under|budget)(?![\p{L}])\s*(?:\d[\d \u00a0]*(?:[.,]\d+)?\s*(?:₽|(?!самовывоз|доставк|pickup|delivery)[\p{L}$€]+)?|[^\s,.;!?]*)/giu, '');
    return `${previous}. До ${amount} RUB`;
  }
  if (pending.field === 'composition') {
    const ingredients = value.replace(/^(?:без|without)\s+/u, '');
    // A compact ingredient answer cannot supply new products/actions or conditions.
    if (!/^[\p{L} -]{2,120}$/u.test(ingredients) || /самовывоз|доставк|pickup|delivery|подтвер|купи|закаж|нуж|бюджет|суп|пицц|морс|квас/u.test(ingredients)
      || words(ingredients).some(word => counts[word] !== undefined)) return text;
    return pending.text.replace(emptyComposition(), `без ${ingredients}`);
  }
  return text;
}
