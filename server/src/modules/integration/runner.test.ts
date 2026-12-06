import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
const execute = promisify(execFile);

// Deliberate external HTTP substitute. This checks only the operator runner's
// assertions/artifacts, never generation quality, backend behavior or Live access.
const seam = `
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const stores = new Map();
globalThis.fetch = async (target, options) => {
  const url = new URL(target), name = url.hostname[0].toUpperCase();
  assert.ok(['A', 'B'].includes(name));
  const method = options.method, path = url.pathname.replace('/api/operator/integration', '');
  assert.ok(options.headers.cookie.startsWith('__Host-ukassa-operator=o_'));
  if (method !== 'GET') assert.equal(options.headers.origin, url.origin);
  assert.equal(options.redirect, 'error');
  let store = stores.get(name);
  if (!store) { store = { active: name + '-previous', versions: new Map(), counter: 0 }; stores.set(name, store); }
  const body = options.body && JSON.parse(options.body);
  const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  if (method === 'GET' && path === '/versions') return response({ versions: [...store.versions.values()], active_version_id: store.active });
  if (method === 'PUT' && path === '/sources') return response(body);
  if (method === 'POST' && path === '/candidates') {
    if (process.env.RUNNER_SYNTHETIC_FAILURE === '1') return response({ error: { code: 'model_unavailable' } }, 503);
    const generated = body.action === 'generate';
    const plan = generated ? { schema_version: 1, openapi_sha256: name.toLowerCase().repeat(64),
      operations: { prepare_order: { steps: name === 'A' ? [{ id: 'prepare', operation_id: 'a_prepare' }] : [{ id: 'calculate', operation_id: 'b_calculate' }, { id: 'allocate', operation_id: 'b_allocate' }] } },
      capabilities: { prepare_order: { enabled: true, depends_on: [] } } } : body.plan;
    const candidate = { version_id: name + '-' + (++store.counter), state: 'candidate', openapi_hash: plan.openapi_sha256,
      plan_digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex'), plan,
      diagnostics: generated ? [{ severity: 'warning', message: options.headers.cookie }] : [{ severity: 'error', code: 'invalid_semantics' }] };
    store.versions.set(candidate.version_id, candidate); return response(candidate, 201);
  }
  if (method === 'POST' && path === '/activate') {
    const version = store.versions.get(body.version_id);
    if (!version || version.state !== 'candidate' || version.diagnostics.some(d => d.severity === 'error') || version.plan_digest !== body.plan_digest || version.openapi_hash !== body.openapi_hash) return response({ error: { code: 'stale_version' } }, 409);
    store.active = version.version_id; version.state = 'active'; return response(version);
  }
  const match = path.match(/^\\/versions\\/([^/]+)(\\/reject)?$/);
  assert.ok(match, 'Unexpected HTTP call');
  const version = store.versions.get(decodeURIComponent(match[1])); assert.ok(version);
  if (match[2]) { assert.equal(version.state, 'candidate'); version.state = 'rejected'; }
  return response(version);
};
`;

it.each([false, true])('operator runner retains sanitized evidence and not_verified status (synthetic failure=%s)', async failure => {
  const directory = await mkdtemp(join(tmpdir(), 'integration-runner-'));
  try {
    await writeFile(join(directory, 'runner.mjs'), await readFile(new URL('../../../../docs/evidence/integration/live-runner.mjs', import.meta.url)));
    await writeFile(join(directory, 'seam.mjs'), seam);
    const sources = (name: string) => ({ store_api_url: `https://store-${name}.test`, openapi_url: `https://store-${name}.test/openapi.json`, docs_urls: [],
      allowed_api_urls: [`https://store-${name}.test`], allowed_source_urls: [`https://store-${name}.test`], allow_internal_addresses: false });
    await writeFile(join(directory, 'bundle.json'), JSON.stringify({ synthetic_only: true, source_revision: 'abcdef1', image_ref: 'synthetic-only:source-abcdef1',
      profiles: ['A', 'B'].map(name => ({ name, origin: `https://${name.toLowerCase()}.test`, operator_cookie_env: `INTEGRATION_OPERATOR_COOKIE_${name}`, sources: sources(name) })) }));
    const token = 'o_' + 'a'.repeat(43), cookie = '__Host-ukassa-operator=' + token;
    let exitCode = 0;
    try {
      await execute(process.execPath, ['--import', join(directory, 'seam.mjs'), join(directory, 'runner.mjs')], { timeout: 10000,
        env: { ...process.env, INTEGRATION_LIVE_BUNDLE: join(directory, 'bundle.json'), INTEGRATION_OPERATOR_COOKIE_A: cookie, INTEGRATION_OPERATOR_COOKIE_B: cookie,
          RUNNER_SYNTHETIC_FAILURE: failure ? '1' : '0' } });
    } catch (error) { exitCode = Number((error as { code: number }).code); }
    expect(exitCode).toBe(failure ? 1 : 0);
    const runs = await readdir(join(directory, 'live')); expect(runs).toHaveLength(1);
    const evidence = join(directory, 'live', runs[0]);
    const summary = JSON.parse(await readFile(join(evidence, 'summary.json'), 'utf8'));
    const bytes = await readFile(join(evidence, 'operator-http.jsonl'), 'utf8');
    expect(bytes).not.toContain(token);
    const trace = bytes.trim().split('\n').map(line => JSON.parse(line));
    expect(summary.mandatory_live_status).toBe('not_verified');
    if (failure) {
      expect(summary.status).toBe('fail'); expect(summary.profiles).toEqual([]);
      expect(trace.at(-1)).toMatchObject({ method: 'POST', path: '/candidates', status: 503 });
      expect(trace.some(row => row.path === '/activate')).toBe(false);
    } else {
      expect(summary.status).toBe('operator_scenarios_passed_live_evidence_pending');
      expect(summary.profiles.map((profile: any) => profile.name)).toEqual(['A', 'B']);
      expect(summary.profiles[0].activated).toEqual(summary.profiles[0].generated);
      expect(summary.profiles[1].activated.openapi_hash).not.toBe(summary.profiles[0].activated.openapi_hash);
      expect(trace.filter(row => row.status === 409)).toHaveLength(8);
      expect(trace.filter(row => row.status === 201)).toHaveLength(4);
      expect(trace.find(row => row.path === '/activate' && row.status === 200)?.request).toEqual(summary.profiles[0].activated);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
