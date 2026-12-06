import type { Intent, IntentStep, IntentToken, OrderContext } from '../../platform/persistence/ports.js';
import { canonicalPlan, sha256 } from '../plan/index.js';
import type { OperationName } from '../plan/types.js';

// Plan step IDs start with a letter, so this durable server metadata cannot collide.
export const BROWSER_INPUT_STEP = '__browser_input';
export interface CartOrigin { cartId: string; revision: string; requestFingerprint: string }
export const executionFingerprint = (input: unknown, cart?: CartOrigin) => sha256(canonicalPlan(cart ? { input, cart } : input));
export interface PolicyRequest {
  /** Trusted browser cart snapshot; never accepted in normalized tool input. */
  cart?: CartOrigin;
  operation: OperationName;
  input: unknown;
  argsFingerprint: string;
  storeId: string;
  integrationVersionId: string;
  /** Authenticated owner/worker, constructed by server entrypoints. Never model arguments. */
  principal: OrderContext;
}
export interface GuardedIntent {
  intent: Intent;
  steps: IntentStep[];
  context: Readonly<Record<string, unknown>>;
}
/** Shared orders owner, used identically by browser, agent, MCP and workers.
 * prepare MUST authorize owner/store/version/reservation, persist/retrieve immutable
 * key+args under the logical-order lock, and reject payment barriers before HTTP.
 * context IDs come from that intent; worker events come from immutable outbox data.
 * complete MUST atomically recheck intent revision/fence and apply its own original
 * snapshot/reservation + saved result + completed status. It must not use current
 * version in place of the intent's version. No network inside either transaction.
 * A missing port always fails closed; authenticated adapters cannot select a policy.
 */
export interface OrdersPolicy {
  prepare(request: PolicyRequest): Promise<GuardedIntent>;
  authorizeRead(request: PolicyRequest): Promise<Readonly<Record<string, unknown>>>;
  complete(request: PolicyRequest, guard: GuardedIntent, token: IntentToken, result: unknown): Promise<void>;
}
