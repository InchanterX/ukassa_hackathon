import { readFile, stat } from 'node:fs/promises';
import { DomainError } from '../../domain/errors.js';
import type { CartOrigin } from './policy.js';
import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { SecurityRuntime } from '../../platform/security/runtime.js';
import type { Identity } from '../../platform/security/primitives.js';
import { SecurityError } from '../../platform/security/primitives.js';
import type { ValidationContext } from '../plan/types.js';
import { canonicalPlan, sha256 } from '../plan/index.js';
import { createPostgresExecutor, type ExecutorConfig } from './index.js';
import { ExecutorError } from './errors.js';

export const buyerTools = ['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order'] as const;
export type BuyerTool = typeof buyerTools[number];
/** Server-owned, mounted configuration. None of these fields are tool arguments. */
export interface ExecutorBindings {
  plan: string;
  validation: ValidationContext;
  config: ExecutorConfig;
}
export interface BoundStoreTools {
  execute(tool: BuyerTool, input: unknown, signal?: AbortSignal): Promise<unknown>;
}
export interface StoreTools {
  /** Agent/model tool dispatch is bound to the authenticated browser request. */
  forBrowser(request: FastifyRequest, cart: CartOrigin): BoundStoreTools;
  forAgent(request: FastifyRequest): BoundStoreTools;
  forMachine(request: FastifyRequest): BoundStoreTools;
}

export async function mountedBindings(path: string | undefined): Promise<ExecutorBindings | undefined> {
  if (!path) return undefined;
  // Operator-owned local Secret/config mount only; never fetch a request-selected URL.
  const maximum = 5 * 1024 * 1024;
  const info = await stat(path);
  if (!info.isFile() || info.size > maximum) throw new Error('Invalid executor bindings');
  const bytes = await readFile(path);
  if (bytes.length > maximum) throw new Error('Invalid executor bindings');
  return JSON.parse(bytes.toString('utf8')) as ExecutorBindings;
}

/** A single production executor/policy per module. Adapters get request-bound
 * callbacks, never a choice of principal, policy, URL, credentials or plan.
 */
export function authenticatedTools(pool: Pool, security: SecurityRuntime, supplied?: ExecutorBindings): StoreTools {
  const bindings = supplied && structuredClone(supplied);
  if (bindings && bindings.config.storeId !== security.storeId) throw new Error('Executor store mismatch');
  const executor = bindings && createPostgresExecutor(bindings.plan, bindings.validation, bindings.config, pool);
  const bind = (identity: Identity, cart?: CartOrigin): BoundStoreTools => {
    identity = structuredClone(identity);
    const principal = { kind: 'owner' as const, storeId: identity.storeId, principalId: identity.principalId };
    return Object.freeze({ async execute(tool: BuyerTool, input: unknown, signal?: AbortSignal) {
      if (!buyerTools.includes(tool)) throw new ExecutorError('unsupported_capability');
      // A long agent run / retained MCP transport cannot outlive revocation.
      await security.repository.liveGuest(pool, identity);
      if (!bindings || !executor) throw new ExecutorError('dependency_unavailable');
      const active = (await pool.query(`SELECT plan,plan_digest,source_checksum FROM integration_versions
        WHERE id=$1 AND store_id=$2 AND status='active'`, [bindings.config.integrationVersionId, security.storeId])).rows[0];
      const digest = sha256(canonicalPlan(JSON.parse(bindings.plan)));
      if (!active || active.plan_digest !== digest || sha256(canonicalPlan(active.plan)) !== digest
        || active.source_checksum !== sha256(bindings.validation.openapi)) throw new ExecutorError('dependency_unavailable');
      return executor.execute(tool, input, principal, signal, cart);
    } });
  };
  return Object.freeze({
    forBrowser(request: FastifyRequest, cart: CartOrigin) { return bind(security.guest(request), structuredClone(cart)); },
    forAgent(request: FastifyRequest) { return bind(security.guest(request)); },
    forMachine(request: FastifyRequest) { return bind(security.machine(request)); },
  });
}

/** Safe errors shared by HTTP and standard MCP isError envelopes. */
export function executionError(error: unknown, requestId: string) {
  const code = error instanceof ExecutorError || error instanceof SecurityError || error instanceof DomainError
    ? error.code : 'dependency_unavailable';
  const status = error instanceof SecurityError ? error.statusCode
    : code === 'not_found' ? 404 : ['state_conflict', 'stale_version', 'idempotency_conflict', 'operation_unknown'].includes(code) ? 409
    : code === 'invalid_request' ? 400 : code === 'unsupported_capability' ? 422
    : ['upstream_invalid', 'destination_denied', 'invalid_plan'].includes(code) ? 502 : 503;
  return { status, body: { error: { code, message: code, request_id: requestId, retryable: status === 503 } } };
}
