import type { ServerModule } from '../../ports.js';
import { validateAttempt, type PaymentAttempt, type PaymentSnapshot } from './validation.js';
export * from './validation.js';

export const missingPaymentEvidence = [
  'operator artifact receipt or authorized network runner with explicit test profile and scoped secret mount',
  'real MCP tools/list and tools/call create_payment schema/input/result/transport traces',
  'correlated repeated-create and lost-response recovery with one independently observed effect',
  'SDK/transport/proxy retry boundaries and same-key changed-args rejection',
  'authenticated status, paginated refund discovery and missed-notification recovery',
  'callback authenticity including fake/mismatched rejection and separate payment expiry',
  'reviewed actual tool/field mapping bound to the evidence digest',
] as const;
export interface PaymentCapabilities {
  verified: false;
  checkout: false;
  evidenceRef: null;
  guarantees: Record<'correlation' | 'idempotency' | 'recovery' | 'status' | 'refunds' | 'authenticity' | 'expiry' | 'safeRetries', false>;
  missing: readonly string[];
}
export interface PaymentProvider {
  capabilities(): PaymentCapabilities;
  create(attempt: PaymentAttempt): Promise<{ kind: 'unknown'; reason: 'payment_contract_unverified'; sent: false }>;
  reconcile(attempt: PaymentAttempt): Promise<{ kind: 'unresolved'; reason: 'payment_contract_unverified' }>;
  refunds(payment: PaymentSnapshot, cursor?: string): Promise<{ verified: false; snapshots: readonly []; complete: false; reason: 'payment_contract_unverified' }>;
  verifyNotification(request: { rawBody: Uint8Array; headers: Record<string, string | undefined> }): Promise<{ kind: 'rejected'; reason: 'payment_contract_unverified' | 'notification_too_large' }>;
}
/**
 * Deliberately unavailable until actual MCP evidence establishes a binding.
 * No fixture/direct API fallback and no implicit SDK retries. The caller owns
 * durable key/fingerprint binding and the logical-order uniqueness barrier.
 * An incomplete/empty read can never produce definiteNotCreated.
 */
export function createPaymentProvider(options: { publicOrigin: string; currencies?: readonly string[] }): PaymentProvider {
  const currencies = options.currencies ?? ['RUB'];
  return {
    capabilities: () => ({
      verified: false, checkout: false, evidenceRef: null,
      guarantees: { correlation: false, idempotency: false, recovery: false, status: false, refunds: false, authenticity: false, expiry: false, safeRetries: false },
      missing: [...missingPaymentEvidence],
    }),
    async create(attempt) {
      validateAttempt(attempt, options.publicOrigin, currencies);
      return { kind: 'unknown', reason: 'payment_contract_unverified', sent: false };
    },
    async reconcile(attempt) {
      validateAttempt(attempt, options.publicOrigin, currencies);
      return { kind: 'unresolved', reason: 'payment_contract_unverified' };
    },
    async refunds() {
      return { verified: false, snapshots: [], complete: false, reason: 'payment_contract_unverified' };
    },
    async verifyNotification(request) {
      return { kind: 'rejected', reason: request.rawBody.byteLength > 65536 ? 'notification_too_large' : 'payment_contract_unverified' };
    },
  };
}
declare module 'fastify' {
  interface FastifyInstance { paymentProvider: PaymentProvider }
}
const module: ServerModule = {
  name: 'payment-provider',
  async register(app, config) { app.decorate('paymentProvider', createPaymentProvider({ publicOrigin: config.publicOrigin })); },
};
export default module;
