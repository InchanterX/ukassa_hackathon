import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { inspectBundle, probeVersion, sha256, writeBundle } from '../../../../scripts/payment-probe/bundle.mjs';
import { assertRedacted, redact } from '../../../../scripts/payment-probe/redact.mjs';
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function directory() { const path = await mkdtemp(join(tmpdir(), 'payment-evidence-')); directories.push(path); return path; }
const metadata = {
  startedAt: '2026-12-03T21:00:00Z', generatedAt: '2026-12-03T21:01:00Z', sourceRevision: 'a'.repeat(40),
  probe: { name: 'ukassa-payment-probe', version: probeVersion }, sdk: { name: '@modelcontextprotocol/sdk', version: '1.32.2' },
  transport: { name: 'streamable-http', version: '1.32.2', retryPolicy: 'no-tool-call-replay', proxyPolicyRef: 'test-proxy-policy' },
  origin: { kind: 'operator-run', runnerId: 'test-runner', authorizationRef: 'test-authorization' },
  profile: { mode: 'test', id: 'synthetic-unit-test-only', storeId: 'synthetic-store' }, endpointLabel: 'synthetic-test-only',
};
async function capture(patch = {}) {
  const path = await directory();
  await writeBundle(path, { ...metadata, ...patch }, { 'trace.json': [] });
  const receipt = { manifestSha256: sha256(await readFile(join(path, 'manifest.json'))), profileId: metadata.profile.id, runnerId: metadata.origin.runnerId, artifactRef: 'synthetic-receipt-only', channel: 'orchestra-attachment' };
  return { path, receipt };
}
it('redacts credentials, cookies, embedded JSON and sensitive URLs while preserving correlation/Money/status', () => {
  const raw = {
    authorization: 'Bearer private-value', cookie: 'guest=private-value', signature: 'private-value',
    idempotency_key: 'key-A', correlation: 'attempt-A', provider_payment_id: 'Payment_01',
    money: { minor: '120000', currency: 'RUB' }, status: 'pending',
    paymentUrl: 'https://pay.example/session/secret-path?token=private-value',
    content: [{ type: 'text', text: JSON.stringify({ token: 'private-value', payment_id: 'Payment_01', status: 'pending' }) }],
    note: 'authorization Bearer private-value',
  };
  const safe = redact(raw, ['private-value']);
  expect(safe).toMatchObject({ authorization: '[REDACTED]', cookie: '[REDACTED]', signature: '[REDACTED]', idempotency_key: 'key-A', correlation: 'attempt-A', provider_payment_id: 'Payment_01', money: raw.money, status: 'pending' });
  expect(JSON.stringify(safe)).not.toMatch(/private-value|secret-path|token=/);
  expect(safe.paymentUrl).toContain('pay.example');
  expect(() => assertRedacted(safe)).not.toThrow();
  expect(redact(safe)).toEqual(safe);
  expect(() => assertRedacted(raw)).toThrow();
  expect(() => redact({ correlation: 'contains-private-value' }, ['private-value'])).toThrow('secret overlaps');
});
it('fails rather than rewriting a known secret embedded in JSON IDs, keys or Money', () => {
  for (const value of [
    { provider_payment_id: 'payment-private-value' },
    { idempotency_key: 'key-private-value' },
    { correlation: ['attempt-private-value'] },
    { money: { minor: '120000', currency: 'RUB' } },
  ]) {
    const secrets = ['private-value', '120000'];
    expect(() => redact(value, secrets)).toThrow('secret overlaps');
    expect(() => redact({ content: [{ type: 'text', text: JSON.stringify(value) }] }, secrets)).toThrow('secret overlaps');
  }
  const safe = redact({ content: [{ type: 'text', text: JSON.stringify({
    id: 'payment-1', token: 'private-value', money: { minor: '120000', currency: 'RUB' },
  }) }] }, ['private-value']);
  expect(JSON.parse(safe.content[0].text)).toEqual({
    id: 'payment-1', token: '[REDACTED]', money: { minor: '120000', currency: 'RUB' },
  });
  expect(() => assertRedacted(safe)).not.toThrow();
});
it('intact checksums do not prove live provenance or complete guarantees', async () => {
  const { path, receipt } = await capture();
  const result = await inspectBundle(path, receipt);
  expect(result.status).toBe('incomplete');
  expect(result.checkout).toBe(false);
  expect(result.problems).toContain('missing real MCP tools/list result');
  expect(result.problems).toContain('missing successful tools/call create_payment');
  expect(result.problems).toContain('missing observation: lost-response');
  expect(result.problems).toContain('missing actual mapping: verifyNotification');
  expect((await inspectBundle(path, { ...receipt, manifestSha256: 'b'.repeat(64) })).problems).toContain('missing/mismatched independent artifact receipt');
});
it.each([{ profile: { mode: 'live', id: 'wrong', storeId: 'wrong' } }, { origin: { kind: 'fixture' } }, { sdk: undefined }, { transport: { name: 'direct-api' } }])('rejects direct API, fixture origins and incomplete provenance %j', async patch => {
  const { path, receipt } = await capture(patch);
  expect((await inspectBundle(path, receipt)).status).toBe('incomplete');
});
it('detects changed bytes, unmanifested attachments, traversal and symlink mounts', async () => {
  const { path, receipt } = await capture();
  await writeFile(join(path, 'trace.json'), '[{}]');
  expect((await inspectBundle(path, receipt)).problems).toContain('checksum mismatch: trace.json');
  await writeFile(join(path, 'unexpected.json'), '{}');
  expect((await inspectBundle(path, receipt)).problems).toContain('unmanifested bundle files');
  const outside = await directory();
  await writeFile(join(outside, 'outside.json'), '{}');
  await rm(join(path, 'trace.json'));
  await symlink(join(outside, 'outside.json'), join(path, 'trace.json'));
  await expect(inspectBundle(path, receipt)).rejects.toThrow('unsafe or oversized');
  const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
  manifest.files = { '../outside.json': 'a'.repeat(64) };
  await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest));
  await expect(inspectBundle(path, receipt)).rejects.toThrow('unsafe bundle path');
});
it('CLI fails closed for missing artifacts without printing private filesystem details', async () => {
  const { execFile } = await import('node:child_process');
  const output = await new Promise<{ stdout: string; stderr: string; code: number }>(resolve => execFile(process.execPath, ['scripts/payment-probe/ingest.mjs', '/not-provided/private-location', '/not-provided/private-receipt'], { timeout: 5000 }, (error, stdout, stderr) => resolve({ stdout, stderr, code: Number(error?.code ?? 0) })));
  expect(output.code).toBe(2);
  expect(output.stdout).toBe('');
  expect(output.stderr).not.toContain('private-location');
  expect(output.stderr).toContain('No checkout capability granted');
});

