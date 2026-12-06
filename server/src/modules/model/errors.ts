export type StopReason = 'input_limit' | 'context_limit' | 'step_limit' | 'time_limit' | 'session_tokens' | 'session_cost'
  | 'canceled' | 'rate_limit' | 'dependency_unavailable' | 'unauthenticated' | 'model_unconfigured'
  | 'model_http_error' | 'model_protocol_error' | 'model_output_limit' | 'tool_failed' | 'invalid_request';
/** Only stable codes cross the boundary; provider bodies, URLs and errors are never diagnostics. */
export class ModelError extends Error {
  constructor(readonly code: StopReason) { super(code); }
}
