import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { assertRedacted, redact } from './redact.mjs';
export const probeVersion = '1.0.0';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(message); };
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const date = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
export async function writeBundle(directory, metadata, files, secrets = []) {
  const entries = {};
  for (const [name, value] of Object.entries(files)) {
    if (!/^[a-z][a-z0-9-]*\.json$/.test(name) || name === 'manifest.json') fail('invalid bundle filename');
    const bytes = JSON.stringify(redact(value, secrets), null, 2) + '\n';
    await writeFile(resolve(directory, name), bytes, { flag: 'wx', mode: 0o600 });
    entries[name] = sha256(bytes);
  }
  const manifest = { ...redact(metadata, secrets), format: 'payment-mcp-evidence/v1', files: entries };
  assertRedacted(manifest);
  await writeFile(resolve(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
async function readSafe(root, name) {
  if (!/^[a-z][a-z0-9-]*\.json$/.test(name)) fail('unsafe bundle path');
  const path = resolve(root, name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024 || !(await realpath(path)).startsWith(root + sep)) fail('unsafe or oversized bundle file');
  return readFile(path);
}
/** Check integrity/completeness. This does NOT authenticate a live provider or enable checkout. */
export async function inspectBundle(directory, receipt) {
  const root = await realpath(directory);
  const manifestBytes = await readSafe(root, 'manifest.json');
  const manifestDigest = sha256(manifestBytes);
  const manifest = JSON.parse(manifestBytes);
  const problems = [];
  const require = (condition, message) => { if (!condition) problems.push(message); };
  require(manifest.format === 'payment-mcp-evidence/v1', 'unsupported bundle format');
  require(date(manifest.generatedAt) && date(manifest.startedAt) && Date.parse(manifest.startedAt) <= Date.parse(manifest.generatedAt), 'missing/invalid observation times');
  require(/^[a-f0-9]{40}$/.test(manifest.sourceRevision ?? ''), 'missing full source revision');
  require(manifest.probe?.name === 'ukassa-payment-probe' && manifest.probe.version === probeVersion, 'unknown probe/version');
  require(manifest.sdk?.name === '@modelcontextprotocol/sdk' && text(manifest.sdk.version), 'missing SDK version');
  require(manifest.transport?.name === 'streamable-http' && text(manifest.transport.version) &&
    manifest.transport.retryPolicy === 'no-tool-call-replay' && text(manifest.transport.proxyPolicyRef), 'missing transport/proxy retry boundaries');
  require(['operator-run', 'authorized-runner'].includes(manifest.origin?.kind) && text(manifest.origin?.runnerId) && text(manifest.origin?.authorizationRef), 'missing authorized origin');
  require(manifest.profile?.mode === 'test' && text(manifest.profile?.id) && text(manifest.profile?.storeId) && text(manifest.endpointLabel), 'missing explicit test profile/store/endpoint label');
  // The receipt is supplied separately by the trusted attachment/runner channel.
  // A self-authored manifest and checksums alone cannot establish provenance.
  require(receipt?.manifestSha256 === manifestDigest && receipt?.profileId === manifest.profile?.id &&
    receipt?.runnerId === manifest.origin?.runnerId && text(receipt?.artifactRef) &&
    ['orchestra-attachment', 'authorized-runner-artifact'].includes(receipt?.channel), 'missing/mismatched independent artifact receipt');
  const files = {};
  const entries = Object.entries(manifest.files ?? {});
  require(entries.length > 0 && entries.length <= 16, 'missing/excessive file inventory');
  if (entries.length > 16) fail('excessive file inventory');
  for (const [name, digest] of entries) {
    const bytes = await readSafe(root, name);
    require(/^[a-f0-9]{64}$/.test(digest) && sha256(bytes) === digest, 'checksum mismatch: ' + name);
    const data = JSON.parse(bytes);
    assertRedacted(data);
    files[name] = data;
  }
  assertRedacted(manifest);
  const listed = (await readdir(root)).sort();
  require(JSON.stringify(listed) === JSON.stringify(['manifest.json', ...Object.keys(files)].sort()), 'unmanifested bundle files');
  const events = files['trace.json'];
  require(Array.isArray(events) && events.length > 0, 'missing protocol trace');
  const trace = Array.isArray(events) ? events : [];
  if (trace.length > 10000) fail('excessive trace event count');
  const ids = new Set();
  for (const event of trace) {
    require(text(event.id) && !ids.has(event.id) && date(event.time) && Date.parse(event.time) >= Date.parse(manifest.startedAt) && Date.parse(event.time) <= Date.parse(manifest.generatedAt), 'invalid/duplicate trace identity/time');
    ids.add(event.id);
  }
  const lists = trace.filter(event => event.layer === 'sdk' && event.method === 'tools/list' && event.outcome === 'result' && Array.isArray(event.result?.tools));
  require(lists.length > 0, 'missing real MCP tools/list result');
  // A terminal page alone does not establish a complete listing. Require one
  // chain starting without a cursor, consuming each returned cursor exactly once.
  let expectedCursor;
  let terminal = false;
  const cursors = new Set();
  const toolNames = new Set();
  const successfulResponse = callId => trace.some(event => event.layer === 'http' && event.callId === callId && event.method === 'POST' && event.outcome === 'response' && Number.isInteger(event.status) && event.status >= 200 && event.status < 300);
  for (const list of lists) {
    require(!terminal && list.params && typeof list.params === 'object' && !Array.isArray(list.params) && list.params.cursor === expectedCursor, 'disconnected tools/list pagination');
    const next = list.result.nextCursor;
    if (next === undefined) terminal = true;
    else {
      require(text(next) && !cursors.has(next), 'invalid/repeated tools/list cursor');
      cursors.add(next);
    }
    expectedCursor = next;
    for (const tool of list.result.tools) {
      require(text(tool?.name) && !toolNames.has(tool?.name) && tool?.inputSchema?.type === 'object', 'invalid/duplicate tools/list schema');
      toolNames.add(tool?.name);
    }
    require(trace.some(event => event.layer === 'http' && event.callId === list.id && event.method === 'POST' && event.outcome === 'send' && event.rpc?.method === 'tools/list' && isDeepStrictEqual(event.rpc.params ?? {}, list.params)), 'missing correlated SDK/HTTP list trace');
    require(successfulResponse(list.id), 'missing successful tools/list HTTP response');
  }
  require(lists.length > 0 && terminal && expectedCursor === undefined, 'incomplete tools/list pagination');
  require(lists.some(event => event.result.tools.some(tool => tool.name === 'create_payment' && tool.inputSchema?.type === 'object')), 'create_payment absent from observed schema');
  const calls = trace.filter(event => event.layer === 'sdk' && event.method === 'tools/call');
  const successfulToolResult = event => event.outcome === 'result' && Array.isArray(event.result?.content) && !event.result.isError;
  require(calls.some(event => event.params?.name === 'create_payment' && successfulToolResult(event)), 'missing successful tools/call create_payment');
  for (const call of calls) {
    require(lists.some(list => Date.parse(list.time) <= Date.parse(call.time) && list.result.tools.some(tool => tool.name === call.params?.name)), 'call tool missing from prior observed tools/list');
    require(lists.length > 0 && lists.every(list => trace.indexOf(list) < trace.indexOf(call) && Date.parse(list.time) <= Date.parse(call.time)), 'call preceded complete tools/list discovery');
    if (call.outcome === 'local_conflict') {
      require(call.networkRequests === 0 && !trace.some(event => event.layer === 'http' && event.callId === call.id), 'changed args reached network');
    } else {
      require(trace.some(event => event.layer === 'http' && event.callId === call.id && event.method === 'POST' && event.outcome === 'send' && event.rpc?.method === 'tools/call' && isDeepStrictEqual(event.rpc?.params, call.params)), 'missing correlated SDK/HTTP call trace');
      if (call.outcome === 'result') {
        require(Array.isArray(call.result?.content), 'missing MCP tool result envelope');
        require(successfulResponse(call.id), 'missing successful tools/call HTTP response');
      }
    }
  }
  const lookup = ref => {
    const event = trace.find(candidate => candidate.id === ref?.eventId);
    if (!event || typeof ref?.pointer !== 'string' || !ref.pointer.startsWith('/')) return undefined;
    const at = (source, path) => {
      if (path === '') return source;
      if (typeof path !== 'string' || !path.startsWith('/')) return undefined;
      return path.slice(1).split('/').reduce((value, segment) => {
        const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
        return value && typeof value === 'object' && Object.hasOwn(value, key) ? value[key] : undefined;
      }, source);
    };
    let value = at(event, ref.pointer);
    // Explicitly decode an actual MCP text result without inventing a second
    // SDK event or allowing a detached normalized record to replace its source.
    if (ref.jsonPointer !== undefined) {
      if (typeof value !== 'string') return undefined;
      try { value = at(JSON.parse(value), ref.jsonPointer); } catch { return undefined; }
    }
    return value;
  };
  const observations = files['observations.json'];
  const mandatory = ['correlation', 'idempotency', 'changed-args', 'lost-response', 'retry-boundaries', 'status', 'refunds', 'callback-authenticity', 'payment-expiry'];
  for (const property of mandatory) {
    const item = observations?.[property];
    require(item?.outcome === 'observed' && text(item?.explanation) && Array.isArray(item?.refs) && item.refs.length > 0, 'missing observation: ' + property);
    for (const ref of item?.refs ?? []) {
      const event = trace.find(candidate => candidate.id === ref.eventId);
      require(event !== undefined && typeof ref.pointer === 'string' && ref.pointer.startsWith('/'), 'missing trace reference: ' + property);
      require(lookup(ref) !== undefined && JSON.stringify(lookup(ref)) === JSON.stringify(ref.value), 'mismatched trace value: ' + property);
    }
  }
  const requiredRoles = {
    correlation: ['key', 'inputCorrelation', 'correlation', 'providerPaymentId', 'money', 'status'],
    idempotency: ['originalKey', 'repeatedKey', 'originalProviderId', 'repeatedProviderId', 'effectsBefore', 'effectsAfter'],
    'changed-args': ['originalArgs', 'changedArgs', 'originalKey', 'changedKey', 'outcome', 'networkRequests'],
    'lost-response': ['lostOutcome', 'recoveredKey', 'recoveredCorrelation', 'recoveredProviderId', 'effectsBefore', 'effectsAfter'],
    'retry-boundaries': ['proxyPolicyRef'],
    status: ['providerPaymentId', 'correlation', 'money', 'status', 'authentication'],
    refunds: ['partialRefundId', 'fullRefundId', 'partialPaymentId', 'fullPaymentId', 'partialMoney', 'fullMoney', 'partialStatus', 'fullStatus', 'completeness', 'pagination', 'missedNotificationRecovery', 'authentication'],
    'callback-authenticity': ['genuineOutcome', 'fakeOutcome', 'mismatchedOutcome', 'authentication'],
    'payment-expiry': ['providerPaymentId', 'correlation', 'money', 'status', 'paymentExpiresAt', 'reservationExpiresAt'],
  };
  const roles = {};
  for (const [property, names] of Object.entries(requiredRoles)) {
    const refs = observations?.[property]?.refs ?? [];
    roles[property] = Object.fromEntries(refs.map(ref => [ref.role, lookup(ref)]));
    for (const name of names) require(roles[property][name] !== undefined, 'missing observation role: ' + property + '/' + name);
  }
  const c = roles.correlation;
  const i = roles.idempotency;
  const lost = roles['lost-response'];
  const mapping = files['mapping.json'];
  // Source linkage is distinct from equality: summaries or fields from unrelated
  // calls cannot establish an actual create, repeat or authenticated read.
  const sourceCall = (property, names, tool, root, successful, problem) => {
    const refs = observations?.[property]?.refs ?? [];
    const matches = names.map(name => refs.filter(ref => ref.role === name));
    const call = trace.find(event => event.id === matches[0]?.[0]?.eventId);
    const valid = matches.every(items => items.length === 1 && items[0].eventId === call?.id &&
      typeof items[0].pointer === 'string' && (items[0].pointer === root || items[0].pointer.startsWith(root + '/'))) &&
      call?.layer === 'sdk' && call.method === 'tools/call' && call.params?.name === tool &&
      (!successful || successfulToolResult(call));
    require(valid, problem);
    return valid ? call : undefined;
  };
  const mappedRead = (property, names, tool, problem) => {
    const call = sourceCall(property, names, tool, '/result', true, problem);
    require(call !== undefined && tool !== 'create_payment', problem);
    return call && tool !== 'create_payment' ? call : undefined;
  };
  const before = (first, second) => first && second && trace.indexOf(first) < trace.indexOf(second) && Date.parse(first.time) <= Date.parse(second.time);
  const validMoney = value => value && typeof value.minor === 'string' && /^[1-9][0-9]{0,18}$/.test(value.minor) && BigInt(value.minor) <= 9223372036854775807n && typeof value.currency === 'string' && /^[A-Z]{3}$/.test(value.currency);
  require(text(c.key) && text(c.correlation) && c.inputCorrelation === c.correlation && text(c.providerPaymentId) && validMoney(c.money) && text(c.status), 'missing exact correlated identity/Money/status');
  const createInput = sourceCall('correlation', ['key', 'inputCorrelation'], 'create_payment', '/params/arguments', true,
    'correlation requires actual create_payment request key/correlation');
  const createResult = sourceCall('correlation', ['correlation', 'providerPaymentId', 'money', 'status'], 'create_payment', '/result', true,
    'correlation requires one successful create_payment result with returned identity/correlation/Money/status');
  require(createInput !== undefined && createInput === createResult && mapping?.create?.tool === 'create_payment', 'create mapping/input/result must identify the same create_payment call');
  require(i.originalKey === c.key && i.repeatedKey === c.key && i.originalProviderId === c.providerPaymentId && i.repeatedProviderId === c.providerPaymentId, 'repeat create identity mismatch');
  const originalCreate = sourceCall('idempotency', ['originalKey'], 'create_payment', '/params/arguments', false, 'original key must come from an actual create_payment request');
  const repeatedCreate = sourceCall('idempotency', ['repeatedKey'], 'create_payment', '/params/arguments', true, 'repeated key must come from a successful create_payment request');
  const repeatedResult = sourceCall('idempotency', ['repeatedProviderId'], 'create_payment', '/result', true, 'repeated identity must come from a successful create_payment result');
  require(before(originalCreate, repeatedCreate) && repeatedCreate === repeatedResult &&
    isDeepStrictEqual(originalCreate?.params?.arguments, repeatedCreate?.params?.arguments) &&
    (createResult === originalCreate || createResult === repeatedCreate), 'idempotency requires distinct ordered create_payment calls with identical arguments and linked results');
  for (const [name, observation] of [['idempotency', i], ['lost-response', lost]]) {
    require(Number.isSafeInteger(observation.effectsBefore) && Number.isSafeInteger(observation.effectsAfter) && observation.effectsBefore >= 0 && observation.effectsAfter - observation.effectsBefore === 1, 'missing single-effect proof: ' + name);
  }
  require(lost.lostOutcome === 'unknown' && lost.recoveredKey === c.key && lost.recoveredCorrelation === c.correlation && lost.recoveredProviderId === c.providerPaymentId, 'lost-response recovery identity mismatch');
  const recovery = mappedRead('lost-response', ['recoveredProviderId', 'recoveredCorrelation'], mapping?.reconcile?.tool,
    'recovery must use a successful mapped MCP read with returned identity/correlation');
  const changed = roles['changed-args'];
  require(changed.originalArgs !== undefined && changed.changedArgs !== undefined && !isDeepStrictEqual(changed.originalArgs, changed.changedArgs) && changed.originalKey === c.key && changed.changedKey === c.key && changed.outcome === 'local_conflict' && changed.networkRequests === 0, 'changed arguments did not fail before network');
  const originalArgs = sourceCall('changed-args', ['originalArgs', 'originalKey'], 'create_payment', '/params/arguments', false, 'original arguments/key must come from an actual create_payment request');
  const conflict = sourceCall('changed-args', ['changedArgs', 'changedKey'], 'create_payment', '/params/arguments', false, 'changed arguments/key must come from an actual create_payment local conflict');
  const changedRefs = observations?.['changed-args']?.refs ?? [];
  require(before(originalArgs, conflict) && conflict?.outcome === 'local_conflict' &&
    isDeepStrictEqual(changed.originalArgs, originalArgs?.params?.arguments) && isDeepStrictEqual(changed.changedArgs, conflict?.params?.arguments) &&
    isDeepStrictEqual(changed.originalArgs, repeatedCreate?.params?.arguments) &&
    ['outcome', 'networkRequests'].every(role => {
      const refs = changedRefs.filter(ref => ref.role === role);
      return refs.length === 1 && refs[0].eventId === conflict?.id && refs[0].pointer === '/' + role && refs[0].jsonPointer === undefined;
    }), 'changed-args proof must link whole requests to the same actual pre-network conflict');
  const lossRefs = observations?.['lost-response']?.refs?.filter(ref => ref.role === 'lostOutcome') ?? [];
  const lossRef = lossRefs[0];
  const lostCall = calls.find(event => event.id === lossRef?.eventId);
  require(lossRefs.length === 1 && lostCall?.params?.name === 'create_payment' && lostCall.outcome === 'unknown' && lossRef?.pointer === '/outcome' && lossRef.jsonPointer === undefined && trace.some(event => event.layer === 'fault' && event.callId === lostCall.id && event.method === 'drop-response' && event.outcome === 'response_discarded'), 'missing correlated injected response-loss boundary');
  const lostKey = sourceCall('lost-response', ['recoveredKey'], 'create_payment', '/params/arguments', false, 'recovery key must link to the lost create_payment request');
  require(lostCall !== undefined && lostKey === lostCall && before(lostCall, recovery), 'recovery must follow the correlated lost create_payment call');
  const originalIdRef = observations?.idempotency?.refs?.filter(ref => ref.role === 'originalProviderId') ?? [];
  const originalResult = trace.find(event => event.id === originalIdRef[0]?.eventId);
  require(originalIdRef.length === 1 && typeof originalIdRef[0].pointer === 'string' && originalIdRef[0].pointer.startsWith('/result/') &&
    ((originalResult === originalCreate && originalResult && successfulToolResult(originalResult)) ||
      (originalCreate === lostCall && originalResult === recovery && before(recovery, repeatedCreate))),
    'original identity must come from the original create result or its mapped recovery before replay');
  for (const call of calls) {
    require(trace.filter(event => event.layer === 'http' && event.callId === call.id && event.outcome === 'send' && event.rpc?.method === 'tools/call').length <= 1, 'implicit tool-call replay observed');
  }
  require(roles['retry-boundaries'].proxyPolicyRef === manifest.transport?.proxyPolicyRef, 'proxy retry policy mismatch');
  const status = roles.status;
  require(status.providerPaymentId === c.providerPaymentId && status.correlation === c.correlation && status.money?.minor === c.money?.minor && status.money?.currency === c.money?.currency && text(status.status) && text(status.authentication), 'authenticated status correlation/Money missing');
  mappedRead('status', ['providerPaymentId', 'correlation', 'money', 'status'], mapping?.reconcile?.tool,
    'status requires a successful mapped MCP read with returned identity/correlation/Money/status');
  const refund = roles.refunds;
  require(text(refund.partialRefundId) && text(refund.fullRefundId) && refund.partialRefundId !== refund.fullRefundId && validMoney(refund.partialMoney) && validMoney(refund.fullMoney) && refund.partialMoney.currency === c.money?.currency && refund.fullMoney.currency === c.money?.currency && refund.completeness === true && text(refund.pagination) && text(refund.missedNotificationRecovery) && text(refund.authentication), 'incomplete authenticated refund scan');
  require(refund.partialPaymentId === c.providerPaymentId && refund.fullPaymentId === c.providerPaymentId && text(refund.partialStatus) && text(refund.fullStatus), 'refund payment linkage/status missing');
  // An operator summary can supplement authentication/pagination observations,
  // but cannot substitute for the actual MCP refund read and its linked records.
  // Both refunds may occur in one result or in separate pages of the mapped tool.
  for (const prefix of ['partial', 'full']) {
    const recordRoles = [prefix + 'RefundId', prefix + 'PaymentId', prefix + 'Money', prefix + 'Status'];
    mappedRead('refunds', recordRoles, mapping?.refunds?.tool,
      'refund records require a successful mapped MCP read: ' + prefix);
  }
  const callback = roles['callback-authenticity'];
  require(['verified', 'wakeup'].includes(callback.genuineOutcome) && ['rejected', 'wakeup'].includes(callback.fakeOutcome) && ['rejected', 'wakeup'].includes(callback.mismatchedOutcome) && text(callback.authentication), 'unsafe/unproven notification verification');
  const expiry = roles['payment-expiry'];
  const expiryRefs = observations?.['payment-expiry']?.refs ?? [];
  const paymentRefs = expiryRefs.filter(ref => ref.role === 'paymentExpiresAt');
  const reservationRefs = expiryRefs.filter(ref => ref.role === 'reservationExpiresAt');
  const paymentRef = paymentRefs[0];
  const reservationRef = reservationRefs[0];
  const expiryTool = trace.find(event => event.id === paymentRef?.eventId)?.params?.name;
  const expiryProblem = 'payment expiry requires one successful create_payment or mapped reconcile result with returned identity/correlation/Money/status/deadline';
  const paymentExpiryCall = sourceCall('payment-expiry', ['providerPaymentId', 'correlation', 'money', 'status', 'paymentExpiresAt'], expiryTool, '/result', true, expiryProblem);
  require(paymentExpiryCall !== undefined && (expiryTool === 'create_payment' || expiryTool === mapping?.reconcile?.tool), expiryProblem);
  require(expiry.providerPaymentId === c.providerPaymentId && expiry.correlation === c.correlation &&
    validMoney(expiry.money) && expiry.money.minor === c.money?.minor && expiry.money.currency === c.money?.currency && text(expiry.status),
    'payment expiry identity/correlation/Money/status mismatch');
  // Reservation expiry is a store observation, not a second alias of the
  // provider deadline or an application TTL copied into an operator summary.
  const reservationEvent = trace.find(event => event.id === reservationRef?.eventId);
  require(reservationRefs.length === 1 && reservationEvent?.layer === 'store-reservation' && text(reservationEvent.sourceRef) &&
    reservationEvent.id !== paymentRef?.eventId && typeof reservationRef?.pointer === 'string' && reservationRef.pointer.startsWith('/result/'),
    'reservation expiry requires a separate source-referenced store observation');
  require(date(expiry.paymentExpiresAt) && date(expiry.reservationExpiresAt) && paymentRef && reservationRef && (paymentRef.eventId !== reservationRef.eventId || paymentRef.pointer !== reservationRef.pointer), 'payment expiry not observed separately from reservation');
  // Deliberately separate machine-checkable completeness from interpretation.
  // One payment screenshot, booleans or normalized claims cannot prove behavior.
  for (const method of ['create', 'reconcile', 'refunds', 'verifyNotification']) {
    const item = mapping?.[method];
    require(text(item?.tool) && lists.some(list => list.result.tools.some(tool => tool.name === item.tool)) &&
      text(item?.authenticationEvidence) && item.fields && Object.keys(item.fields).length > 0, 'missing actual mapping: ' + method);
    for (const field of Object.values(item?.fields ?? {})) {
      require(lookup(field) !== undefined, 'missing mapping field reference: ' + method);
    }
  }
  return {
    status: problems.length ? 'incomplete' : 'complete_for_mapping_review',
    checkout: false,
    manifestSha256: manifestDigest,
    problems,
    remaining: ['Review referenced raw protocol/effect/fault evidence against every AC; checksum integrity is not live provenance.',
      'Bind only actual proven tool fields/authentication/retry/expiry semantics in payment-observed.md and the adapter; T03 remains open until then.'],
  };
}
