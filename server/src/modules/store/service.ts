import '../executor/index.js';
import type { FastifyRequest } from 'fastify';
import type { PriceHistory, ProductInput, ProductOutput, SearchInput, SearchOutput } from '../../generated/store-tools.js';
import type { Identity } from '../../platform/security/primitives.js';
import { notFound } from '../../platform/security/primitives.js';
import type { SecurityRuntime } from '../../platform/security/runtime.js';
import type { IntegrationService } from '../integration/service.js';
import type { ExecutorConfig } from '../executor/index.js';
import { ExecutorError } from '../executor/errors.js';
import { validateInput, validateOutput } from '../executor/runtime.js';
import { buyerTools, type BuyerTool, type BoundStoreTools, type StoreTools } from '../executor/service.js';
import type { CartOrigin } from '../executor/policy.js';
import type { Plan } from '../plan/types.js';
import { StoreRepository } from './repository.js';
import { consumes, product, validDate } from './validation.js';

export interface StoreOptions {
  resultTtlSeconds: number;
  priceHistoryEnabled: boolean;
  /** Filters over fields guaranteed by the validated normalized Product schema. */
  supportedFilters: readonly string[];
  execution: Pick<ExecutorConfig, 'authHeaders' | 'replay' | 'limits'>;
}

/** Integration selects validated HTTP mappings; the shared executor owns all
 * order effects. This facade owns only personal catalogue views and provenance.
 */
export class StoreService {
  readonly repository: StoreRepository;
  constructor(private readonly security: SecurityRuntime, private readonly integration: () => IntegrationService | undefined,
    private readonly options: StoreOptions) {
    this.repository = new StoreRepository(security.repository, security.dialogueSeconds);
  }

  private backend(): IntegrationService {
    const backend = this.integration();
    if (!backend) throw new ExecutorError('dependency_unavailable');
    return backend;
  }

  private async active(owner: Identity): Promise<{ id: string; plan: Plan }> {
    await this.security.repository.liveGuest(this.repository.pool, owner);
    const active = (await this.repository.pool.query<{ id: string; plan: Plan }>(`SELECT id,plan FROM integration_versions
      WHERE store_id=$1 AND status='active'`, [owner.storeId])).rows[0];
    if (!active) throw new ExecutorError('dependency_unavailable');
    return active;
  }

  private async read<T>(owner: Identity, id: string, operation: 'search_products' | 'get_product' | 'price_history', input: unknown,
    validate: (output: T) => T, signal?: AbortSignal): Promise<T> {
    const backend = this.backend();
    try {
      const output = await backend.execute(id, operation, input,
        { kind: 'owner', storeId: owner.storeId, principalId: owner.principalId }, this.options.execution, signal);
      validateOutput(operation, output, input, {}, id);
      const checked = validate(structuredClone(output) as T);
      await this.security.repository.liveGuest(this.repository.pool, owner);
      return checked;
    } catch (error) {
      if (error instanceof ExecutorError && error.code === 'upstream_invalid') await backend.repository.drift(id, [operation]);
      throw error;
    }
  }

  async search(owner: Identity, supplied: unknown, signal?: AbortSignal): Promise<SearchOutput> {
    validateInput('search_products', supplied);
    const input = structuredClone(supplied) as SearchInput;
    for (const key of Object.keys(input.filters ?? {})) {
      if (!this.options.supportedFilters.includes(key)) throw new ExecutorError('unsupported_capability');
    }
    if (input.filters?.available !== undefined && typeof input.filters.available !== 'boolean'
      || input.filters?.availability !== undefined && !['available', 'unavailable', 'unknown'].includes(String(input.filters.availability))) throw new ExecutorError('invalid_request');
    if (input.cursor) {
      const next = await this.repository.continuation(owner, input);
      if (next.offset < next.products.length || !next.upstream) {
        return this.repository.saveResult(owner, next.integrationId, input, next.products, this.options.resultTtlSeconds, next.offset, next.expiresAt, next.upstream);
      }
      const selected = await this.backend().repository.get(next.integrationId);
      if (!selected.plan) throw new ExecutorError('dependency_unavailable');
      return this.searchPage(owner, next.integrationId, selected.plan, input, next.upstream, signal, next.expiresAt);
    }
    const selected = await this.active(owner);
    const forwarded: NonNullable<SearchInput['filters']> = {};
    for (const [key, value] of Object.entries(input.filters ?? {})) {
      const path = '/filters/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
      if (consumes(selected.plan, path)) forwarded[key] = value;
      else if (!['availability', 'available'].includes(key)) throw new ExecutorError('unsupported_capability');
    }
    // Buffer one bounded store page. Public cursors reference owner-bound PG
    // state, never expose an upstream cursor or import a complete catalogue.
    const wire: SearchInput = { query: input.query, limit: 100, ...(Object.keys(forwarded).length ? { filters: forwarded } : {}) };
    return this.searchPage(owner, selected.id, selected.plan, input, wire, signal);
  }

