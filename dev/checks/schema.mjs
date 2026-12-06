import { readFile } from 'node:fs/promises';
import Ajv2020 from 'ajv/dist/2020.js';
import { parse } from 'yaml';
const ajv = new Ajv2020({ strict: false });
for (const name of ['store-tools.schema.json', 'integration-plan.schema.json']) {
  const schema = JSON.parse(await readFile(`contracts/${name}`, 'utf8'));
  ajv.compile(schema);
}
const openapi = parse(await readFile('contracts/browser-api.yaml', 'utf8'), { maxAliasCount: 10000 });
if (openapi.openapi !== '3.1.0' || !openapi.paths || !openapi.components?.schemas) throw new Error('Invalid browser contract');
console.log('Contract schemas compile');