it('probe guard keeps stable canonical bindings and blocks changed args before the fake network seam', async () => {
  const { createArgumentGuard } = await import('../../../../scripts/payment-probe/runner.mjs');
  const bind = createArgumentGuard();
  const binding = { keyPointer: '/metadata/key', correlationPointer: '/metadata/correlation' };
  const original = { binding, arguments: { metadata: { key: 'key-1', correlation: 'attempt-1' }, money: { minor: '120000', currency: 'RUB' } } };
  let networkCalls = 0;
  const send = step => { if (bind(step).allowed) networkCalls++; };
  send(original);
  send({ binding, arguments: { money: { currency: 'RUB', minor: '120000' }, metadata: { correlation: 'attempt-1', key: 'key-1' } } });
  send({ ...original, arguments: { ...original.arguments, money: { minor: '119999', currency: 'RUB' } } });
  send({ ...original, arguments: { ...original.arguments, metadata: { key: 'key-1', correlation: 'attempt-other' } } });
  expect(networkCalls).toBe(2); // Only the two explicitly requested identical calls.
});
it('probe fetch records response loss, blocks hidden SDK replay and never forwards redirects/credentials to another target', async () => {
  const { createObservedFetch } = await import('../../../../scripts/payment-probe/runner.mjs');
  const trace: any[] = [];
  let call = 'lost-create';
  let loss: string | undefined = call;
  let fetchCalls = 0;
  const observedFetch = createObservedFetch({
    endpoint: new URL('https://mcp.example/mcp'), timeoutMs: 1000,
    currentCall: () => call, currentLoss: () => loss, clearLoss: () => { loss = undefined; }, record: entry => trace.push(entry),
    fetchImpl: async (_input, init) => {
      fetchCalls++;
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return new Response('{}', { status: 200 });
    },
  });
  const init = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_payment' } }) };
  await expect(observedFetch('https://mcp.example/mcp', init)).rejects.toThrow('response loss');
  await expect(observedFetch('https://mcp.example/mcp', init)).rejects.toThrow('replay blocked');
  expect(trace).toContainEqual({ layer: 'fault', callId: 'lost-create', method: 'drop-response', outcome: 'response_discarded', status: 200 });
  expect(fetchCalls).toBe(1);
  call = 'authenticated-read';
  await expect(observedFetch('https://other.example/mcp', init)).rejects.toThrow('escaped authorized');
  await expect(observedFetch('https://mcp.example/other', init)).rejects.toThrow('escaped authorized');
  expect(fetchCalls).toBe(1);
  await expect(observedFetch('https://mcp.example/mcp', { method: 'POST', body: 'not-json' })).rejects.toThrow('uninspectable MCP POST');
  await expect(observedFetch('https://mcp.example/mcp', { method: 'POST', body: '[]' })).rejects.toThrow('uninspectable MCP POST');
  expect(fetchCalls).toBe(1);
  const response = await observedFetch('https://mcp.example/mcp', { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'observed_status_tool' } }) });
  expect(response.status).toBe(200);
  expect(fetchCalls).toBe(2);
});

