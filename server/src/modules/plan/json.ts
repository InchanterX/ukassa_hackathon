import { ProofError, type Tick } from './schema.js';

/** Native JSON grammar/values, followed by a bounded duplicate-key scan. No code evaluation. */
export function parseJson(raw: string, tick: Tick): unknown {
  const value: unknown = JSON.parse(raw);
  let i = 0;
  const space = () => { while (/\s/.test(raw[i] ?? '') && i < raw.length) i++; };
  const string = (decode: boolean): string => {
    const start = i++;
    while (i < raw.length) {
      if (i % 1024 === 0) tick();
      if (raw[i++] === '"') return decode ? JSON.parse(raw.slice(start, i)) as string : '';
      if (raw[i - 1] === '\\') i++;
    }
    throw new ProofError('Invalid JSON string');
  };
  const scan = (): void => {
    tick(); space();
    const token = raw[i++];
    if (token === '"') { i--; string(false); return; }
    if (token === '{') {
      const keys = new Set<string>(); space();
      if (raw[i] === '}') { i++; return; }
      while (i < raw.length) {
        space(); const key = string(true);
        if (keys.has(key)) throw new ProofError('Duplicate JSON object key'); keys.add(key);
        space(); i++; // Native parser has already established the colon/commas/closing grammar.
        scan(); space();
        if (raw[i++] === '}') return;
      }
    } else if (token === '[') {
      space(); if (raw[i] === ']') { i++; return; }
      while (i < raw.length) { scan(); space(); if (raw[i++] === ']') return; }
    } else {
      while (i < raw.length && !/[,\]}\s]/.test(raw[i])) { if (i % 1024 === 0) tick(); i++; }
    }
  };
  scan(); tick();
  return value;
}
