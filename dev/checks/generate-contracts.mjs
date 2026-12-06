import { readFile, writeFile } from 'node:fs/promises';
import { compile } from 'json-schema-to-typescript';

// The pinned compiler otherwise discards object fields next to allOf. Move
// those constraints into an equivalent intersection before generating types.
// Conditional validation still belongs to the original runtime JSON Schema.
function normalize(schema) {
  if (Array.isArray(schema)) return schema.map(normalize);
  if (schema === null || typeof schema !== 'object') return schema;
  const normalized = Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [key, normalize(value)]),
  );
  if (normalized.type && normalized.allOf) {
    const { allOf, ...base } = normalized;
    return { allOf: [base, ...allOf] };
  }
  return normalized;
}

for (const name of ['store-tools', 'integration-plan']) {
  const schema = JSON.parse(await readFile(`contracts/${name}.schema.json`, 'utf8'));
  const declaration = await compile(normalize(schema), name, { unreachableDefinitions: true });
  await writeFile(`server/src/generated/${name}.d.ts`, declaration);
}