// Deliberate synthetic unit data. Never published as external MCP evidence.
async function structuralBundle(change = (_files: any) => {}) {
  const time = '2026-12-03T21:00:10Z';
  const args = { key: 'key-1', correlation: 'attempt-1', money: { minor: '120000', currency: 'RUB' } };
  const result = { content: [], structuredContent: { id: 'payment-1', correlation: 'attempt-1', money: args.money, status: 'pending', expiresAt: '2026-12-03T23:00:00Z' } };
  const trace: any[] = [
    { id: 'list', time, layer: 'sdk', method: 'tools/list', params: {}, outcome: 'result', result: { tools: ['create_payment', 'read_payment', 'read_refunds'].map(name => ({ name, inputSchema: { type: 'object' } })) } },
    { id: 'list-http', time, layer: 'http', callId: 'list', method: 'POST', outcome: 'send', rpc: { method: 'tools/list' } },
    { id: 'lost', time, layer: 'sdk', method: 'tools/call', params: { name: 'create_payment', arguments: args }, outcome: 'unknown' },
    { id: 'lost-http', time, layer: 'http', callId: 'lost', method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: { name: 'create_payment', arguments: args } } },
    { id: 'fault', time, layer: 'fault', callId: 'lost', method: 'drop-response', outcome: 'response_discarded' },
    { id: 'read', time, layer: 'sdk', method: 'tools/call', params: { name: 'read_payment' }, outcome: 'result', result },
    { id: 'read-http', time, layer: 'http', callId: 'read', method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: { name: 'read_payment' } } },
    { id: 'repeat', time, layer: 'sdk', method: 'tools/call', params: { name: 'create_payment', arguments: args }, outcome: 'result', result },
    { id: 'repeat-http', time, layer: 'http', callId: 'repeat', method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: { name: 'create_payment', arguments: args } } },
    { id: 'changed', time, layer: 'sdk', method: 'tools/call', params: { name: 'create_payment', arguments: { ...args, money: { minor: '119999', currency: 'RUB' } } }, outcome: 'local_conflict', networkRequests: 0 },
    { id: 'refund-read', time, layer: 'sdk', method: 'tools/call', params: { name: 'read_refunds', arguments: { payment: 'payment-1' } }, outcome: 'result', result: {
      content: [], structuredContent: {
        partial: { id: 'partial-1', payment: 'payment-1', money: { minor: '10000', currency: 'RUB' }, status: 'succeeded' },
        full: { id: 'full-1', payment: 'payment-1', money: { minor: '110000', currency: 'RUB' }, status: 'succeeded' },
      },
    } },
    { id: 'refund-read-http', time, layer: 'http', callId: 'refund-read', method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: { name: 'read_refunds', arguments: { payment: 'payment-1' } } } },
    { id: 'independent-proof', time, layer: 'operator-effect-ledger', result: {
      before: 0, after: 1, authentication: 'test-auth-observation', proxyPolicyRef: metadata.transport.proxyPolicyRef,
      completeness: true, pagination: 'exhausted-cursor', missedNotificationRecovery: 'authenticated-scan',
      genuine: 'wakeup', fake: 'rejected', mismatched: 'rejected',
    } },
    { id: 'reservation', time, layer: 'store-reservation', sourceRef: 'synthetic-store-read-artifact', result: { expiresAt: '2026-12-03T22:00:00Z' } },
  ];
  for (const event of [...trace]) {
    if (event.layer === 'http') trace.splice(trace.indexOf(event) + 1, 0, {
      id: event.id + '-response', time, layer: 'http', callId: event.callId, method: 'POST', outcome: 'response', status: 200,
    });
  }
  const ref = (role, eventId, pointer) => {
    const event = trace.find(item => item.id === eventId);
    const value = pointer.slice(1).split('/').reduce((value, key) => value[key], event);
    return { role, eventId, pointer, value };
  };
  const observed = refs => ({ outcome: 'observed', explanation: 'Synthetic unit test of structural checks only', refs });
  const proof = (role, field = role) => ref(role, 'independent-proof', '/result/' + field);
  const raw = (role, field) => ref(role, 'repeat', '/result/structuredContent/' + field);
  const observations = {
    correlation: observed([ref('key', 'repeat', '/params/arguments/key'), ref('inputCorrelation', 'repeat', '/params/arguments/correlation'), raw('correlation', 'correlation'), raw('providerPaymentId', 'id'), raw('money', 'money'), raw('status', 'status')]),
    idempotency: observed([ref('originalKey', 'lost', '/params/arguments/key'), ref('repeatedKey', 'repeat', '/params/arguments/key'), ref('originalProviderId', 'read', '/result/structuredContent/id'), raw('repeatedProviderId', 'id'), proof('effectsBefore', 'before'), proof('effectsAfter', 'after')]),
    'changed-args': observed([ref('originalArgs', 'repeat', '/params/arguments'), ref('changedArgs', 'changed', '/params/arguments'), ref('originalKey', 'repeat', '/params/arguments/key'), ref('changedKey', 'changed', '/params/arguments/key'), ref('outcome', 'changed', '/outcome'), ref('networkRequests', 'changed', '/networkRequests')]),
    'lost-response': observed([ref('lostOutcome', 'lost', '/outcome'), ref('recoveredKey', 'lost', '/params/arguments/key'), ref('recoveredCorrelation', 'read', '/result/structuredContent/correlation'), ref('recoveredProviderId', 'read', '/result/structuredContent/id'), proof('effectsBefore', 'before'), proof('effectsAfter', 'after')]),
    'retry-boundaries': observed([proof('proxyPolicyRef')]),
    status: observed([ref('providerPaymentId', 'read', '/result/structuredContent/id'), ref('correlation', 'read', '/result/structuredContent/correlation'), ref('money', 'read', '/result/structuredContent/money'), ref('status', 'read', '/result/structuredContent/status'), proof('authentication')]),
    refunds: observed([
      ...['partial', 'full'].flatMap(prefix => Object.entries({ RefundId: 'id', PaymentId: 'payment', Money: 'money', Status: 'status' }).map(([role, field]) => ref(prefix + role, 'refund-read', '/result/structuredContent/' + prefix + '/' + field))),
      ...['completeness', 'pagination', 'missedNotificationRecovery', 'authentication'].map(name => proof(name)),
    ]),
    'callback-authenticity': observed([proof('genuineOutcome', 'genuine'), proof('fakeOutcome', 'fake'), proof('mismatchedOutcome', 'mismatched'), proof('authentication')]),
    'payment-expiry': observed([
      ...Object.entries({ providerPaymentId: 'id', correlation: 'correlation', money: 'money', status: 'status', paymentExpiresAt: 'expiresAt' })
        .map(([role, field]) => ref(role, 'read', '/result/structuredContent/' + field)),
      ref('reservationExpiresAt', 'reservation', '/result/expiresAt'),
    ]),
  };
  const mapping = Object.fromEntries(['create', 'reconcile', 'refunds', 'verifyNotification'].map(method => [method, {
    tool: method === 'create' ? 'create_payment' : method === 'refunds' ? 'read_refunds' : 'read_payment',
    authenticationEvidence: 'test-auth-observation', fields: method === 'refunds'
      ? { providerRefundId: { eventId: 'refund-read', pointer: '/result/structuredContent/partial/id' } }
      : { providerPaymentId: { eventId: method === 'create' ? 'repeat' : 'read', pointer: '/result/structuredContent/id' } },
  }]));
  const files = { 'trace.json': trace, 'observations.json': observations, 'mapping.json': mapping };
  change(files);
  const path = await directory();
  await writeBundle(path, metadata, files);
  const receipt = { manifestSha256: sha256(await readFile(join(path, 'manifest.json'))), profileId: metadata.profile.id, runnerId: metadata.origin.runnerId, artifactRef: 'synthetic-receipt-only', channel: 'orchestra-attachment' };
  return inspectBundle(path, receipt);
}
it('structurally complete supplied observations still cannot enable checkout or claim live verification', async () => {
  const result = await structuralBundle();
  expect(result).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
  expect(result.remaining.join(' ')).toContain('T03 remains open');
});
const createSourceProblem = 'correlation requires one successful create_payment result with returned identity/correlation/Money/status';
const repeatSourceProblem = 'idempotency requires distinct ordered create_payment calls with identical arguments and linked results';
const originalIdentityProblem = 'original identity must come from the original create result or its mapped recovery before replay';
const conflictSourceProblem = 'changed-args proof must link whole requests to the same actual pre-network conflict';
function evidenceRef(files: any, property: string, role: string) {
  return files['observations.json'][property].refs.find(ref => ref.role === role);
}
it('accepts a returned original create identity before a separate lost replay and successful repeat', async () => {
  const result = await structuralBundle(files => {
    const trace = files['trace.json'];
    const original = structuredClone(trace.find(event => event.id === 'repeat'));
    original.id = 'original';
    trace.splice(trace.findIndex(event => event.id === 'lost'), 0,
      { id: 'original-send', time: original.time, layer: 'http', callId: original.id, method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: original.params } },
      { id: 'original-response', time: original.time, layer: 'http', callId: original.id, method: 'POST', outcome: 'response', status: 200 },
      original,
    );
    evidenceRef(files, 'idempotency', 'originalKey').eventId = original.id;
    evidenceRef(files, 'idempotency', 'originalProviderId').eventId = original.id;
    for (const ref of files['observations.json'].correlation.refs) ref.eventId = original.id;
  });
  expect(result).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
it('retains the original MCP text envelope for create identity and repeated result references', async () => {
  const result = await structuralBundle(files => {
    const repeat = files['trace.json'].find(event => event.id === 'repeat');
    repeat.result = { content: [{ type: 'text', text: JSON.stringify(repeat.result.structuredContent) }] };
    const refs = [
      ...Object.values(files['observations.json']).flatMap((item: any) => item.refs),
      ...Object.values(files['mapping.json']).flatMap((item: any) => Object.values(item.fields)),
    ] as any[];
    for (const ref of refs.filter(ref => ref.eventId === 'repeat' && ref.pointer.startsWith('/result/structuredContent/'))) {
      ref.jsonPointer = ref.pointer.slice('/result/structuredContent'.length);
      ref.pointer = '/result/content/0/text';
    }
  });
  expect(result).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
it.each([
  ['detached create summary', files => { files['trace.json'].find(event => event.id === 'repeat').layer = 'operator-summary'; }, createSourceProblem],
  ['errored create result', files => { files['trace.json'].find(event => event.id === 'repeat').result.isError = true; }, createSourceProblem],
  ['create mapped to read', files => { files['mapping.json'].create.tool = 'read_payment'; }, 'create mapping/input/result must identify the same create_payment call'],
  ['correlation only echoed in request', files => { evidenceRef(files, 'correlation', 'correlation').pointer = '/params/arguments/correlation'; }, createSourceProblem],
  ['create identity from read', files => { evidenceRef(files, 'correlation', 'providerPaymentId').eventId = 'read'; }, createSourceProblem],
  ['missing caller correlation', files => { files['observations.json'].correlation.refs = files['observations.json'].correlation.refs.filter(ref => ref.role !== 'inputCorrelation'); }, 'missing observation role: correlation/inputCorrelation'],
  ['input correlation from another call', files => { evidenceRef(files, 'correlation', 'inputCorrelation').eventId = 'lost'; }, 'correlation requires actual create_payment request key/correlation'],
  ['one create masquerading as repeat', files => { evidenceRef(files, 'idempotency', 'originalKey').eventId = 'repeat'; }, repeatSourceProblem],
  ['unknown repeat result', files => { evidenceRef(files, 'idempotency', 'repeatedKey').eventId = 'lost'; }, 'repeated key must come from a successful create_payment request'],
  ['repeat identity from status read', files => { evidenceRef(files, 'idempotency', 'repeatedProviderId').eventId = 'read'; }, 'repeated identity must come from a successful create_payment result'],
  ['original identity borrowed from repeat', files => { evidenceRef(files, 'idempotency', 'originalProviderId').eventId = 'repeat'; }, originalIdentityProblem],
  ['original identity copied into read request', files => {
    const read = files['trace.json'].find(event => event.id === 'read');
    read.params.arguments = { id: 'payment-1' };
    files['trace.json'].find(event => event.id === 'read-http').rpc.params = structuredClone(read.params);
    evidenceRef(files, 'idempotency', 'originalProviderId').pointer = '/params/arguments/id';
  }, originalIdentityProblem],
  ['repeat with additional argument', files => {
    const repeat = files['trace.json'].find(event => event.id === 'repeat');
    repeat.params.arguments = { ...repeat.params.arguments, unobserved: true };
    files['trace.json'].find(event => event.id === 'repeat-http').rpc.params = structuredClone(repeat.params);
    evidenceRef(files, 'changed-args', 'originalArgs').value = repeat.params.arguments;
  }, repeatSourceProblem],
  ['duplicated original identity', files => { files['observations.json'].idempotency.refs.push({ ...evidenceRef(files, 'idempotency', 'originalProviderId') }); }, originalIdentityProblem],
  ['duplicated repeated key', files => { files['observations.json'].idempotency.refs.push({ ...evidenceRef(files, 'idempotency', 'repeatedKey') }); }, 'repeated key must come from a successful create_payment request'],
  ['identity recovered after replay', files => {
    const trace = files['trace.json'];
    const read = trace.splice(trace.findIndex(event => event.id === 'read'), 1)[0];
    trace.push(read);
  }, originalIdentityProblem],
  ['recovery predating lost call', files => {
    const trace = files['trace.json'];
    const read = trace.splice(trace.findIndex(event => event.id === 'read'), 1)[0];
    trace.splice(trace.findIndex(event => event.id === 'lost'), 0, read);
  }, 'recovery must follow the correlated lost create_payment call'],
  ['recovery key borrowed from replay', files => { evidenceRef(files, 'lost-response', 'recoveredKey').eventId = 'repeat'; }, 'recovery must follow the correlated lost create_payment call'],
  ['duplicated loss outcome', files => { files['observations.json']['lost-response'].refs.push({ ...evidenceRef(files, 'lost-response', 'lostOutcome') }); }, 'missing correlated injected response-loss boundary'],
  ['detached local conflict summary', files => { files['trace.json'].find(event => event.id === 'changed').layer = 'operator-summary'; }, conflictSourceProblem],
  ['conflict outcomes from a summary', files => {
    const proof = files['trace.json'].find(event => event.id === 'independent-proof').result;
    Object.assign(proof, { outcome: 'local_conflict', networkRequests: 0 });
    for (const role of ['outcome', 'networkRequests']) Object.assign(evidenceRef(files, 'changed-args', role), { eventId: 'independent-proof', pointer: '/result/' + role });
  }, conflictSourceProblem],
  ['partial changed arguments', files => {
    Object.assign(evidenceRef(files, 'changed-args', 'changedArgs'), { pointer: '/params/arguments/money', value: { minor: '119999', currency: 'RUB' } });
  }, conflictSourceProblem],
  ['changed key from another call', files => { evidenceRef(files, 'changed-args', 'changedKey').eventId = 'lost'; }, conflictSourceProblem],
  ['duplicated conflict network count', files => { files['observations.json']['changed-args'].refs.push({ ...evidenceRef(files, 'changed-args', 'networkRequests') }); }, conflictSourceProblem],
])('rejects %s with matching values and recomputed receipt/hashes', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result).toMatchObject({ status: 'incomplete', checkout: false });
  expect(result.problems).toContain(expected);
});
it('resolves status and recovery identity from the original MCP text JSON', async () => {
  const result = await structuralBundle(files => {
    const read = files['trace.json'].find(event => event.id === 'read');
    read.result = { content: [{ type: 'text', text: JSON.stringify(read.result.structuredContent) }] };
    const refs = [
      ...Object.values(files['observations.json']).flatMap((observation: any) => observation.refs),
      ...Object.values(files['mapping.json']).flatMap((mapping: any) => Object.values(mapping.fields)),
    ] as any[];
    for (const ref of refs.filter(ref => ref.eventId === 'read')) {
      ref.jsonPointer = ref.pointer.slice('/result/structuredContent'.length);
      ref.pointer = '/result/content/0/text';
    }
  });
  expect(result).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
const statusSourceProblem = 'status requires a successful mapped MCP read with returned identity/correlation/Money/status';
const recoverySourceProblem = 'recovery must use a successful mapped MCP read with returned identity/correlation';
it.each([
  ['detached status summary', files => { files['trace.json'].find(event => event.id === 'read').layer = 'operator-summary'; }, statusSourceProblem],
  ['errored status result', files => { files['trace.json'].find(event => event.id === 'read').result.isError = true; }, statusSourceProblem],
  ['wrong mapped status tool', files => { files['mapping.json'].reconcile.tool = 'read_refunds'; }, statusSourceProblem],
  ['wrong mapped recovery tool', files => { files['mapping.json'].reconcile.tool = 'read_refunds'; }, recoverySourceProblem],
  ['status from create instead of read', files => {
    for (const ref of files['observations.json'].status.refs.filter(ref => ref.eventId === 'read')) ref.eventId = 'repeat';
  }, statusSourceProblem],
  ['status copied into request', files => {
    const read = files['trace.json'].find(event => event.id === 'read');
    read.params.arguments = { status: 'pending' };
    files['trace.json'].find(event => event.id === 'read-http').rpc.params = structuredClone(read.params);
    files['observations.json'].status.refs.find(ref => ref.role === 'status').pointer = '/params/arguments/status';
  }, statusSourceProblem],
  ['recovery correlation copied into request', files => {
    const read = files['trace.json'].find(event => event.id === 'read');
    read.params.arguments = { correlation: 'attempt-1' };
    files['trace.json'].find(event => event.id === 'read-http').rpc.params = structuredClone(read.params);
    files['observations.json']['lost-response'].refs.find(ref => ref.role === 'recoveredCorrelation').pointer = '/params/arguments/correlation';
  }, recoverySourceProblem],
  ['duplicated status identity', files => {
    const refs = files['observations.json'].status.refs;
    refs.push({ ...refs.find(ref => ref.role === 'providerPaymentId') });
  }, statusSourceProblem],
  ['duplicated recovered correlation', files => {
    const refs = files['observations.json']['lost-response'].refs;
    refs.push({ ...refs.find(ref => ref.role === 'recoveredCorrelation') });
  }, recoverySourceProblem],
  ['status from a different successful read', files => splitReadReference(files, 'status', 'status'), statusSourceProblem],
  ['recovered correlation from a different successful read', files => splitReadReference(files, 'lost-response', 'recoveredCorrelation'), recoverySourceProblem],
])('rejects %s despite matching values, recomputed hashes and receipt', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result).toMatchObject({ status: 'incomplete', checkout: false });
  expect(result.problems).toContain(expected);
});
function splitReadReference(files: any, property: string, role: string) {
  const trace = files['trace.json'];
  const read = structuredClone(trace.find(event => event.id === 'read'));
  read.id = 'other-read';
  trace.push(read,
    { id: 'other-read-http', time: read.time, layer: 'http', callId: read.id, method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: read.params } },
    { id: 'other-read-response', time: read.time, layer: 'http', callId: read.id, method: 'POST', outcome: 'response', status: 200 },
  );
  files['observations.json'][property].refs.find(ref => ref.role === role).eventId = read.id;
}
const expirySourceProblem = 'payment expiry requires one successful create_payment or mapped reconcile result with returned identity/correlation/Money/status/deadline';
const reservationSourceProblem = 'reservation expiry requires a separate source-referenced store observation';
it('accepts payment expiry returned by the actual create with an independently observed equal reservation deadline', async () => {
  const result = await structuralBundle(files => {
    for (const ref of files['observations.json']['payment-expiry'].refs.filter(ref => ref.eventId === 'read')) ref.eventId = 'repeat';
    files['trace.json'].find(event => event.id === 'reservation').result.expiresAt = '2026-12-03T23:00:00Z';
    evidenceRef(files, 'payment-expiry', 'reservationExpiresAt').value = '2026-12-03T23:00:00Z';
  });
  expect(result).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
function expiryValue(files: any, role: string, value: unknown) {
  const ref = evidenceRef(files, 'payment-expiry', role);
  const path = ref.pointer.slice(1).split('/');
  const source = path.slice(0, -1).reduce((item, key) => item[key], files['trace.json'].find(event => event.id === ref.eventId));
  source[path.at(-1)!] = value;
  // Keep all observations of this source field consistent, so rejection tests
  // the source/identity contract rather than a stale detached value or checksum.
  for (const item of Object.values(files['observations.json']) as any[]) {
    for (const other of item.refs.filter(other => other.eventId === ref.eventId && other.pointer === ref.pointer)) other.value = value;
  }
}
function expiryIdentity(files: any, role: string, value: unknown) {
  splitReadReference(files, 'payment-expiry', 'paymentExpiresAt');
  for (const ref of files['observations.json']['payment-expiry'].refs.filter(ref => ref.eventId === 'read')) ref.eventId = 'other-read';
  expiryValue(files, role, value);
}
it.each([
  ['detached payment deadline', files => {
    const ref = evidenceRef(files, 'payment-expiry', 'paymentExpiresAt');
    files['trace.json'].find(event => event.id === 'independent-proof').result.paymentExpiresAt = ref.value;
    Object.assign(ref, { eventId: 'independent-proof', pointer: '/result/paymentExpiresAt' });
  }, expirySourceProblem],
  ['deadline echoed in request', files => {
    const read = files['trace.json'].find(event => event.id === 'read');
    read.params.arguments = { expiresAt: read.result.structuredContent.expiresAt };
    files['trace.json'].find(event => event.id === 'read-http').rpc.params = structuredClone(read.params);
    evidenceRef(files, 'payment-expiry', 'paymentExpiresAt').pointer = '/params/arguments/expiresAt';
  }, expirySourceProblem],
  ['deadline split across successful reads', files => splitReadReference(files, 'payment-expiry', 'paymentExpiresAt'), expirySourceProblem],
  ['duplicated deadline', files => {
    files['observations.json']['payment-expiry'].refs.push({ ...evidenceRef(files, 'payment-expiry', 'paymentExpiresAt') });
  }, expirySourceProblem],
  ['missing returned payment identity', files => {
    files['observations.json']['payment-expiry'].refs = files['observations.json']['payment-expiry'].refs.filter(ref => ref.role !== 'providerPaymentId');
  }, expirySourceProblem],
  ['expiry of another payment', files => expiryIdentity(files, 'providerPaymentId', 'payment-other'), 'payment expiry identity/correlation/Money/status mismatch'],
  ['expiry with wrong correlation', files => expiryIdentity(files, 'correlation', 'attempt-other'), 'payment expiry identity/correlation/Money/status mismatch'],
  ['expiry with wrong amount', files => expiryIdentity(files, 'money', { minor: '1', currency: 'RUB' }), 'payment expiry identity/correlation/Money/status mismatch'],
  ['expiry with wrong currency', files => expiryIdentity(files, 'money', { minor: '120000', currency: 'USD' }), 'payment expiry identity/correlation/Money/status mismatch'],
  ['calendar-invalid payment deadline', files => expiryValue(files, 'paymentExpiresAt', '2026-02-31T23:00:00Z'), 'payment expiry not observed separately from reservation'],
  ['calendar-invalid reservation deadline', files => expiryValue(files, 'reservationExpiresAt', '2026-02-31T23:00:00Z'), 'payment expiry not observed separately from reservation'],
  ['unsourced reservation deadline', files => { delete files['trace.json'].find(event => event.id === 'reservation').sourceRef; }, reservationSourceProblem],
  ['reservation deadline from payment provider', files => { files['trace.json'].find(event => event.id === 'reservation').layer = 'sdk'; }, reservationSourceProblem],
  ['duplicated reservation deadline', files => {
    files['observations.json']['payment-expiry'].refs.push({ ...evidenceRef(files, 'payment-expiry', 'reservationExpiresAt') });
  }, reservationSourceProblem],
])('rejects %s despite matching referenced values and recomputed receipt/hashes', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result).toMatchObject({ status: 'incomplete', checkout: false });
  expect(result.problems).toContain(expected);
});
it('accepts linked refund records read on separate pages of the mapped MCP tool', async () => {
  const result = await structuralBundle(files => {
    const trace = files['trace.json'];
    const read = trace.find(event => event.id === 'refund-read');
    const second = structuredClone(read);
    second.id = 'refund-read-two';
    second.params.arguments.cursor = 'next-refund-page';
    delete second.result.structuredContent.partial;
    delete read.result.structuredContent.full;
    trace.push(second,
      { id: 'refund-read-two-http', time: read.time, layer: 'http', callId: second.id, method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: second.params } },
      { id: 'refund-read-two-response', time: read.time, layer: 'http', callId: second.id, method: 'POST', outcome: 'response', status: 200 },
    );
    for (const ref of files['observations.json'].refunds.refs) {
      if (ref.role.startsWith('full')) ref.eventId = second.id;
    }
  });
  expect(result).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
function refundTextResult(files: any) {
  const result = files['trace.json'].find(event => event.id === 'refund-read').result;
  result.content = [{ type: 'text', text: JSON.stringify(result.structuredContent) }];
  delete result.structuredContent;
  for (const ref of [
    ...files['observations.json'].refunds.refs.filter(ref => ref.eventId === 'refund-read'),
    ...Object.values(files['mapping.json'].refunds.fields),
  ] as any[]) {
    ref.jsonPointer = ref.pointer.slice('/result/structuredContent'.length);
    ref.pointer = '/result/content/0/text';
  }
}
it('resolves exact refund fields from actual MCP text JSON while retaining the original SDK envelope', async () => {
  expect(await structuralBundle(refundTextResult)).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
it.each([
  ['non-JSON text', files => { files['trace.json'].find(event => event.id === 'refund-read').result.content[0].text = 'Unstructured refund report'; }],
  ['missing decoded field', files => { files['observations.json'].refunds.refs.find(ref => ref.role === 'partialRefundId').jsonPointer = '/partial/missing'; }],
  ['malformed decoded pointer', files => { files['observations.json'].refunds.refs.find(ref => ref.role === 'partialRefundId').jsonPointer = { pointer: '/partial/id' }; }],
])('rejects %s instead of trusting a detached decoded refund value', async (_label, change) => {
  const result = await structuralBundle(files => { refundTextResult(files); change(files); });
  expect(result).toMatchObject({ status: 'incomplete', checkout: false });
  expect(result.problems).toContain('mismatched trace value: refunds');
});
function refundValue(files: any, role: string, value: unknown) {
  const ref = files['observations.json'].refunds.refs.find(ref => ref.role === role);
  const path = ref.pointer.slice(1).split('/');
  const source = path.slice(0, -1).reduce((item, key) => item[key], files['trace.json'].find(event => event.id === ref.eventId));
  source[path.at(-1)!] = value;
  ref.value = value;
}
it.each([
  ['operator summary replacing MCP refunds', files => { files['trace.json'].find(event => event.id === 'refund-read').layer = 'operator-summary'; }, 'refund records require a successful mapped MCP read: partial'],
  ['errored refund read', files => { files['trace.json'].find(event => event.id === 'refund-read').result.isError = true; }, 'refund records require a successful mapped MCP read: partial'],
  ['missing refund envelope', files => { delete files['trace.json'].find(event => event.id === 'refund-read').result.content; }, 'refund records require a successful mapped MCP read: partial'],
  ['unsuccessful refund transport', files => { files['trace.json'].find(event => event.id === 'refund-read-http-response').status = 401; }, 'missing successful tools/call HTTP response'],
  ['wrong mapped refund tool', files => { files['mapping.json'].refunds.tool = 'read_payment'; }, 'refund records require a successful mapped MCP read: partial'],
  ['partial refund of another payment', files => refundValue(files, 'partialPaymentId', 'payment-other'), 'refund payment linkage/status missing'],
  ['full refund of another payment', files => refundValue(files, 'fullPaymentId', 'payment-other'), 'refund payment linkage/status missing'],
  ['missing partial status', files => refundValue(files, 'partialStatus', ''), 'refund payment linkage/status missing'],
  ['missing full status', files => refundValue(files, 'fullStatus', ''), 'refund payment linkage/status missing'],
  ['partial currency mismatch', files => refundValue(files, 'partialMoney', { minor: '10000', currency: 'USD' }), 'incomplete authenticated refund scan'],
  ['full currency mismatch', files => refundValue(files, 'fullMoney', { minor: '110000', currency: 'USD' }), 'incomplete authenticated refund scan'],
  ['ambiguous duplicated refund reference', files => { const refs = files['observations.json'].refunds.refs; refs.push({ ...refs.find(ref => ref.role === 'partialRefundId') }); }, 'refund records require a successful mapped MCP read: partial'],
  ['refund status in request instead of result', files => {
    const read = files['trace.json'].find(event => event.id === 'refund-read');
    read.params.arguments.status = 'succeeded';
    files['trace.json'].find(event => event.id === 'refund-read-http').rpc.params = structuredClone(read.params);
    files['observations.json'].refunds.refs.find(ref => ref.role === 'partialStatus').pointer = '/params/arguments/status';
  }, 'refund records require a successful mapped MCP read: partial'],
])('rejects %s with recomputed hashes and unchanged correlated values', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result).toMatchObject({ status: 'incomplete', checkout: false });
  expect(result.problems).toContain(expected);
});
function paginate(files: any) {
  const trace = files['trace.json'];
  const first = trace.find(event => event.id === 'list');
  const tools = first.result.tools.splice(1);
  first.result.nextCursor = 'page-two';
  trace.splice(trace.findIndex(event => event.id === 'lost'), 0,
    { id: 'list-two-send', time: first.time, layer: 'http', callId: 'list-two', method: 'POST', outcome: 'send', rpc: { method: 'tools/list', params: { cursor: 'page-two' } } },
    { id: 'list-two-response', time: first.time, layer: 'http', callId: 'list-two', method: 'POST', outcome: 'response', status: 200 },
    { id: 'list-two', time: first.time, layer: 'sdk', method: 'tools/list', params: { cursor: 'page-two' }, outcome: 'result', result: { tools } },
  );
}
it('accepts a connected cursor chain with correlated HTTP discovery and terminal page', async () => {
  expect(await structuralBundle(paginate)).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
it.each([
  ['missing first page', files => { files['trace.json'].find(event => event.id === 'list').params = { cursor: 'unseen-page' }; }, 'disconnected tools/list pagination'],
  ['missing continuation', files => { files['trace.json'].find(event => event.id === 'list').result.nextCursor = 'missing-page'; }, 'incomplete tools/list pagination'],
  ['skipped cursor', files => { paginate(files); files['trace.json'].find(event => event.id === 'list-two').params.cursor = 'skipped-page'; }, 'disconnected tools/list pagination'],
  ['cursor cycle', files => { paginate(files); files['trace.json'].find(event => event.id === 'list-two').result.nextCursor = 'page-two'; }, 'invalid/repeated tools/list cursor'],
  ['empty cursor', files => { files['trace.json'].find(event => event.id === 'list').result.nextCursor = ''; }, 'invalid/repeated tools/list cursor'],
  ['unrelated terminal page', files => { paginate(files); delete files['trace.json'].find(event => event.id === 'list').result.nextCursor; }, 'disconnected tools/list pagination'],
  ['duplicated schema', files => { const tools = files['trace.json'].find(event => event.id === 'list').result.tools; tools.push(tools[0]); }, 'invalid/duplicate tools/list schema'],
  ['call before discovery finishes', files => { paginate(files); const trace = files['trace.json']; const page = trace.splice(trace.findIndex(event => event.id === 'list-two'), 1)[0]; trace.push(page); }, 'call preceded complete tools/list discovery'],
  ['uncorrelated wire cursor', files => { paginate(files); files['trace.json'].find(event => event.id === 'list-two-send').rpc.params.cursor = 'other-page'; }, 'missing correlated SDK/HTTP list trace'],
  ['unsuccessful discovery response', files => { files['trace.json'].find(event => event.id === 'list-http-response').status = 401; }, 'missing successful tools/list HTTP response'],
  ['missing tool result envelope', files => { delete files['trace.json'].find(event => event.id === 'repeat').result.content; }, 'missing successful tools/call create_payment'],
  ['unsuccessful create response', files => { files['trace.json'].find(event => event.id === 'repeat-http-response').status = 503; }, 'missing successful tools/call HTTP response'],
  ['failed recovery tool', files => { files['trace.json'].find(event => event.id === 'read').result.isError = true; }, recoverySourceProblem],
  ['unrelated response loss', files => { files['trace.json'].find(event => event.id === 'fault').callId = 'unrelated-call'; }, 'missing correlated injected response-loss boundary'],
])('rejects %s despite intact bundle hashes', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result).toMatchObject({ status: 'incomplete', checkout: false });
  expect(result.problems).toContain(expected);
});
it.each([
  ['second effect', files => { files['trace.json'].find(event => event.id === 'independent-proof').result.after = 2; files['observations.json'].idempotency.refs.find(ref => ref.role === 'effectsAfter').value = 2; files['observations.json']['lost-response'].refs.find(ref => ref.role === 'effectsAfter').value = 2; }, 'missing single-effect proof: idempotency'],
  ['mismatched value', files => { files['observations.json'].status.refs.find(ref => ref.role === 'money').value = { minor: '1', currency: 'RUB' }; }, 'mismatched trace value: status'],
  ['mismatched HTTP input', files => { files['trace.json'].find(event => event.id === 'repeat-http').rpc.params.arguments = { key: 'other-key' }; }, 'missing correlated SDK/HTTP call trace'],
  ['different key conflict', files => { files['trace.json'].find(event => event.id === 'changed').params.arguments.key = 'different-key'; files['observations.json']['changed-args'].refs.find(ref => ref.role === 'changedKey').value = 'different-key'; }, 'changed arguments did not fail before network'],
  ['invalid mapping', files => { files['mapping.json'].create.fields.providerPaymentId.pointer = '/result/missing'; }, 'missing mapping field reference: create'],
  ['forged callback accepted', files => { files['trace.json'].find(event => event.id === 'independent-proof').result.fake = 'verified'; files['observations.json']['callback-authenticity'].refs.find(ref => ref.role === 'fakeOutcome').value = 'verified'; }, 'unsafe/unproven notification verification'],
  ['changed args reached network', files => { files['trace.json'].push({ id: 'changed-http', time: '2026-12-03T21:00:11Z', layer: 'http', callId: 'changed', method: 'POST' }); }, 'changed args reached network'],
])('rejects %s even with recomputed hashes and receipt', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result.status).toBe('incomplete');
  expect(result.problems).toContain(expected);
  expect(result.checkout).toBe(false);
});
