import { sha256 } from './bundle.mjs';
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
};
export function pointer(value, path) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('invalid binding pointer');
  return path.slice(1).split('/').reduce((item, segment) => {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    return item && typeof item === 'object' && Object.hasOwn(item, key) ? item[key] : undefined;
  }, value);
}
/** Local probe guard only. Production keys/fingerprints must be bound durably in PG. */
export function createArgumentGuard() {
  const keys = new Map();
  return step => {
    const key = pointer(step.arguments, step.binding?.keyPointer);
    const correlation = pointer(step.arguments, step.binding?.correlationPointer);
    if (typeof key !== 'string' || !key || typeof correlation !== 'string' || !correlation) throw new Error('missing exact key/correlation');
    const fingerprint = sha256(JSON.stringify(canonical(step.arguments)));
    const allowed = !keys.has(key) || keys.get(key) === fingerprint;
    if (allowed) keys.set(key, fingerprint);
    return { allowed, key, correlation };
  };
}
/** The only network seam. Blocks an implicit SDK tool replay before fetch. */
export function createObservedFetch({ endpoint, timeoutMs, currentCall, currentLoss, clearLoss, record, fetchImpl = globalThis.fetch }) {
  const sentCalls = new Set();
  return async (input, init) => {
    const callId = currentCall();
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (target.origin !== endpoint.origin || target.pathname !== endpoint.pathname || target.search) throw new Error('transport target escaped authorized endpoint');
    let rpc;
    if (typeof init?.body === 'string') {
      try { rpc = JSON.parse(init.body); } catch { /* SDK reports protocol errors. */ }
    }
    if (init?.method === 'POST' && (!rpc || Array.isArray(rpc) || typeof rpc.method !== 'string')) throw new Error('uninspectable MCP POST');
    if (rpc?.method === 'tools/call') {
      if (sentCalls.has(callId)) {
        record({ layer: 'boundary', callId, method: 'tools/call', outcome: 'implicit_replay_blocked' });
        throw new Error('implicit tool replay blocked');
      }
      sentCalls.add(callId);
    }
    record({ layer: 'http', callId, method: init?.method ?? 'GET', outcome: 'send', rpc });
    const response = await fetchImpl(input, { ...init, redirect: 'error', signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(timeoutMs)]) });
    record({ layer: 'http', callId, method: init?.method ?? 'GET', outcome: 'response', status: response.status });
    if (currentLoss() === callId && rpc?.method === 'tools/call') {
      clearLoss();
      await response.body?.cancel();
      record({ layer: 'fault', callId, method: 'drop-response', outcome: 'response_discarded', status: response.status });
      throw new Error('operator-injected response loss');
    }
    return response;
  };
}
