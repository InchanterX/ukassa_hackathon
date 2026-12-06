import { retryDelayMs } from '../../platform/persistence/jobs.js';
import type { Lease, ServiceContext } from '../../platform/persistence/ports.js';
import { OutboxRepository, type Delivery } from './repository.js';

export type DeliverEvent = (delivery: Delivery, context: ServiceContext, signal: AbortSignal) => Promise<unknown>;
export interface WorkerOptions {
  batchSize?: number; leaseMs?: number; timeoutMs?: number; pollMs?: number;
  baseDelayMs?: number; capDelayMs?: number; random?: () => number;
  onError?: (code: 'outbox_poll_failed') => void;
}
export type DeliveryResult = 'delivered' | 'needs_retry' | 'lease_lost';
const isFenceError = (error: unknown) => (error as { code?: string })?.code === 'state_conflict';

/** Each replica polls PG. An in-process lock only avoids overlapping its own
 * ticks; PostgreSQL leases and monotonically increasing fences own correctness.
 */
export class OutboxWorker {
  private readonly options: Required<Omit<WorkerOptions, 'onError'>> & Pick<WorkerOptions, 'onError'>;
  private readonly context: ServiceContext;
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<DeliveryResult[]>;
  private controller = new AbortController();
  private running = false;
  constructor(private readonly repository: OutboxRepository, context: ServiceContext, private readonly deliver: DeliverEvent, options: WorkerOptions = {}) {
    this.context = { ...context };
    this.options = { batchSize: 10, leaseMs: 60000, timeoutMs: 45000, pollMs: 1000, baseDelayMs: 1000, capDelayMs: 300000, random: Math.random, ...options };
    const o = this.options;
    if (context.kind !== 'financial-worker' || !context.storeId || ![o.batchSize, o.leaseMs, o.timeoutMs, o.pollMs, o.baseDelayMs, o.capDelayMs].every(n => Number.isSafeInteger(n) && n > 0)
      || o.batchSize > 100 || o.leaseMs > 3600000 || o.timeoutMs >= o.leaseMs || o.capDelayMs < o.baseDelayMs) throw new TypeError('Invalid outbox worker configuration');
  }
  runOnce(): Promise<DeliveryResult[]> {
    this.active ??= this.tick().finally(() => { this.active = undefined; });
    return this.active;
  }
  private async tick(): Promise<DeliveryResult[]> {
    if (this.controller.signal.aborted) return [];
    const leases = await this.repository.claim(this.context, this.options.batchSize, this.options.leaseMs);
    const results = await Promise.allSettled(leases.map(lease => this.process(lease)));
    const failure = results.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    return results.map(result => (result as PromiseFulfilledResult<DeliveryResult>).value);
  }
  private async process(lease: Lease): Promise<DeliveryResult> {
    let attempts = 1;
    let code = 'delivery_unavailable';
    try {
      const delivery = await this.repository.prepare(this.context, lease);
      attempts = delivery.attempts;
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.options.timeoutMs)]);
      signal.throwIfAborted();
      const ack = await this.deliver(structuredClone(delivery), { ...this.context }, signal);
      code = 'invalid_ack';
      await this.repository.acknowledge(this.context, lease, ack);
      return 'delivered';
    } catch {
      // Never persist upstream text, URLs, credentials or payloads as errors.
      try {
        const delay = Math.max(1, retryDelayMs(Math.max(0, attempts - 1), this.options.baseDelayMs, this.options.capDelayMs, this.options.random));
        await this.repository.retry(this.context, lease, delay, code);
        return 'needs_retry';
      } catch (retryError) {
        if (isFenceError(retryError)) return 'lease_lost';
        // A DB outage leaves processing recoverable by lease expiry.
        throw retryError;
      }
    }
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    const poll = async () => {
      try { await this.runOnce(); } catch { this.options.onError?.('outbox_poll_failed'); }
      if (this.running) { this.timer = setTimeout(() => { void poll(); }, this.options.pollMs); this.timer.unref(); }
    };
    void poll();
  }
  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    this.controller.abort();
    await this.active?.catch(() => undefined);
  }
}
