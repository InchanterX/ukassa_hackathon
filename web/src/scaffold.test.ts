import { expect, it } from 'vitest';
import { request } from './client';
it('uses same-origin credentials for browser requests', async () => {
  const original = globalThis.fetch;
  let captured: RequestInit | undefined;
  globalThis.fetch = async (_path, init) => { captured = init; return new Response(); };
  try { await request('/api/session/state'); expect(captured?.credentials).toBe('same-origin'); }
  finally { globalThis.fetch = original; }
});
