import { readFile } from 'node:fs/promises';
import { inspectBundle } from './bundle.mjs';
try {
  const [directory, receiptPath, ...extra] = process.argv.slice(2);
  if (!directory || !receiptPath || extra.length) throw new Error('usage');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const result = await inspectBundle(directory, receipt);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.status === 'incomplete' ? 2 : 0;
} catch {
  process.stderr.write('Payment evidence ingestion failed: expected a safe redacted bundle directory and separate trusted artifact receipt. No checkout capability granted.\n');
  process.exitCode = 2;
}
