import type { MoneyJSON, MoneyLine } from '../../domain/money.js';
import type { AttemptState, DeliveryState, IntentState, OrderState, RefundState } from '../../domain/state.js';

/** Constructed by authenticated server code, never from model/tool owner arguments. */
export interface OwnerContext { kind: 'owner'; storeId: string; principalId: string }
/** Workers are store-scoped and do not depend on guest credential/session lifetime. */
export interface ServiceContext { kind: 'financial-worker'; storeId: string }
export type OrderContext = OwnerContext | ServiceContext;
export interface LogicalOrder {
  id: string; store_id: string; principal_id: string; current_version_id: string | null;
  paid_version_id: string | null; revision: string; status: OrderState;
}
export interface VersionInput {
  id: string; externalOrderId: string; integrationVersionId: string; lines: MoneyLine[];
  fulfillment: Record<string, unknown>; total: MoneyJSON; charges?: MoneyJSON[];
  storeVersion?: string; reservationId: string; reservationExpiresAt: Date; fingerprint: string;
}
export interface AttemptInput {
  id: string; versionId: string; revision: string; fingerprint: string; provider: string;
  operationKey: string; correlation: string; argsFingerprint: string; total: MoneyJSON;
  /** Minimum remaining store reservation window required by the verified provider contract. */
  minimumReserveMs: number;
}
export interface Attempt {
  id: string; logical_order_id: string; order_version_id: string; provider: string;
  operation_key: string; correlation: string; args_fingerprint: string;
  provider_payment_id: string | null; expected_minor: string; currency: string; status: AttemptState;
}
export interface IntentInput {
  id: string; versionId?: string; reservationVersionId?: string; integrationVersionId: string;
  tool: string; operationKey: string; argsFingerprint: string;
  /** Mutating cancel affects the entire logical order, regardless of original
   * version/reservation bindings. Other mutations affect those targets, or the
   * whole order when versionId is absent. Unresolved effects survive edits/timeouts.
   */
  scope: 'prepare' | 'reprepare' | 'cancel' | 'payment'; mutates: boolean; revision: string;
}
export interface Intent {
  id: string; logical_order_id: string; order_version_id: string | null; reservation_version_id: string | null;
  store_id: string; integration_version_id: string; tool: string; operation_key: string;
  revision: string; fence: string; status: IntentState; result: unknown;
  args_fingerprint: string; scope: IntentInput['scope']; mutates: boolean;
}
export interface IntentToken { id: string; revision: string; fence: string }
export interface IntentStep {
  id: string; stepId: string; derivedKey: string; argsFingerprint: string; status: IntentState; result: unknown;
}
/** Verified original-operation outcome, obtained outside SQL. Never applies to the current order. */
export interface VerifiedIntentResolution {
  status: 'completed' | 'failed'; evidenceRef: string; result: unknown;
  steps?: (IntentStep & { status: 'completed' | 'failed' })[];
}
export interface VerifiedPayment {
  attemptId: string; providerPaymentId: string; correlation: string; amount: MoneyJSON; evidenceRef: string;
}
export interface VerifiedRefund {
  id: string; attemptId: string; providerRefundId: string; amount: MoneyJSON; status: RefundState;
  evidenceRef: string; providerOccurredAt?: Date;
}
export type JobTable = 'outbox' | 'reconciliation_jobs';
export interface Lease {
  id: string; logicalOrderId: string; leaseToken: string; leaseUntil: Date;
  payload: unknown; type?: 'payment.succeeded' | 'refund.succeeded';
}
export interface PaymentAck {
  event_id: string; result: 'processed' | 'already_processed';
  fulfillment_outcome: 'fulfilled' | 'cannot_fulfill'; reservation_status: 'committed' | 'released' | 'expired'; reason?: string;
}
export interface RefundAck { event_id: string; result: 'processed' | 'already_processed' }
export interface PersistencePort {
  createOrder(ctx: OwnerContext, orderId: string, conversationId?: string): Promise<LogicalOrder>;
  readOrder(ctx: OwnerContext, orderId: string): Promise<LogicalOrder>;
  saveVersion(ctx: OwnerContext, orderId: string, revision: string, version: VersionInput): Promise<LogicalOrder>;
  confirmVersion(ctx: OwnerContext, orderId: string, revision: string, versionId: string, fingerprint: string): Promise<void>;
  beginAttempt(ctx: OwnerContext, orderId: string, input: AttemptInput): Promise<{ attempt: Attempt; inserted: boolean }>;
  prepareIntent(ctx: OwnerContext, orderId: string, input: IntentInput): Promise<{ intent: Intent; inserted: boolean }>;
  /** Read original durable identities/results, including terminal intents, without claiming/replaying work. */
  readIntent(ctx: OrderContext, orderId: string, intentId: string): Promise<{ intent: Intent; steps: IntentStep[] }>;
  fenceIntent(ctx: OrderContext, orderId: string, token: IntentToken): Promise<Intent>;
  finishIntent(ctx: OrderContext, orderId: string, token: IntentToken, status: 'completed' | 'failed' | 'unknown', result: unknown): Promise<void>;
  saveStep(ctx: OrderContext, orderId: string, token: IntentToken, step: IntentStep): Promise<void>;
  /** CAS on the intent's immutable revision/current fence, even after an order edit.
   * Atomically records evidence/steps and advances the fence; terminal intents reject writes.
   * Does not authorize a resend or change any order/version/reservation/financial state.
   */
  reconcileIntent(ctx: ServiceContext, orderId: string, token: IntentToken, resolution: VerifiedIntentResolution): Promise<Intent>;
  applyVerifiedSuccess(ctx: OrderContext, orderId: string, payment: VerifiedPayment): Promise<void>;
  applyVerifiedRefund(ctx: OrderContext, orderId: string, refund: VerifiedRefund): Promise<void>;
  claim(ctx: ServiceContext, table: JobTable, limit: number, leaseMs: number): Promise<Lease[]>;
  retry(ctx: ServiceContext, table: JobTable, lease: Lease, nextAt: Date, safeErrorCode: string): Promise<void>;
  acknowledge(ctx: ServiceContext, lease: Lease, ack: PaymentAck | RefundAck): Promise<void>;
  finishReconciliation(ctx: ServiceContext, lease: Lease, result: unknown): Promise<void>;
}
export type { DeliveryState };
