import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execute = promisify(execFile);

it('builds later-owned fixture sources with shared contracts into a runnable entrypoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-fixtures-'));
  const fixtures = join(directory, 'dev/fixtures');
  try {
    await mkdir(join(fixtures, 'src/nested'), { recursive: true });
    await mkdir(join(fixtures, 'dist'));
    await symlink(resolve('node_modules'), join(directory, 'node_modules'), 'dir');
    for (const file of ['tsconfig.json', 'dev/fixtures/tsconfig.json', 'dev/fixtures/package.json']) {
      await cp(file, join(directory, file));
    }
    await cp('server/src/generated', join(directory, 'server/src/generated'), { recursive: true });
    await writeFile(join(fixtures, 'dist/stale.js'), 'throw new Error("stale build");');
    await writeFile(join(fixtures, 'src/nested/price.ts'), `
import type { Money } from '../../../../server/src/generated/store-tools.js';
export const price: Money = { minor: '120000', currency: 'RUB' };
`);
    await writeFile(join(fixtures, 'src/index.ts'), `
import type { SearchInput } from '../../../server/src/generated/store-tools.js';
import type { components } from '../../../server/src/generated/browser-api.js';
import type { Capability } from '../../../server/src/generated/integration-plan.js';
import { price } from './nested/price.js';
const search: SearchInput = { query: 'pizza', limit: 10 };
const wireMoney: components['schemas']['Money'] = price;
const capability: Capability = { enabled: true, depends_on: ['search_products'] };
console.log(JSON.stringify({ price: wireMoney, search, capability }));
`);
    await writeFile(join(fixtures, 'src/unbuilt.test.ts'), 'throw new Error("test source");');
    const build = () => execute('npm', ['run', 'build'], { cwd: fixtures, timeout: 20_000 });
    await build();
    expect((await readdir(join(fixtures, 'dist'))).sort()).toEqual(['index.js', 'nested']);
    const { stdout } = await execute('npm', ['start'], { cwd: fixtures, timeout: 20_000 });
    expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toEqual({
      price: { minor: '120000', currency: 'RUB' },
      search: { query: 'pizza', limit: 10 },
      capability: { enabled: true, depends_on: ['search_products'] },
    });

    // A later owner's invalid source must fail the configured build, without
    // leaving a runnable stale or partially emitted fixture behind.
    await writeFile(join(fixtures, 'src/invalid.ts'), `
import type { Money } from '../../../server/src/generated/store-tools.js';
export const invalid: Money = { minor: 120000, currency: 'RUB' };
`);
    await expect(build()).rejects.toMatchObject({
      stdout: expect.stringMatching(/src\/invalid\.ts.*TS2322/),
    });
    await expect(readdir(join(fixtures, 'dist'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
