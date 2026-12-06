import { pointer, ProofError, resolve, type Schema, type Tick } from './schema.js';

export interface HttpOperation {
  id: string; method: string; path: string;
  pathSchema: Schema; querySchema: Schema; headerSchema: Schema;
  body?: Schema; bodyRequired: boolean; responses: Schema[];
}
const verbs = new Set(['get', 'post', 'put', 'patch', 'delete']);
const metadata = new Set(['summary', 'description', 'parameters', 'servers']);
const object = (): Schema => ({ type: 'object', additionalProperties: false, properties: Object.create(null), required: [] });
export const forbiddenHeader = (key: string) => /^(authorization|proxy-authorization|cookie|set-cookie|host|forwarded|x-forwarded-.*|x-http-method-override|connection|transfer-encoding|content-length)$/i.test(key);
function deref(value: any, document: any): any {
  const seen = new Set<string>();
  while (value?.$ref) {
    if (typeof value.$ref !== 'string' || !value.$ref.startsWith('#/') || seen.has(value.$ref)) throw new ProofError('Unsupported OpenAPI reference');
    seen.add(value.$ref); value = pointer(document, value.$ref.slice(1));
  }
  return value;
}
export function indexOpenApi(document: any, tick: Tick): Map<string, HttpOperation> {
  if (!/^3\.1\./.test(document.openapi) || !document.paths || typeof document.paths !== 'object') throw new ProofError('OpenAPI 3.1 paths required');
  if (document.jsonSchemaDialect !== undefined && !['https://json-schema.org/draft/2020-12/schema', 'https://spec.openapis.org/oas/3.1/dialect/base'].includes(document.jsonSchemaDialect)) throw new ProofError('Unsupported OpenAPI schema dialect');
  const found = new Map<string, HttpOperation>();
  for (const [path, methods] of Object.entries(document.paths)) {
    tick();
    if (!path.startsWith('/') || path.startsWith('//') || /[\\%?#\s]/.test(path) || path.split('/').some(v => v === '.' || v === '..')) throw new ProofError('Unsafe OpenAPI route');
    if (!methods || typeof methods !== 'object' || Array.isArray(methods)) throw new ProofError('Invalid OpenAPI path item');
    for (const [method, raw] of Object.entries(methods)) {
      tick();
      if (metadata.has(method) || method.startsWith('x-')) continue;
      if (!verbs.has(method)) throw new ProofError('Unsupported HTTP method');
      const op = deref(raw, document);
      if (!op || typeof op.operationId !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(op.operationId) || found.has(op.operationId)) throw new ProofError('Missing or ambiguous operationId');
      const result: HttpOperation = { id: op.operationId, method, path, pathSchema: object(), querySchema: object(), headerSchema: object(), bodyRequired: false, responses: [] };
      const params = new Map<string, any>();
      for (const p of [...((methods as any).parameters ?? []), ...(op.parameters ?? [])]) {
        const param = deref(p, document);
        if (!param || !['path', 'query', 'header'].includes(param.in) || typeof param.name !== 'string' || !param.name) throw new ProofError('Unsupported OpenAPI parameter');
        const name = param.in === 'header' ? param.name.toLowerCase() : param.name;
        params.set(`${param.in}:${name}`, { ...param, name });
      }
      for (const param of params.values()) {
        const schema = param.in === 'path' ? result.pathSchema : param.in === 'query' ? result.querySchema : result.headerSchema;
        schema.properties[param.name] = resolve(param.schema, document, tick);
        if (param.required || param.in === 'path') schema.required.push(param.name);
      }
      const placeholders = [...path.matchAll(/\{([^{}]+)\}/g)].map(m => m[1]);
      if (placeholders.length !== new Set(placeholders).size || /[{}]/.test(path.replace(/\{[^{}]+\}/g, '')) || placeholders.length !== Object.keys(result.pathSchema.properties).length || placeholders.some(k => !Object.hasOwn(result.pathSchema.properties, k))) throw new ProofError('Path parameters do not match route');
      if (op.requestBody) {
        const body = deref(op.requestBody, document);
        if (!body.content?.['application/json']?.schema) throw new ProofError('JSON request schema required');
        result.body = resolve(body.content['application/json'].schema, document, tick); result.bodyRequired = body.required === true;
      }
      const responses = Object.entries(op.responses ?? {});
      // default covers unlisted codes, including successes. It is error-only
      // when 2XX or all 100 explicit success codes already cover that range.
      const defaultCanSucceed = !Object.hasOwn(op.responses ?? {}, '2XX') && responses.filter(([status]) => /^2\d\d$/.test(status)).length < 100;
      const schemas = new Set<string>();
      for (const [status, response] of responses) {
        tick();
        if (!/^2\d\d$/.test(status) && status !== '2XX' && !(status === 'default' && defaultCanSucceed)) continue;
        const content = deref(response, document)?.content?.['application/json'];
        if (!content?.schema) throw new ProofError('Every successful response requires a JSON schema');
        // Identical schemas in this same source document have identical proof
        // obligations. Prove them once without weakening work/branch limits.
        const identity = JSON.stringify(content.schema);
        if (schemas.has(identity)) continue;
        schemas.add(identity);
        result.responses.push(resolve(content.schema, document, tick));
      }
      if (!result.responses.length) throw new ProofError('No documented successful response');
      found.set(result.id, result);
    }
  }
  if (!found.size) throw new ProofError('No OpenAPI operations');
  return found;
}
