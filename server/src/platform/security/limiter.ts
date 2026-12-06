import { SecurityError, scopedKey } from './primitives.js';

export interface RedisLimitClient {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}
// Redis's clock is shared by replicas. Tokens refill continuously; a single script
// observes/debits the bucket and bounds key retention. No process-local fallback.
const BUCKET = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + tonumber(t[2]) / 1000
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2]) / 60000
local prev = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = math.min(cap, tonumber(prev[1]) or cap)
local at = tonumber(prev[2]) or now
 tokens = math.min(cap, tokens + math.max(0, now - at) * rate)
local allowed = 0
if tokens >= 1 then tokens = tokens - 1; allowed = 1 end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'at', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate) + 60000)
return allowed
`;
export class DistributedLimiter {
  constructor(private readonly redis: RedisLimitClient, private readonly timeoutMs = 2000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('Invalid limiter timeout');
  }
  async consume(namespace: string, storeId: string, principalId: string, perMinute = 30, burst = 10, integrationId = 'security'): Promise<void> {
    if (![perMinute, burst].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid limiter configuration');
    let allowed: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      allowed = await Promise.race([
        this.redis.eval(BUCKET, {
          keys: [scopedKey(namespace, storeId, integrationId, principalId)], arguments: [String(burst), String(perMinute)],
        }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Limiter timeout')), this.timeoutMs); }),
      ]);
    } catch { throw new SecurityError(503, 'dependency_unavailable'); }
    finally { if (timer) clearTimeout(timer); }
    if (allowed === 0) throw new SecurityError(429, 'limit_exceeded');
    if (allowed !== 1) throw new SecurityError(503, 'dependency_unavailable');
  }
}
