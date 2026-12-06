import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
// The pinned package is CommonJS; its declaration has no NodeNext callable default.
const canonicalize = createRequire(import.meta.url)('canonicalize') as (value: unknown) => string | undefined;
/** Fingerprints bind immutable JSON arguments; callers must normalize Money to string JSON first. */
export function fingerprint(value: unknown): string {
  const canonical = canonicalize(value);
  if (canonical === undefined) throw new TypeError('Expected JSON value');
  return createHash('sha256').update(canonical).digest('hex');
}
