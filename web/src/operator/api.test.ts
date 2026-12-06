import { afterEach, describe, expect, it, vi } from 'vitest';
import { activationTuple, call, lines, OperatorError, versionPath, type Candidate } from './api';

afterEach(() => vi.unstubAllGlobals());
describe('operator browser boundary', () => {
  it('sends login with same-origin credentials', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ role: 'operator', expires_at: '2030-01-01T00:00:00Z' }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await call('/api/operator/login', 'POST', { password: 'example' });
    expect(fetch).toHaveBeenCalledWith('/api/operator/login', expect.objectContaining({ method: 'POST', credentials: 'same-origin', body: JSON.stringify({ password: 'example' }) }));
  });
  it('uses the exact reviewed tuple, not the current active version', () => {
    const candidate = { version_id: 'candidate-B', openapi_hash: 'a'.repeat(64), plan_digest: 'b'.repeat(64), state: 'candidate', capabilities: [], diagnostics: [] } satisfies Candidate;
    expect(activationTuple(candidate)).toEqual({ version_id: 'candidate-B', openapi_hash: 'a'.repeat(64), plan_digest: 'b'.repeat(64) });
  });
  it('encodes version identifiers when opening or rejecting a report', () => {
    expect(versionPath('v/one?x')).toBe('/api/operator/integration/versions/v%2Fone%3Fx');
  });
  it('never exposes error bodies, including on conflict and login failure', async () => {
    for (const status of [401, 403, 409, 422, 500, 504]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"message":"secret-credential"}', { status })));
      try { await call('/api/operator/integration/activate', 'POST', {}); throw new Error('expected rejection'); }
      catch (error) { expect(error).toBeInstanceOf(OperatorError); expect((error as Error).message).not.toContain('secret-credential'); expect((error as OperatorError).status).toBe(status); }
    }
  });
  it('does not send a body for a reject or return an imagined success', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('', { status: 409 })); vi.stubGlobal('fetch', fetch);
    await expect(call(`${versionPath('B')}/reject`, 'POST')).rejects.toMatchObject({ status: 409 });
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
  });
  it('parses newline allowlists without inventing entries', () => {
    expect(lines(' https://one.example\r\n\nhttps://two.example ')).toEqual(['https://one.example', 'https://two.example']);
  });
  it('does not parse unsuccessful response bodies or leak credentials from network exceptions', async () => {
    const json = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 502, json }));
    await expect(call('/api/operator/integration/versions')).rejects.toMatchObject({ status: 502 });
    expect(json).not.toHaveBeenCalled();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('credential=do-not-display')));
    await expect(call('/api/operator/integration/activate', 'POST', {})).rejects.toMatchObject({ status: 0, message: 'Результат неизвестен. Обновите данные перед повтором.' });
  });
  it('treats an unreadable success as unknown instead of reporting a successful mutation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('credential=do-not-display', { status: 200 })));
    await expect(call('/api/operator/integration/activate', 'POST', {})).rejects.toMatchObject({ status: 0, message: 'Результат неизвестен. Обновите данные перед повтором.' });
  });
});
