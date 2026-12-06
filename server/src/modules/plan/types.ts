import type { UkassaDeclarativeIntegrationPlanV1 } from '../../generated/integration-plan.js';

export type Plan = UkassaDeclarativeIntegrationPlanV1;
export type OperationName = keyof Plan['operations'];
export type Purpose = 'search' | 'detail' | 'prepare' | 'get' | 'cancel' | 'events' | 'history';
export interface Diagnostic { code: string; field: string; operation?: string; step?: string; message: string }
export interface Limits {
  planBytes: number; sourceBytes: number; depth: number; expressions: number;
  steps: number; milliseconds: number; branches: number;
}
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  planBytes: 262144, sourceBytes: 2097152, depth: 32, expressions: 2000,
  steps: 12, milliseconds: 1000, branches: 128,
});
export interface BindingEvidence {
  location: 'header' | 'query' | 'body'; field: string;
  /** Reference to a reviewed guarantee, not a model assertion. */
  evidence: string;
}
export interface EventFieldEvidence {
  /** JSON Pointer in this HTTP step's response, reviewed against source docs/behavior. */
  path: string; evidence: string;
  enum_map?: Record<string, string | number | boolean>;
}
export interface OperationPolicy {
  purposes: Purpose[];
  acknowledgements?: {
    payment?: Partial<Record<'event_id' | 'result' | 'fulfillment_outcome' | 'reservation_status' | 'reason', EventFieldEvidence>>;
    refund?: Partial<Record<'event_id' | 'result', EventFieldEvidence>>;
  };
  idempotency?: BindingEvidence[];
}
export interface ValidationContext {
  /** Exact persisted source bytes. Never serialize a parsed document to compute these hashes. */
  openapi: Uint8Array | string;
  docs?: Uint8Array | string;
  /** Trusted server configuration, never accepted from the plan or model. */
  operationPolicy: Record<string, OperationPolicy>;
  /** Authoritative dependencies for this installation; defaults to no dependencies. */
  dependencies?: Partial<Record<OperationName, OperationName[]>>;
  limits?: Partial<Limits>;
  /** Monotonic clock seam for deterministic deadline tests. */
  now?: () => number;
}
export interface ValidationReport {
  valid: boolean; diagnostics: Diagnostic[];
  openapi_sha256?: string; docs_sha256?: string; plan_digest?: string; canonical_plan?: string;
  capabilities: Partial<Record<OperationName, { enabled: boolean; reasons: string[]; depends_on: OperationName[] }>>;
}
export class InvalidPlan extends Error {
  readonly code = 'invalid_plan';
  constructor(readonly report: ValidationReport) { super('Plan validation failed'); }
}
