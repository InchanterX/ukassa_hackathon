// Interface diagnostic, not a passing regression for scoped shopping dialogue.
// Run from the repository root after npm run build. No external I/O is allowed.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const load = path => import(pathToFileURL(resolve('server/dist', path)).href);
const { requestPolicy, verifyProducts } = await load('modules/orders/policy.js');
const { OrdersService } = await load('modules/orders/service.js');
const { extractRequest } = await load('modules/agent/request.js');
const { orderExclusions } = await load('modules/agent/composition.js');

const request = 'два супа без лука и три морса, доставка';
const ledger = extractRequest(request);
assert.deepEqual(ledger.clauses, ['два супа', 'три морса']);
assert.deepEqual(ledger.excluded, ['лука']);
const base = {
  items: [{ product_id: 'soup', quantity: 2 }, { product_id: 'mors', quantity: 3 }],
  excluded_ingredients: [], fulfillment: { method: 'delivery' },
};
const scopedPolicies = [
  { ...base, items: [{ ...base.items[0], excluded_ingredients: ['лука'] }, base.items[1]] },
  { ...base, item_exclusions: [{ product_id: 'soup', excluded_ingredients: ['лука'] }] },
];

// Exercise the actual service's public editCart path. These sentinels must never
// be reached: the policy is rejected even before database access/side effects.
let databaseAccesses = 0;
const pool = new Proxy({}, { get() { databaseAccesses++; throw new Error('Unexpected database access'); } });
const orders = new OrdersService({ repository: { pool } });
const owner = { kind: 'guest', principalId: 'diagnostic-owner', storeId: 'diagnostic-store' };
for (const policy of scopedPolicies) {
  assert.throws(() => requestPolicy(policy), { reason: 'request_incomplete', code: 'invalid_request' });
  await assert.rejects(async () => orders.editCart(owner, 'diagnostic-cart', 0,
    [{ selected_snapshot_id: 'soup-detail', quantity: 2 }, { selected_snapshot_id: 'mors-detail', quantity: 3 }], policy),
  { reason: 'request_incomplete', code: 'invalid_request' });
}
assert.equal(databaseAccesses, 0);

const product = (id, ingredients) => ({ product_id: id, name: id, availability: 'available',
  price: { minor: '100', currency: 'RUB' }, ingredients, url: `https://store.invalid/${id}` });
const soup = product('soup', ['картофель', 'морковь']);
const flattened = requestPolicy({ ...base, excluded_ingredients: orderExclusions(ledger.excluded) });
for (const [ingredients, reason] of [[['лук'], 'ingredient_excluded'], [null, 'composition_unknown']]) {
  assert.throws(() => verifyProducts(flattened, [soup, product('mors', ingredients)]), { reason });
}
// Removing the list would accept the forbidden soup: it is not a safe workaround.
verifyProducts(requestPolicy(base), [product('soup', ['лук']), product('mors', null)]);

console.log(JSON.stringify({ diagnostic: 'scoped_order_policy_unrepresentable',
  extracted: { clauses: ledger.clauses, excluded: ledger.excluded },
  rejected_policy_shapes: ['items[].excluded_ingredients', 'item_exclusions'],
  service_error: { reason: 'request_incomplete', code: 'invalid_request' },
  flattened_policy_rejects_unrestricted_drink: ['ingredient_excluded', 'composition_unknown'],
  dropping_exclusions_accepts_forbidden_soup: true, database_accesses: databaseAccesses,
  scope_fix: 'blocked_on_orders_interface', live: 'not_verified' }, null, 2));
