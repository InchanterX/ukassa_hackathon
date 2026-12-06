import { readFile, mkdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256, writeBundle } from './bundle.mjs';
import { assertRedacted } from './redact.mjs';
async function readJson(directory, name) {
  const path = join(directory, name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new Error('unsafe evidence');
  return readFile(path);
}
try {
  const [capture, review, output, ...extra] = process.argv.slice(2);
  if (!capture || !review || !output || extra.length) throw new Error('usage');
  const manifest = JSON.parse(await readJson(capture, 'manifest.json'));
  if (Object.keys(manifest.files ?? {}).join(',') !== 'trace.json') throw new Error('expected initial probe capture');
  const trace = await readJson(capture, 'trace.json');
  if (sha256(trace) !== manifest.files['trace.json']) throw new Error('capture checksum mismatch');
  const additions = JSON.parse(await readJson(review, 'trace.json'));
  const files = {
    'trace.json': [...JSON.parse(trace), ...additions],
    'observations.json': JSON.parse(await readJson(review, 'observations.json')),
    'mapping.json': JSON.parse(await readJson(review, 'mapping.json')),
  };
  for (const value of Object.values(files)) assertRedacted(value);
  // Re-sealing changes the artifact digest. The final receipt must identify it.
  await mkdir(output, { recursive: false, mode: 0o700 });
  await writeBundle(output, { ...manifest, generatedAt: new Date().toISOString() }, files);
  process.stdout.write('Redacted bundle sealed. Obtain its receipt from the existing trusted artifact channel and run ingestion; checkout remains blocked pending actual mapping.\n');
} catch {
  process.stderr.write('Sealing failed: require intact probe capture, redacted review trace/observations/mapping, and a new output directory.\n');
  process.exitCode = 2;
}
