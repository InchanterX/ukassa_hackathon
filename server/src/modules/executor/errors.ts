export type ExecutorCode = 'invalid_request' | 'invalid_plan' | 'unsupported_capability' | 'dependency_unavailable' | 'upstream_invalid' | 'operation_unknown' | 'destination_denied' | 'limit_exceeded' | 'state_conflict' | 'stale_version' | 'idempotency_conflict';
/** Never wrap upstream messages, URLs, headers, response bodies, or SQL diagnostics. */
export class ExecutorError extends Error {
  constructor(readonly code: ExecutorCode) { super(code); this.name = 'ExecutorError'; }
}
