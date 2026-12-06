import { Ajv2020 } from 'ajv/dist/2020.js';
/** Conservative schema proof: unsupported constructs cannot authorize effects. */
export type Schema = Record<string, any>;
export type Tick = () => void;
export class ProofError extends Error {}
const own = (o: object, k: string) => Object.hasOwn(o, k);
export function pointer(root: any, path: string): any {
  if (!/^(\/([^~/]|~[01])*)*$/.test(path)) throw new ProofError('Invalid JSON Pointer');
  for (const token of path === '' ? [] : path.slice(1).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!root || typeof root !== 'object' || !own(root, key)) throw new ProofError('Unknown reference field');
    root = root[key];
  }
  return root;
}
const allowed = new Set(['$ref', '$schema', '$id', '$defs', 'definitions', 'type', 'properties', 'required',
  'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties',
  'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'enum', 'const', 'oneOf', 'anyOf', 'allOf', 'if', 'then', 'else', 'title', 'description',
  'default', 'examples', 'example', 'deprecated', 'readOnly', 'writeOnly']);
const meta = new Ajv2020({ strict: false, logger: false, validateFormats: false });
export function resolve(schema: any, document: any, tick: Tick): Schema {
  const result = resolveSchema(schema, document, tick);
  tick();
  if (!meta.validateSchema(result)) throw new ProofError('Malformed source JSON Schema');
  return result;
}
function resolveSchema(schema: any, document: any, tick: Tick, trail: string[] = []): Schema {
  tick();
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new ProofError('Unprovable schema');
  for (const k of Object.keys(schema)) if (!allowed.has(k)) throw new ProofError('Unsupported schema keyword');
  if (schema.$id !== undefined) throw new ProofError('Schema resource identifiers are unsupported');
  if (schema.$schema !== undefined && schema.$schema !== 'https://json-schema.org/draft/2020-12/schema') throw new ProofError('Unsupported schema dialect');
  if (schema.oneOf && schema.anyOf) throw new ProofError('Conjoined unions are unsupported');
  if (schema.$ref !== undefined) {
    if (typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) throw new ProofError('Only local schema references are supported');
    if (trail.includes(schema.$ref)) throw new ProofError('Cyclic schema reference');
    if (Object.keys(schema).some(k => !['$ref', 'description', 'title'].includes(k))) throw new ProofError('Schema reference siblings are unsupported');
    return resolveSchema(pointer(document, schema.$ref.slice(1)), document, tick, [...trail, schema.$ref]);
  }
  const result = { ...schema };
  if (schema.properties) result.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, resolveSchema(v, document, tick, trail)]));
  if (schema.items !== undefined) result.items = resolveSchema(schema.items, document, tick, trail);
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') result.additionalProperties = resolveSchema(schema.additionalProperties, document, tick, trail);
  for (const key of ['oneOf', 'anyOf', 'allOf']) if (schema[key]) result[key] = schema[key].map((s: Schema) => resolveSchema(s, document, tick, trail));
  for (const key of ['if', 'then', 'else']) if (schema[key] !== undefined) result[key] = resolveSchema(schema[key], document, tick, trail);
  return result;
}
const annotations = new Set(['title', 'description', 'default', 'examples', 'example', 'deprecated', 'readOnly', 'writeOnly']);
const patterns = new Set(['^(0|[1-9][0-9]*)$', '^[A-Z]{3}$']);
const scalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const valueType = (v: any) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' && Number.isInteger(v) ? 'integer' : typeof v;
const hasType = (v: any, type: string) => valueType(v) === type || type === 'number' && typeof v === 'number';
const length = (v: any) => typeof v === 'string' ? [...v].length : Array.isArray(v) ? v.length : Object.keys(v).length;
const applies = (key: string, type: string) => key.includes('Length') || key === 'pattern' || key === 'format' ? type === 'string'
  : key.includes('Items') ? type === 'array' : key.includes('Properties') ? type === 'object' : type === 'number' || type === 'integer';
