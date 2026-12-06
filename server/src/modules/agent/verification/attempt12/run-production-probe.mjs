// Run only in a disposable prepared Node 24 workspace, from its repository root.
// Installs prepared scope regressions in the existing harness for this focused
// diagnostic, then restores its exact bytes. Never reports RED as a fixed scope.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const target = 'server/src/modules/agent/dialogue.test.ts';
const original = readFileSync(target);
const fragment = readFileSync(new URL('./production-scope.ts.fragment', import.meta.url), 'utf8');
const source = original.toString('utf8');
const at = source.lastIndexOf('\n});');
if (at < 0) throw new Error('Production dialogue harness boundary not found');
try {
  writeFileSync(target, source.slice(0, at) + '\n' + fragment + source.slice(at));
  const result = spawnSync('npx', ['vitest', 'run', target, '-t', 'attempt12 scope'],
    { stdio: 'inherit', timeout: 180000 });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  writeFileSync(target, original);
}
