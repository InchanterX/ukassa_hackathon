import { createRequire } from 'node:module';
import { BoundedHttp, SourceFetcher, type AllowedDestination } from '../executor/transport.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { indexOpenApi } from '../plan/openapi.js';
import { parseJson } from '../plan/json.js';
import { pointer, resolve } from '../plan/schema.js';
import { canonicalPlan } from '../plan/index.js';
import type { Plan, OperationName } from '../plan/types.js';

export interface Sources {
  store_api_url: string; openapi_url: string; docs_urls: string[];
  allowed_api_urls: string[]; allowed_source_urls: string[]; allow_internal_addresses: boolean;
}
export interface Snapshot { openapi: Buffer; docs: Buffer }
export const invalid = () => new SecurityError(400, 'invalid_request');
export function destination(raw: string, internal: boolean): AllowedDestination {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /[\\\s]/.test(raw)) throw invalid();
  return { origin: url.origin, pathPrefix: url.pathname, ...(internal ? { internal: { operatorPermission: 'explicit-integration-operator-source-setting' } } : {}) };
}
export function validateSources(value: Sources): void {
  if (value.allowed_source_urls.length > 32 || value.allowed_api_urls.length > 32 || value.docs_urls.length > 8) throw invalid();
  for (const raw of [...value.allowed_source_urls, ...value.allowed_api_urls]) destination(raw, value.allow_internal_addresses);
  const permitted = (raw: string, urls: string[]) => {
    const u = new URL(raw); destination(raw, false);
    if (!urls.some(rawAllowed => {
      const a = new URL(rawAllowed), prefix = a.pathname;
      return u.origin === a.origin && (u.pathname === prefix || u.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'));
    })) throw invalid();
  };
  permitted(value.store_api_url, value.allowed_api_urls);
  for (const raw of [value.openapi_url, ...value.docs_urls]) permitted(raw, value.allowed_source_urls);
}
export async function fetchSources(sources: Sources, signal?: AbortSignal): Promise<Snapshot> {
  validateSources(sources);
  const fetcher = new SourceFetcher(new BoundedHttp({
    allowlist: sources.allowed_source_urls.map(url => destination(url, sources.allow_internal_addresses)),
    timeoutMs: 10000, maxResponseBytes: 2097152, maxRequestBytes: 16384,
  }));
  const openapi = Buffer.from(await fetcher.fetch(sources.openapi_url, 'openapi', signal));
  const docs = [];
  for (const url of sources.docs_urls) docs.push({ url, text: new TextDecoder('utf-8', { fatal: true }).decode(await fetcher.fetch(url, 'docs', signal)) });
  const bytes = Buffer.from(JSON.stringify(docs));
  if (openapi.length + bytes.length > 4 * 1024 * 1024) throw invalid();
  return { openapi, docs: bytes };
}
/** Matches the validator's non-executable JSON/YAML input policy. External refs fail closed. */
export function parseOpenApi(raw: Uint8Array): any {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (/^\s*[\[{]/.test(text)) return parseJson(text, () => undefined);
  const yaml = createRequire(import.meta.url)('yaml') as typeof import('yaml');
  const doc = yaml.parseDocument(text, { uniqueKeys: true, strict: true });
  if (doc.errors.length) throw invalid();
  return doc.toJS({ maxAliasCount: 0 });
}
function operationContracts(raw: Uint8Array) {
  const document = parseOpenApi(raw);
  // The shared index resolves schemas but omits their HTTP status codes. The
  // executor checks those codes too, so changing only 200 to 201 is still drift.
  return new Map([...indexOpenApi(document, () => undefined)].map(([id, operation]) => {
    // indexOpenApi has already checked these operation/response refs are local
    // and acyclic. Preserve status-to-schema bindings, including duplicate schemas.
    const deref = (value: any): any => {
      while (value.$ref) value = pointer(document, value.$ref.slice(1));
      return value;
    };
    const source = deref(document.paths[operation.path][operation.method]);
    const defaultCanSucceed = !Object.hasOwn(source.responses, '2XX')
      && Object.keys(source.responses).filter(status => /^2\d\d$/.test(status)).length < 100;
    const responses = Object.fromEntries(Object.entries(source.responses)
      .filter(([status]) => /^2\d\d$/.test(status) || status === '2XX' || status === 'default' && defaultCanSucceed)
      .map(([status, response]) => [status, resolve(deref(response).content['application/json'].schema, document, () => undefined)]));
    return [id, { ...operation, responses }] as const;
  }));
}
/** Documentation is untrusted data. Explicit operation references only narrow the
 * suspension set; they never grant executable permissions. Unscoped text is shared.
 */
function documentationContracts(raw: Buffer, plan: Plan, operations: ReturnType<typeof operationContracts>) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  const parsed: unknown = /^\s*[\[{]/.test(text) ? parseJson(text, () => undefined) : [{ url: '', text }];
  if (!Array.isArray(parsed) || parsed.some(doc => !doc || typeof doc.url !== 'string' || typeof doc.text !== 'string')) throw invalid();
  const documents = parsed as { url: string; text: string }[];
  const names = Object.keys(plan.operations) as OperationName[];
  const aliases = new Map<string, Set<OperationName>>();
  const alias = (key: string, scope: OperationName[]) => {
    const found = aliases.get(key) ?? new Set<OperationName>();
    scope.forEach(name => found.add(name)); aliases.set(key, found);
  };
  for (const name of names) alias(name, [name]);
  for (const [id, operation] of operations) {
    const scope = names.filter(name => plan.operations[name]!.steps.some(step => step.operation_id === id));
    alias(id, scope); alias(operation.path, scope);
  }
  const matchers = [...aliases].map(([key, scope]) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { scope, pattern: new RegExp(`(?<![\\p{L}\\p{N}_/{}-])${escaped}(?![\\p{L}\\p{N}_/{}-])`, 'u') };
  });
  const referenced = (value: string): OperationName[] | undefined => {
    const result = new Set<OperationName>(); let matched = false;
    for (const { pattern, scope } of matchers) {
      // Match entire identifiers/routes, not "find" inside "finding" or /reserve inside /reserve-extra.
      if (pattern.test(value)) { matched = true; scope.forEach(name => result.add(name)); }
    }
    return matched ? [...result].sort() : undefined;
  };
  const chunks = new Map<string, { count: number; scope: OperationName[] }>();
  for (const doc of documents) {
    const headings: { level: number; scope: OperationName[] | undefined }[] = [];
    let paragraph: string[] = [];
    const add = (value: string, scope: OperationName[]) => {
      const key = canonicalPlan([doc.url, scope, value]);
      const chunk = chunks.get(key) ?? { count: 0, scope }; chunk.count++; chunks.set(key, chunk);
    };
    const inherited = () => [...headings].reverse().find(heading => heading.scope !== undefined)?.scope;
    const flush = () => {
      if (!paragraph.length) return;
      const value = paragraph.join('\n');
      const own = referenced(value), parent = inherited();
      add(value, own || parent ? [...new Set([...(own ?? []), ...(parent ?? [])])].sort() : names);
      paragraph = [];
    };
    for (const line of doc.text.split(/\r?\n/)) {
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      if (heading) {
        flush();
        while (headings.length && headings[headings.length - 1].level >= heading[1].length) headings.pop();
        const scope = referenced(heading[2]);
        headings.push({ level: heading[1].length, scope });
        add(line, scope ?? inherited() ?? names);
      } else if (!line.trim()) flush();
      else paragraph.push(line);
    }
    flush();
  }
  return chunks;
}
/** Resolved schemas, status bindings and explicitly scoped docs determine affected operations. */
export function affectedOperations(plan: Plan, previous: Snapshot, next: Snapshot): OperationName[] {
  const names = Object.keys(plan.operations) as OperationName[];
  try {
    const before = operationContracts(previous.openapi);
    const after = operationContracts(next.openapi);
    const affected = new Set(names.filter(name => plan.operations[name]!.steps.some(step => !before.has(step.operation_id) || !after.has(step.operation_id)
      || canonicalPlan(before.get(step.operation_id)) !== canonicalPlan(after.get(step.operation_id)))));
    if (!previous.docs.equals(next.docs)) {
      const oldDocs = documentationContracts(previous.docs, plan, before);
      const newDocs = documentationContracts(next.docs, plan, after);
      for (const key of new Set([...oldDocs.keys(), ...newDocs.keys()])) {
        const old = oldDocs.get(key), current = newDocs.get(key);
        if (old?.count !== current?.count) (old ?? current)!.scope.forEach(name => affected.add(name));
      }
    }
    return names.filter(name => affected.has(name));
  } catch { return names; }
}
