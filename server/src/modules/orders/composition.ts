import type { Product } from '../../generated/store-tools.js';

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
const words = (value: string) => normalize(value).match(/[\p{L}]+/gu) ?? [];
// Explicit supported vocabulary, not prefix stemming or model knowledge. Unknown
// terms cannot establish absence. The second column also supplies grammatical
// evidence for an implicit continuation of a Russian exclusion list.
const vocabulary = [
  ['лук лука луку луком луке луков луковый луковая луковое луковые лукового луковой луковых луковым луковыми луковому луковую onion onions', 'лука луков'],
  ['сельдерей сельдерея сельдерею сельдереем сельдерее celery', 'сельдерея'],
  ['гриб грибы гриба грибов грибу грибом грибами грибах шампиньон шампиньоны шампиньона шампиньонов вешенка вешенки вешенок mushroom mushrooms', 'грибов гриба шампиньонов шампиньона вешенок'],
  ['чеснок чеснока чесноку чесноком чесноке garlic', 'чеснока'],
  ['хлеб хлеба хлебу хлебом хлебе bread', 'хлеба'],
  ['сыр сыра сыру сыром сыре сыры cheese', 'сыра'],
  ['томат томаты томата томатов томатом томатами помидор помидоры помидора помидоров tomato tomatoes', 'томатов помидоров'],
  ['картофель картофеля картофелю картофелем картофеле картошка картошки potato potatoes', 'картофеля картошки'],
  ['морковь моркови морковью carrot carrots', 'моркови'],
  ['вода воды воду водой воде water', 'воды'],
  ['клюква клюквы клюкву клюквой клюкве cranberry cranberries', 'клюквы'],
  ['солод солода солодом malt', 'солода'],
  ['мука муки муку мукой муке flour', 'муки'],
  ['говядина говядины говядину говядиной beef', 'говядины'],
  ['курица курицы курицу курицей курятина курятины chicken', 'курицы курятины'],
  ['свинина свинины свинину pork', 'свинины'],
  ['молоко молока молоком milk', 'молока'],
  ['яйцо яйца яиц яйцами egg eggs', 'яиц яйца'],
  ['сахар сахара сахаром sugar', 'сахара'],
  ['соль соли солью salt', 'соли'],
  ['масло масла маслом oil butter', 'масла'],
  ['перец перца перцем pepper peppers', 'перца'],
  ['петрушка петрушки петрушкой parsley', 'петрушки'],
  ['укроп укропа укропом dill', 'укропа'],
  ['кинза кинзы кинзой кориандр кориандра cilantro coriander', 'кинзы кориандра'],
  ['рис риса рисом rice', 'риса'],
  ['капуста капусты капустой cabbage', 'капусты'],
] as const;
const groups = vocabulary.map(([forms, genitive]) => ({ forms: forms.split(' '), genitive: genitive.split(' ') }));
const modifiers = new Set(('репчатый репчатого репчатым репчатом красный красного красным зеленый зеленого зеленым '
  + 'свежий свежего свежая свежей сушеный сушеного сушеная сушеной молотый молотого '
  + 'растительное растительного подсолнечное подсолнечного оливковое оливкового '
  + 'red green fresh dried ground').split(' '));

function identify(value: string) {
  const tokens = words(value);
  const found = groups.filter(group => tokens.some(token => group.forms.includes(token)));
  const known = tokens.length > 0 && found.length > 0 && tokens.every(token => modifiers.has(token) || found.some(group => group.forms.includes(token)));
  return { tokens, found, known };
}
export function exclusionContinuation(value: string): boolean {
  const { tokens, found, known } = identify(value);
  return known && found.every(group => tokens.some(token => group.genitive.includes(token)));
}

/** Absence is established only within the supported composition vocabulary.
 * Check known forbidden ingredients first, then refuse opaque components rather
 * than declaring them safe (e.g. a store-specific compound or unknown synonym).
 */
export function compositionReason(ingredients: Product['ingredients'], excluded: string[]): 'ingredient_excluded' | 'composition_unknown' | undefined {
  if (!excluded.length) return;
  const terms = excluded.map(identify);
  if (terms.some(term => !term.known) || !Array.isArray(ingredients)) return 'composition_unknown';
  const actual = ingredients.map(identify);
  if (actual.some(value => value.found.some(group => terms.some(term => term.found.includes(group))))) return 'ingredient_excluded';
  if (actual.some(value => !value.known)) return 'composition_unknown';
}
