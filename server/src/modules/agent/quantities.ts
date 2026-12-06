/** Quantity evidence is extracted from the source, independently of model quotes.
 * Headcount and units per person are different dimensions. Unsupported wording
 * stays unresolved rather than becoming an implicit one or the headcount itself.
 */
export const counts: Record<string, number> = {
  один: 1, одна: 1, одну: 1, одно: 1, одному: 1, одной: 1, одного: 1,
  два: 2, две: 2, двоих: 2, двое: 2, двум: 2, двух: 2,
  три: 3, троих: 3, трое: 3, трем: 3, трех: 3,
  четыре: 4, четверых: 4, четверо: 4, четырех: 4, пятеро: 5, пятерых: 5, пять: 5,
  шесть: 6, шестеро: 6, шестерых: 6, семь: 7, восемь: 8, девять: 9, десять: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
};
const words = (value: string) => value.match(/[\p{L}]+|\d+/gu) ?? [];
export function count(text: string): number | undefined {
  // Tokenization must not turn a signed/fractional amount into a positive integer.
  if (/(?<![\p{L}\d])[-−+]\s*\d|\d[.,]\d/u.test(text)) return;
  const values = words(text).map(word => counts[word] ?? (/^\d+$/.test(word) ? Number(word) : undefined)).filter((v): v is number => v !== undefined);
  return values.length === 1 ? values[0] : undefined;
}
const peopleToken = `(?:\\d+|${Object.keys(counts).join('|')}|несколько|нескольких)`;
const peoplePattern = () => new RegExp(`(?<![\\p{L}])(?:на|for)\\s+${peopleToken}(?![\\p{L}])(?:\\s*(?:или|or|[-–—/])\\s*${peopleToken}(?![\\p{L}]))*(?:\\s+(?:человек[\\p{L}]*|людей|people|persons?))?`, 'gu');
export interface Headcount { sources: string[]; value?: number }
export function extractHeadcount(text: string): { content: string; people: Headcount } {
  const sources = [...text.matchAll(peoplePattern())].map(match => match[0]);
  const value = sources.length === 1 ? count(sources[0]) : undefined;
  return { content: text.replace(peoplePattern(), ''), people: { sources, ...(value !== undefined && value >= 1 && value <= 1000 ? { value } : {}) } };
}
const perPerson = (clause: string) => /(?<![\p{L}])(?:по|кажд[\p{L}]*|each|per\s+person)(?![\p{L}])/u.test(clause);
const explicitTotal = (clause: string) => /(?<![\p{L}])(?:всего|итого|total)(?![\p{L}])/u.test(clause);
const singular = (clause: string) => /^(?:(?:нужна|нужен|нужно|хочу|закажи|купи|добавь|мне|пожалуйста|по|кажд[\p{L}]*|each|a|an|the)\s+)*(?:пицц[ауе]|супу?|морсу?|квас[ау]?|напиток|напитку|pizza|soup|drink)(?:$|[^\p{L}])/u.test(clause);
export interface ItemQuantity {
  clause: string;
  mode: 'total' | 'per_person';
  units?: number;
  total?: number;
  problem?: 'quantity_required' | 'people_required' | 'quantity_scope_required';
}
export function extractQuantities(clauses: readonly string[], people: Headcount): ItemQuantity[] {
  const coordinatedPerPerson = clauses.some(perPerson);
  return clauses.map(clause => {
    const per = perPerson(clause), total = explicitTotal(clause);
    const numeric = words(clause).some(word => counts[word] !== undefined || /^\d+$/u.test(word));
    const declaredSingular = /^(?:нужна|нужен|нужно|хочу|закажи|купи|добавь|мне|a|an|the)\s/u.test(clause);
    const units = numeric ? count(clause) : singular(clause) ? 1 : undefined;
    const fact: ItemQuantity = { clause, mode: per ? 'per_person' : 'total', units };
    // Neither a final «каждому» nor an initial «по» may silently choose scope
    // for an unmarked list item, including a bare singular noun. An explicit
    // singular declaration («нужна пицца») still states one total item.
    if ((per && total) || (!per && !total && (coordinatedPerPerson || people.sources.length > 0) && (numeric || !declaredSingular))) {
      fact.problem = 'quantity_scope_required';
    } else if (per && people.value === undefined) fact.problem = 'people_required';
    else if (units === undefined || units < 1 || units > 1000) fact.problem = 'quantity_required';
    else {
      fact.total = units * (per ? people.value! : 1);
      if (!Number.isSafeInteger(fact.total) || fact.total > 1000) fact.problem = 'quantity_required';
    }
    return fact;
  });
}
