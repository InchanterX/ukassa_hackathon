/** Single-writer synthetic state. Mount FIXTURE_STATE_PATH for container replacement. */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export type Data = Record<string, any>;
export const role = process.env.ROLE ?? '';
if (!['store-a', 'store-b', 'model', 'payment-mcp'].includes(role)) throw new Error('Unsupported fixture ROLE');
export const seed = JSON.parse(readFileSync(process.env.FIXTURE_SEED_PATH ?? 'dev/checks/fixtures-seed.json', 'utf8'));
export const extra = JSON.parse(readFileSync('dev/fixtures/data/scenarios.json', 'utf8'));
const file = process.env.FIXTURE_STATE_PATH ?? `/tmp/ukassa-fixture-${role}.json`;
export let state: Data;
export function hardenMaps() {
  for (const name of ['orders', 'estimates', 'events', 'keys', 'payments', 'refunds', 'refund_inputs', 'barriers', 'inventory']) {
    state[name] ??= {};
    Object.setPrototypeOf(state[name], null);
  }
}
export function save() {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(`${file}.tmp`, 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(`${file}.tmp`, file);
  const dir = openSync(dirname(file), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
export function reset() {
  const generation = (state?.generation ?? 0) + 1;
  const catalog = structuredClone(seed);
  catalog.products.push(...structuredClone(extra.edge_products));
  for (const product of catalog.products) Object.assign(product, extra.product_details[product.id] ?? {});
  state = { format: 2, generation, role, seed: catalog, now: seed.now, faults: {}, features: structuredClone(extra.features),
    effects: [], journal: [], orders: {}, estimates: {}, events: {}, keys: {}, payments: {}, refunds: {}, callbacks: [], barriers: {},
    inventory: Object.fromEntries(catalog.products.map((p: Data) => [p.id, { available: p.stock, reserved: 0, committed: 0 }])),
    counters: { reserve: 0, release: 0, stock: 0, stock_units: 0, delivery: 0, fulfillment: 0, provider: 0, refund: 0, refunded_minor: '0', model: 0, callback: 0 } };
  hardenMaps(); save();
}
if (existsSync(file)) {
  state = JSON.parse(readFileSync(file, 'utf8'));
  if (state.format !== 2 || state.role !== role) throw new Error('Incompatible fixture state; explicitly reset/remove disposable state');
  hardenMaps();
} else reset();
export function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export class Failure extends Error {
  constructor(public status: number, public code: string) { super(code); }
}
export function requireValue(condition: unknown, code: string, status = 400): asserts condition {
  if (!condition) throw new Failure(status, code);
}
export function textId(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256; }
export function money(value: Data): bigint {
  requireValue(value && value.currency === 'RUB' && typeof value.minor === 'string' && /^(0|[1-9][0-9]{0,17})$/.test(value.minor), 'invalid_money');
  return BigInt(value.minor);
}
export function rub(value: bigint): Data { return { minor: String(value), currency: 'RUB' }; }
export function journal(action: string, path: string, key: string, input: Data = {}, result: Data = {}) {
  state.journal.push({ sequence: state.journal.length + 1, at: state.now, action, path, key,
    logical_order_id: result.logical_order_id ?? input.logical_order_id ?? input.local_order_id ?? null,
    version_id: result.version_id ?? input.order_version_id ?? input.version_id ?? null,
    event_id: result.event_id ?? input.event_id ?? null, reservation_id: result.reservation_id ?? input.reservation_id ?? state.orders[input.external_order_id]?.reservation_id ?? null,
    estimate_key: result.estimate_key ?? input.estimate_key ?? null, counters: structuredClone(state.counters),
    input: structuredClone(input), result: structuredClone(result) });
}
