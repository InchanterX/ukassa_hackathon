export type PersistenceErrorCode = 'not_found' | 'state_conflict' | 'stale_version' | 'idempotency_conflict' | 'confirmation_required' | 'reservation_invalid' | 'currency_mismatch' | 'invalid_money' | 'overflow';
/** Safe codes; SQL/provider diagnostics must not be sent to a client. */
export class DomainError extends Error {
  constructor(public readonly code: PersistenceErrorCode) { super(code); this.name = 'DomainError'; }
}
