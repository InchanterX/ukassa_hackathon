import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import ts from 'typescript';

// A full consumer typecheck includes TypeScript's standard libraries and can
// exceed Vitest's five-second default on the pinned container under CPU load.
it('exports every JSON schema definition and checks consumer payloads', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-contracts-'));
  try {
    const schema = JSON.parse(await readFile('contracts/store-tools.schema.json', 'utf8'));
    const planSchema = JSON.parse(await readFile('contracts/integration-plan.schema.json', 'utf8'));
    const probe = join(directory, 'consumer.mts');
    const contract = resolve('server/src/generated/store-tools.js');
    const planContract = resolve('server/src/generated/integration-plan.js');
    await writeFile(probe, `
import type * as Store from ${JSON.stringify(contract)};
import type * as Plan from ${JSON.stringify(planContract)};
${Object.keys(schema.$defs).map(name => `type ${name}Export = Store.${name};`).join('\n')}
${Object.keys(planSchema.$defs).map(name => `type Plan${name}Export = Plan.${name};`).join('\n')}
const money: Store.Money = { minor: '120000', currency: 'RUB' };
const product: Store.Product = {
  product_id: 'pizza', name: 'Pizza', price: money,
  availability: 'available', url: 'https://store.example/pizza'
};
const search: Store.SearchInput = { query: 'pizza', limit: 10 };
const ack: Store.BusinessAck = {
  event_id: 'event-1', result: 'processed',
  fulfillment_outcome: 'fulfilled', reservation_status: 'committed'
};
// @ts-expect-error Wire money uses decimal strings, never numbers.
const numericMoney: Store.Money = { minor: 120000, currency: 'RUB' };
// @ts-expect-error Search requires an explicit bounded limit.
const incompleteSearch: Store.SearchInput = { query: 'pizza' };
// @ts-expect-error An upstream status is not a normalized availability.
const invalidProduct: Store.Product = { ...product, availability: 'in_stock' };
// @ts-expect-error A free-text result cannot acknowledge delivery.
const invalidAck: Store.BusinessAck = { ...ack, result: 'ok' };
// @ts-expect-error Event amounts use Money rather than a scalar price.
const invalidAmount: Store.BusinessEvent['amount'] = 120000;
// @ts-expect-error The declarative DSL has a closed transform vocabulary.
const invalidTransform: Plan.TransformExpr = { source: 'transform', kind: 'eval', value: { source: 'literal', value: 1 } };
`);
    const program = ts.createProgram([probe], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      types: [],
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: file => file,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => '\n',
    })).toBe('');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
