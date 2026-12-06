import { describe, expect, it } from 'vitest';
import { parseInput } from './input.js';

describe('chat request boundary', () => {
  const input = { conversation_id: 'conversation', operation_key: 'key', text: 'Два супа' };
  it('accepts only the explicit browser fields', () => {
    expect(parseInput(input, 8000)).toEqual(input);
    expect(parseInput({ ...input, owner: 'other' }, 8000)).toBeUndefined();
    expect(parseInput({ ...input, text: ' ' }, 8000)).toBeUndefined();
    expect(parseInput({ ...input, operation_key: '' }, 8000)).toBeUndefined();
  });
  it('enforces configured and contract character limits, including Unicode', () => {
    expect(parseInput({ ...input, text: '😀😀' }, 2)).toBeDefined();
    expect(parseInput({ ...input, text: '😀😀😀' }, 2)).toBeUndefined();
    expect(parseInput({ ...input, text: 'a'.repeat(8001) }, 10000)).toBeUndefined();
  });
});