/** Exact finite scalar domain for the supported sibling constraints; never vacuous proof. */
export function finite(s: Schema, tick: Tick): any[] | undefined {
  if (!own(s, 'const') && !s.enum) return undefined;
  const keys = new Set(['const', 'enum', 'type', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']);
  for (const k of Object.keys(s)) if (!keys.has(k) && !annotations.has(k)) throw new ProofError('Unsupported finite schema constraints');
  const candidates = own(s, 'const') ? [s.const] : s.enum;
  const values = candidates.filter((v: any) => {
    tick();
    if (!scalar(v)) throw new ProofError('Unsupported finite object or array schema');
    if (s.enum && !s.enum.some((item: any) => { tick(); return item === v; })) return false;
    if (s.type && !(Array.isArray(s.type) ? s.type : [s.type]).some((t: string) => hasType(v, t))) return false;
    if (typeof v === 'string') {
      if (s.pattern !== undefined && !patterns.has(s.pattern)) throw new ProofError('Unsupported finite schema pattern');
      if (s.minLength !== undefined && length(v) < s.minLength || s.maxLength !== undefined && length(v) > s.maxLength) return false;
      if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(v)) return false;
    }
    if (typeof v === 'number') {
      if (s.minimum !== undefined && v < s.minimum || s.maximum !== undefined && v > s.maximum ||
        s.exclusiveMinimum !== undefined && v <= s.exclusiveMinimum || s.exclusiveMaximum !== undefined && v >= s.exclusiveMaximum) return false;
    }
    return true;
  });
  if (!values.length) throw new ProofError('Impossible finite schema constraints');
  return values;
}
function merge(a: Schema, b: Schema, tick: Tick): Schema {
  tick();
  const out = { ...a, ...b };
  const merged = new Set(['type', 'properties', 'required', 'enum', 'const', 'additionalProperties', 'items']);
  const minima = new Set(['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties']);
  const maxima = new Set(['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties']);
  for (const k of Object.keys(a)) if (own(b, k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]) && !annotations.has(k) && !merged.has(k)) {
    if (minima.has(k)) out[k] = Math.max(a[k], b[k]);
    else if (maxima.has(k)) out[k] = Math.min(a[k], b[k]);
    else if (k === 'uniqueItems') out[k] = a[k] || b[k];
    else throw new ProofError('Unsupported intersected schema constraints');
  }
  if (a.type && b.type && JSON.stringify(a.type) !== JSON.stringify(b.type)) throw new ProofError('Conflicting schema types');
  for (const [closed, other] of [[a, b], [b, a]]) if (closed.additionalProperties === false && Object.keys(other.properties ?? {}).some(k => !own(closed.properties ?? {}, k))) throw new ProofError('AllOf introduces fields forbidden by a closed schema');
  if (a.properties || b.properties) {
    out.properties = { ...a.properties };
    for (const [k, s] of Object.entries(b.properties ?? {})) {
      Object.defineProperty(out.properties, k, { value: own(out.properties, k) ? merge(out.properties[k], s as Schema, tick) : s, enumerable: true, writable: true, configurable: true });
    }
  }
  for (const k of ['additionalProperties', 'items']) {
    if (a[k] !== undefined && b[k] !== undefined) {
      if (a[k] === false || b[k] === false) out[k] = false;
      else if (a[k] === true) out[k] = b[k];
      else if (b[k] === true) out[k] = a[k];
      else out[k] = merge(a[k], b[k], tick);
    }
  }
  if (a.required || b.required) out.required = [...new Set([...(a.required ?? []), ...(b.required ?? [])])];
  const av = finite(a, tick), bv = finite(b, tick);
  if (av && bv) {
    const values = new Set(bv);
    out.enum = av.filter(v => { tick(); return values.has(v); }); delete out.const;
    if (!out.enum.length) throw new ProofError('Impossible schema branch');
  }
  return out;
}
/** Expand finite variants while retaining outcome/reservation correlation. */
export function variants(schema: Schema, tick: Tick): Schema[] {
  tick();
  const { oneOf, anyOf, allOf, if: condition, then, else: otherwise, ...base } = schema;
  const groups: Schema[][] | undefined = oneOf?.map((s: Schema) => variants(merge(base, s, tick), tick));
  if (groups && groups.reduce((n, group) => n + group.length, 0) > 128) throw new ProofError('Schema branch limit exceeded');
  if (groups) for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
    tick();
    if (!groups[i].every(a => groups[j].every(b => disjoint(a, b, tick)))) throw new ProofError('OneOf branch exclusivity is not proven');
  }
  let result: Schema[] = groups ? groups.flat() : anyOf ? anyOf.flatMap((s: Schema) => variants(merge(base, s, tick), tick)) : [base];
  if (condition) {
    const entries = Object.entries(condition.properties ?? {});
    if (entries.length !== 1 || Object.keys(condition).some(k => k !== 'properties')) throw new ProofError('Unsupported schema condition');
    const [key, discriminator] = entries[0] as [string, Schema];
    if (!own(discriminator, 'const') || !scalar(discriminator.const)) throw new ProofError('Only finite scalar const conditions supported');
    // Selecting by const alone is sound only when it is the entire condition.
    // A sibling constraint can make it false and select a different branch.
    if (Object.keys(discriminator).some(k => k !== 'const')) throw new ProofError('Unsupported condition discriminator constraints');
    result = result.flatMap(s => {
      if (!(s.required ?? []).includes(key)) throw new ProofError('Optional condition is unprovable');
      const values = finite(s.properties?.[key] ?? {}, tick);
      if (!values) throw new ProofError('Condition discriminator must be finite');
      return values.flatMap(value => variants(merge(merge(s, { properties: { [key]: { const: value } } }, tick), value === discriminator.const ? then ?? {} : otherwise ?? {}, tick), tick));
    });
  }
  // Process each complete allOf clause, including its non-conditional siblings.
  for (const clause of allOf ?? []) {
    result = result.flatMap(s => variants(merge(s, clause, tick), tick));
    if (result.length > 128) throw new ProofError('Schema branch limit exceeded');
  }
  // Recursive composition calls already expanded their properties. Expand a
  // plain schema once, keeping the fixed work budget usable for many responses.
  if (!oneOf && !anyOf && !condition && !allOf?.length) result = result.flatMap(s => {
    let expanded = [s];
    for (const key of Object.keys(s.properties ?? {})) {
      expanded = expanded.flatMap(v => variants(v.properties[key], tick).map(p => ({ ...v, properties: { ...v.properties, [key]: p } })));
      if (expanded.length > 128) throw new ProofError('Schema branch limit exceeded');
    }
    return expanded;
  });
  if (result.length > 128) throw new ProofError('Schema branch limit exceeded');
  for (const s of result) {
    finite(s, tick); consistentBounds(s);
    // Validate nested domains even when the plan does not project them. Keep
    // item alternatives together; an array may contain different item variants.
    if (s.items) variants(s.items, tick);
    if (s.additionalProperties && typeof s.additionalProperties === 'object') variants(s.additionalProperties, tick);
  }
  return result;
}
function consistentBounds(s: Schema): void {
  const type = Array.isArray(s.type) ? s.type : [s.type];
  if (s.pattern !== undefined && !patterns.has(s.pattern)) throw new ProofError('Unsupported schema pattern');
  if (s.format !== undefined && (!['date-time', 'uri'].includes(s.format) || s.pattern !== undefined || s.minLength !== undefined || s.maxLength !== undefined)) throw new ProofError('Unsupported combined format constraints');
  if (s.multipleOf !== undefined || s.uniqueItems === true) throw new ProofError('Unsupported multipleOf or uniqueItems proof');
  const sizes: Record<string, string> = { string: 'Length', array: 'Items', object: 'Properties' };
  for (const t of type) if (sizes[t]) {
    const size = sizes[t];
    if (s['min' + size] > s['max' + size]) throw new ProofError('Impossible schema bounds');
  }
  if (type.includes('string') && s.pattern !== undefined) {
    const min = Math.max(s.minLength ?? 0, 1), max = s.maxLength ?? Infinity;
    if (max < min || s.pattern === '^[A-Z]{3}$' && (min > 3 || max < 3)) throw new ProofError('Impossible schema bounds');
  }
  if (type.includes('object')) {
    if ((s.required?.length ?? 0) > (s.maxProperties ?? Infinity) || s.additionalProperties === false &&
      ((s.minProperties ?? 0) > Object.keys(s.properties ?? {}).length || (s.required ?? []).some((k: string) => !own(s.properties ?? {}, k)))) throw new ProofError('Impossible schema bounds');
  }
  if (type.some(t => t === 'integer' || t === 'number')) {
    const lo = Math.max(s.minimum ?? -Infinity, s.exclusiveMinimum ?? -Infinity);
    const hi = Math.min(s.maximum ?? Infinity, s.exclusiveMaximum ?? Infinity);
    if (lo > hi || lo === hi && (lo === s.exclusiveMinimum || hi === s.exclusiveMaximum)) throw new ProofError('Impossible schema bounds');
    if (type.includes('integer')) {
      const integerLo = Math.max(Math.ceil(s.minimum ?? -Infinity), s.exclusiveMinimum === undefined ? -Infinity : Math.floor(s.exclusiveMinimum) + 1);
      const integerHi = Math.min(Math.floor(s.maximum ?? Infinity), s.exclusiveMaximum === undefined ? Infinity : Math.ceil(s.exclusiveMaximum) - 1);
      if (integerLo > integerHi) throw new ProofError('Impossible schema bounds');
    }
  }
}
function disjoint(a: Schema, b: Schema, tick: Tick): boolean {
  const separated = (x: Schema, y: Schema) => {
    const xv = finite(x, tick), yv = finite(y, tick);
    if (!xv?.length || !yv?.length) return false;
    const values = new Set<unknown>();
    for (const v of yv) { tick(); if (!scalar(v)) return false; values.add(v); }
    for (const v of xv) { tick(); if (!scalar(v) || values.has(v)) return false; }
    return true;
  };
  if (separated(a, b)) return true;
  try {
    const at = types(a, tick).map(t => t === 'integer' ? 'number' : t), bt = types(b, tick).map(t => t === 'integer' ? 'number' : t);
    if (!at.some(t => bt.includes(t))) return true;
    if (at.length === 1 && at[0] === 'object' && bt.length === 1 && bt[0] === 'object') {
      return (a.required ?? []).some((k: string) => { tick(); return (b.required ?? []).includes(k) && own(a.properties ?? {}, k) && own(b.properties ?? {}, k) && separated(a.properties[k], b.properties[k]); });
    }
  } catch (error) { if (!(error instanceof ProofError)) throw error; }
  return false;
}
function types(s: Schema, tick: Tick): string[] {
  if (s.type) return Array.isArray(s.type) ? s.type : [s.type];
  const values = finite(s, tick);
  if (values) return [...new Set(values.map(valueType))];
  throw new ProofError('Missing provable type');
}
export function atSchema(schema: Schema, path: string, tick: Tick): Schema {
  if (!/^(\/([^~/]|~[01])*)*$/.test(path)) throw new ProofError('Invalid JSON Pointer');
  for (const token of path === '' ? [] : path.slice(1).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (types(schema, tick).length !== 1 || types(schema, tick)[0] !== 'object' || !own(schema.properties ?? {}, key)) throw new ProofError('Unknown or non-object reference field');
    if (!(schema.required ?? []).includes(key)) throw new ProofError('Reference field is not guaranteed present');
    schema = schema.properties[key];
  }
  return schema;
}
/** Prove every value represented by source satisfies target, or fail closed. */
export function compatible(source: Schema, target: Schema, tick: Tick): void {
  for (const s of variants(source, tick)) {
    const targets = variants(target, tick);
    if (!targets.some(t => { try { simpleCompatible(s, t, tick); return true; } catch (e) { if (!(e instanceof ProofError)) throw e; return false; } })) throw new ProofError('Incompatible type, fields or constraints');
  }
}
function simpleCompatible(s: Schema, t: Schema, tick: Tick): void {
  tick();
  if (Object.keys(t).every(k => ['title', 'description', 'default', 'examples', 'example'].includes(k))) return;
  // Literal values carry finite schemas; their constraints still require proof.
  const st = types(s, tick), tt = types(t, tick);
  if (st.some(v => !tt.includes(v) && !(v === 'integer' && tt.includes('number')))) throw new ProofError('Incompatible type');
  const sv = finite(s, tick), tv = finite(t, tick);
  if (tv) {
    if (!sv) throw new ProofError('Unproven enum mapping');
    const values = new Set(tv.map(v => { tick(); return JSON.stringify(v); }));
    for (const v of sv) { tick(); if (!values.has(JSON.stringify(v))) throw new ProofError('Unproven enum mapping'); }
  }
  for (const key of ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties']) if (t[key] !== undefined && (s[key] === undefined || s[key] < t[key])) {
    if (st.some(type => applies(key, type)) && (!sv || sv.some(v => applies(key, valueType(v)) && (key === 'minimum' ? v < t[key] : key === 'exclusiveMinimum' ? v <= t[key] : length(v) < t[key])))) throw new ProofError('Unproven minimum');
  }
  for (const key of ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties']) if (t[key] !== undefined && (s[key] === undefined || s[key] > t[key])) {
    if (st.some(type => applies(key, type)) && (!sv || sv.some(v => applies(key, valueType(v)) && (key === 'maximum' ? v > t[key] : key === 'exclusiveMaximum' ? v >= t[key] : length(v) > t[key])))) throw new ProofError('Unproven maximum');
  }
  for (const key of ['pattern', 'format', 'multipleOf', 'uniqueItems']) if (t[key] !== undefined && s[key] !== t[key]) {
    if (!st.some(type => applies(key, type))) continue;
    if (key !== 'pattern' || !patterns.has(t.pattern) || !sv || sv.some(v => typeof v !== 'string' || !new RegExp(t.pattern, 'u').test(v))) throw new ProofError('Unproven constraint');
  }
  if (st.includes('object')) {
    for (const k of t.required ?? []) if (!(s.required ?? []).includes(k) || !Object.hasOwn(s.properties ?? {}, k)) throw new ProofError('Missing required field schema');
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      const dest = Object.hasOwn(t.properties ?? {}, k) ? t.properties[k] : t.additionalProperties;
      if (dest === false || dest === undefined && t.additionalProperties === false) throw new ProofError('Unknown field');
      if (dest && typeof dest === 'object') compatible(v as Schema, dest, tick);
    }
    if (s.additionalProperties !== false) {
      for (const [k, dest] of Object.entries(t.properties ?? {})) if (!own(s.properties ?? {}, k)) {
        if (!s.additionalProperties || s.additionalProperties === true) throw new ProofError('Unproven optional field type');
        compatible(s.additionalProperties, dest as Schema, tick);
      }
    }
    if (t.additionalProperties === false && s.additionalProperties !== false) throw new ProofError('Unknown additional fields');
    if (t.additionalProperties && typeof t.additionalProperties === 'object' && s.additionalProperties !== false) {
      if (!s.additionalProperties || s.additionalProperties === true) throw new ProofError('Unproven additional fields');
      compatible(s.additionalProperties, t.additionalProperties, tick);
    }
  }
  if (st.includes('array')) {
    if (!s.items || !t.items) throw new ProofError('Unproven array items');
    compatible(s.items, t.items, tick);
  }
}
export function literalSchema(value: any): Schema {
  if (value === null) return { type: 'null', const: null };
  if (Array.isArray(value)) {
    return { type: 'array', minItems: value.length, maxItems: value.length,
      items: value.length ? { anyOf: value.map(literalSchema) } : { type: 'null' } };
  }
  if (typeof value === 'object') return { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, literalSchema(v)])), required: Object.keys(value) };
  return { type: typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value, const: value };
}