  private async searchPage(owner: Identity, integrationId: string, plan: Plan, input: SearchInput, wire: SearchInput,
    signal?: AbortSignal, expiresAt?: Date): Promise<SearchOutput> {
    const output = await this.read<SearchOutput>(owner, integrationId, 'search_products', wire, value => {
      validDate(value.expires_at);
      if (value.next_cursor) {
        if (!consumes(plan, '/cursor')) throw new ExecutorError('unsupported_capability');
        if (value.next_cursor === wire.cursor) throw new ExecutorError('upstream_invalid');
      }
      return { ...value, products: value.products.map(product) };
    }, signal);
    const query = input.query.toLowerCase(), mappedQuery = consumes(plan, '/query');
    const matches = output.products.filter(p => (mappedQuery || [p.name, p.description ?? ''].some(text => text.toLowerCase().includes(query)))
      && (input.filters?.availability === undefined || p.availability === input.filters.availability)
      && (input.filters?.available === undefined || (input.filters.available ? p.availability === 'available' : p.availability === 'unavailable')));
    const deadline = new Date(Math.min(Date.parse(output.expires_at), expiresAt?.getTime() ?? Infinity));
    const upstream = output.next_cursor ? { ...wire, cursor: output.next_cursor } : undefined;
    return this.repository.saveResult(owner, integrationId, input, matches, this.options.resultTtlSeconds, 0, deadline, upstream);
  }

  /** Current detail is a separate immutable selected snapshot, not an update to
   * the search cache. Server agent code can retain selectedSnapshotId in its cart.
   */
  async select(owner: Identity, supplied: unknown, signal?: AbortSignal): Promise<{ output: ProductOutput; selectedSnapshotId: string }> {
    validateInput('get_product', supplied);
    const input = structuredClone(supplied) as ProductInput;
    const active = await this.active(owner);
    await this.repository.knowsProduct(owner, active.id, input.product_id, input.variant_id);
    const wire: ProductInput = consumes(active.plan, '/variant_id', 'get_product') ? input : { product_id: input.product_id };
    const output = await this.read<ProductOutput>(owner, active.id, 'get_product', wire, value => {
      validDate(value.checked_at);
      let detail = product(value.product);
      if (input.variant_id !== undefined && detail.variant_id !== input.variant_id) {
        const variant = detail.variants?.find(v => v.variant_id === input.variant_id);
        if (!variant) throw notFound();
        // Variant price/availability are explicit store data. Product-level
        // composition/characteristics do not prove variant-specific composition.
        const { characteristics, ...base } = detail;
        detail = { ...base, variant_id: variant.variant_id, price: variant.price, availability: variant.availability, ingredients: null };
      }
      return { ...value, product: detail };
    }, signal);
    await this.repository.knowsProduct(owner, active.id, input.product_id, input.variant_id);
    const selectedSnapshotId = await this.repository.saveDetail(owner, active.id, output);
    return { output, selectedSnapshotId };
  }

  async result(owner: Identity, id: string): Promise<SearchOutput> {
    const saved = await this.repository.result(owner, id);
    validateOutput('search_products', saved.result.output, saved.result.input, {}, saved.integration_version_id);
    return saved.result.output;
  }

  async history(owner: Identity, resultId: string, productId: string, signal?: AbortSignal): Promise<PriceHistory> {
    const saved = await this.repository.result(owner, resultId);
    const member = saved.result.output.products.find(p => p.product_id === productId);
    if (!member) throw notFound();
    if (!this.options.priceHistoryEnabled) throw new ExecutorError('unsupported_capability');
    const output = await this.read<PriceHistory>(owner, saved.integration_version_id, 'price_history', { product_id: productId }, value => {
      for (const point of value.points) {
        validDate(point.date);
        if (point.price.currency !== member.price.currency) throw new ExecutorError('upstream_invalid');
      }
      return value;
    }, signal);
    // The result may expire while the external history call is in flight.
    await this.repository.result(owner, resultId);
    return output;
  }

  wrap(source: StoreTools): StoreTools {
    const bind = (request: FastifyRequest, kind: 'machine' | 'guest', cart?: CartOrigin): BoundStoreTools => {
      const owner = structuredClone(kind === 'machine' ? this.security.machine(request) : this.security.guest(request));
      const underlying = kind === 'machine' ? source.forMachine(request) : cart ? source.forBrowser(request, cart) : source.forAgent(request);
      return Object.freeze({ execute: async (tool: BuyerTool, input: unknown, signal?: AbortSignal) => {
        if (!buyerTools.includes(tool)) throw new ExecutorError('unsupported_capability');
        if (tool === 'search_products') return this.search(owner, input, signal);
        if (tool === 'get_product') return (await this.select(owner, input, signal)).output;
        // Never allocate an order or send a mutation around the shared orders guard.
        return underlying.execute(tool, input, signal);
      } });
    };
    return Object.freeze({
      forAgent: (request: FastifyRequest) => bind(request, 'guest'),
      forMachine: (request: FastifyRequest) => bind(request, 'machine'),
      forBrowser: (request: FastifyRequest, cart: CartOrigin) => bind(request, 'guest', structuredClone(cart)),
    });
  }
}
