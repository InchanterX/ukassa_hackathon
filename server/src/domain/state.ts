export type OrderState = 'awaiting_confirmation' | 'awaiting_payment' | 'paid_pending_business' | 'paid_confirmed' | 'canceled' | 'requires_review';
export type AttemptState = 'created' | 'pending' | 'unknown' | 'succeeded' | 'canceled' | 'failed_to_create';
export type ReservationState = 'active' | 'committed' | 'released' | 'expired';
export type RefundState = 'pending' | 'succeeded' | 'canceled';
export type DeliveryState = 'pending' | 'processing' | 'delivered' | 'needs_retry';
export type IntentState = 'prepared' | 'processing' | 'unknown' | 'completed' | 'failed';
export const paymentBarrierStates: readonly AttemptState[] = ['created', 'pending', 'unknown', 'succeeded'];
