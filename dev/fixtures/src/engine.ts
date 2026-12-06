import { canonical, Failure, hardenMaps, journal, requireValue, role, save, state, textId, type Data } from './state.js';
import { storeMutation } from './store.js';
import { paymentMutation } from './payment.js';
const waiters = new Map<string, Set<() => void>>();
let stopping = false;
export function stopBarriers() {
  stopping = true;
  for (const waiting of waiters.values()) for (const resolve of waiting) resolve();
  waiters.clear();
}
export function releaseBarrier(id: string) {
  const barrier = state.barriers[id];
  requireValue(barrier, 'barrier_not_found', 404);
  barrier.status = 'released'; save();
  for (const resolve of waiters.get(id) ?? []) resolve();
  waiters.delete(id);
  return barrier;
}
export function clearBarriers() { for (const id of waiters.keys()) releaseBarrier(id); }
async function gate(phase: string, path: string, key: string, body: Data, result?: Data) {
  const match = Object.values(state.barriers).find((b: any) => b.status !== 'released' && b.phase === phase && b.path === path && (!b.key || b.key === key)) as Data | undefined;
  if (!match) return;
  match.status = 'waiting';
  match.arrivals = (match.arrivals ?? 0) + 1;
  match.requests ??= [];
  match.requests.push({ key, input: structuredClone(body), ...(result ? { result: structuredClone(result) } : {}) });
  journal(`barrier_${phase}`, path, key, body, result); save();
  await new Promise<void>(resolve => { const set = waiters.get(match.id) ?? new Set(); set.add(resolve); waiters.set(match.id, set); });
}
export async function execute(path: string, body: Data, key: string): Promise<Data> {
  requireValue(textId(key), 'idempotency_key_required');
  const scope = `${path}:${key}`, fingerprint = canonical(body);
  const generation = state.generation;
  journal('received', path, key, body); save();
  await gate('before_effect', path, key, body);
  requireValue(!stopping, 'fixture_shutdown', 503);
  requireValue(state.generation === generation, 'fixture_was_reset', 409);
  if (state.faults.outage) throw new Failure(503, 'synthetic_outage');
  const prior = state.keys[scope];
  let result: Data;
  if (prior) {
    if (prior.fingerprint !== fingerprint) { journal('conflict', path, key, body); save(); throw new Failure(409, 'idempotency_conflict'); }
    result = structuredClone(prior.result); journal('replay', path, key, body, result); save();
  } else {
    // No await inside the state effect + idempotency + journal commit.
    const before = structuredClone(state);
    try {
      result = role.startsWith('store-') ? storeMutation(path, body, key) : paymentMutation(path, body, key);
      state.keys[scope] = { fingerprint, result: structuredClone(result) };
      state.effects.push({ path, key }); journal('effect', path, key, body, result); save();
    } catch (error) {
      Object.assign(state, before); hardenMaps(); journal('rejected', path, key, body, { error: error instanceof Failure ? error.code : 'invalid_request' }); save(); throw error;
    }
  }
  await gate('after_effect', path, key, body, result);
  requireValue(!stopping, 'fixture_shutdown', 503);
  requireValue(state.generation === generation, 'fixture_was_reset', 409);
  if (state.faults.lost_reply || (path === '/events' && state.faults.lost_ack)) {
    journal('reply_lost', path, key, body, result); save(); throw new Failure(599, 'synthetic_reply_lost');
  }
  if (path === '/events' && state.faults.contradictory_ack && body.type === 'payment.succeeded') return { ...result, fulfillment_outcome: 'fulfilled', reservation_status: 'released' };
  return structuredClone(result);
}
