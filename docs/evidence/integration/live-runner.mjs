// Operator-run HTTPS scenario. No credentials or external calls happen until explicitly invoked.
import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const file = process.env.INTEGRATION_LIVE_BUNDLE;
if (!file) {
  console.log(JSON.stringify({ mandatory_live_status: 'not_verified', reason: 'operator_bundle_required' }));
  process.exit(2);
}
const bundle = JSON.parse(await readFile(file, 'utf8'));
assert.equal(bundle.synthetic_only, true, 'An operator-provided synthetic-only bundle is required');
assert.equal(bundle.profiles?.length, 2, 'Supply distinct A and B app profiles of the same image');
assert.match(bundle.source_revision, /^[a-f0-9]{7,40}$/);
assert.ok(typeof bundle.image_ref === 'string' && bundle.image_ref.length > 0);
assert.deepEqual(bundle.profiles.map(p => p.name).sort(), ['A', 'B']);
assert.notEqual(bundle.profiles[0].sources.openapi_url, bundle.profiles[1].sources.openapi_url);
assert.notEqual(bundle.profiles[0].origin, bundle.profiles[1].origin);
const timeout = Number(process.env.INTEGRATION_LIVE_TIMEOUT_MS ?? 90000);
assert.ok(Number.isSafeInteger(timeout) && timeout >= 1000 && timeout <= 300000);
// Validate the complete operator profile before the first source mutation.
for (const profile of bundle.profiles) {
  const origin = new URL(profile.origin);
  assert.equal(origin.protocol, 'https:'); assert.equal(origin.origin, profile.origin);
  assert.match(profile.operator_cookie_env, /^INTEGRATION_OPERATOR_COOKIE_[AB]$/);
  assert.match(process.env[profile.operator_cookie_env] ?? '', /^__Host-ukassa-operator=o_[A-Za-z0-9_-]{43}$/);
}
const directory = new URL(`./live/${randomUUID()}/`, import.meta.url);
await mkdir(directory, { recursive: true, mode: 0o700 });
let result = 'fail';
const summary = { status: result, source_revision: bundle.source_revision, image_ref: bundle.image_ref, profiles: [] };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const tuple = c => ({ version_id: c.version_id, openapi_hash: c.openapi_hash, plan_digest: c.plan_digest });
try {
  for (const profile of bundle.profiles) {
    assert.match(profile.name, /^[AB]$/);
    const origin = new URL(profile.origin);
    assert.equal(origin.protocol, 'https:'); assert.equal(origin.origin, profile.origin);
    const cookie = process.env[profile.operator_cookie_env];
    assert.ok(cookie, 'Operator session must be supplied through the named environment variable');
    assert.match(cookie, /^__Host-ukassa-operator=o_[A-Za-z0-9_-]{43}$/);
    const call = async (method, path, body, expected = 200) => {
      const response = await fetch(new URL('/api/operator/integration' + path, origin), {
        method, redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { cookie, ...(method === 'GET' ? {} : { origin: origin.origin, 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value = await response.json();
      // Record only public contract data; never request headers/cookies or login material.
      const record = JSON.stringify({ observed_at: new Date().toISOString(), profile: profile.name, method, path,
        request_digest: body === undefined ? null : digest(body), request: body, status: response.status, response: value });
      // Defense in depth if an upstream report ever echoes session material.
      await appendFile(new URL('operator-http.jsonl', directory), record.replace(/\b[gom]_[A-Za-z0-9_-]{43}\b/g, '[REDACTED]') + '\n', { mode: 0o600 });
      assert.equal(response.status, expected, `Unexpected ${method} ${path} result`);
      return value;
    };
    const before = await call('GET', '/versions');
    await call('PUT', '/sources', profile.sources);
    const generated = await call('POST', '/candidates', { action: 'generate' }, 201);
    assert.equal(generated.state, 'candidate'); assert.ok(generated.plan);
    assert.ok(!generated.diagnostics.some(d => d.severity === 'error'), 'Review failed generation; no activation is allowed');
    assert.equal((await call('GET', '/versions')).active_version_id, before.active_version_id);
    const protectedReport = await call('GET', `/versions/${encodeURIComponent(generated.version_id)}`);
    assert.deepEqual(tuple(protectedReport), tuple(generated));
    const editedPlan = structuredClone(generated.plan);
    // Deliberately break a mapping. The server must retain a diagnosable candidate
    // without changing active; no invalid edit may activate.
    const operation = Object.values(editedPlan.operations)[0];
    operation.steps[0].operation_id = 'integration_live_deliberately_unknown_operation';
    const edited = await call('POST', '/candidates', { action: 'edit', base_version_id: generated.version_id, plan: editedPlan }, 201);
    assert.notEqual(edited.version_id, generated.version_id);
    assert.ok(edited.diagnostics.some(d => d.severity === 'error'));
    assert.equal((await call('GET', '/versions')).active_version_id, before.active_version_id);
    await call('POST', '/activate', tuple(edited), 409);
    const rejected = await call('POST', `/versions/${encodeURIComponent(edited.version_id)}/reject`);
    assert.equal(rejected.state, 'rejected');
    assert.equal((await call('GET', '/versions')).active_version_id, before.active_version_id);
    await call('POST', '/activate', { ...tuple(generated), plan_digest: '0'.repeat(64) }, 409);
    await call('POST', '/activate', { ...tuple(generated), openapi_hash: '0'.repeat(64) }, 409);
    const active = await call('POST', '/activate', tuple(generated));
    assert.equal(active.state, 'active'); assert.deepEqual(tuple(active), tuple(generated));
    await call('POST', '/activate', tuple(rejected), 409);
    assert.equal((await call('GET', '/versions')).active_version_id, generated.version_id);
    summary.profiles.push({ name: profile.name, generated: tuple(generated), edited: tuple(edited), rejected: tuple(rejected), activated: tuple(active) });
  }
  assert.notEqual(summary.profiles[0].generated.openapi_hash, summary.profiles[1].generated.openapi_hash);
  // Operator HTTP scenarios passed, but model transport/store traces must be supplied and reviewed separately.
  result = 'operator_scenarios_passed_live_evidence_pending';
} finally {
  summary.status = result;
  summary.mandatory_live_status = 'not_verified';
  summary.required_additional_evidence = ['redacted real model request/result traces for A/B', 'store HTTP A single prepare and B calculate/allocate', 'operator provenance, reviewed policy bindings and trace/tuple correlation'];
  await writeFile(new URL('summary.json', directory), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  console.log(`Integration evidence: ${directory.pathname}; status=${result}; Live=not_verified pending trace review`);
}
