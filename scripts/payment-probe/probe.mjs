import { readFile, mkdir, lstat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { probeVersion, writeBundle } from './bundle.mjs';

import { pointer, createArgumentGuard, createObservedFetch } from './runner.mjs';

// Deliberately no default endpoint/profile or discovery of application Secrets.
// This entrypoint is for an explicitly authorized OPERATOR runner only.
const startedAt = new Date().toISOString();
const trace = [];
let transport;
let client;
let config;
let token;
let activeCall = 'initialize';
let lossCall;
let sequence = 0;
const record = entry => trace.push({ id: `http-${++sequence}`, time: new Date().toISOString(), ...entry });
try {
  const [configPath, secretPath, outputPath, ...extra] = process.argv.slice(2);
  if (!configPath || !secretPath || !outputPath || extra.length) throw new Error('usage');
  config = JSON.parse(await readFile(configPath, 'utf8'));
  if (config.profile?.mode !== 'test' || !config.profile.id || !config.profile.storeId ||
      !['operator-run', 'authorized-runner'].includes(config.origin?.kind) ||
      !config.origin.runnerId || !config.origin.authorizationRef || !config.endpointLabel ||
      !config.proxyPolicyRef || !Array.isArray(config.authorizedTools) || !Array.isArray(config.steps) ||
      !Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 60000 || config.steps.length > 50) throw new Error('invalid explicit test profile');
  const endpoint = new URL(config.endpoint);
  // Private endpoints are allowed only by the operator's explicit test runner profile.
  // Redirects are disabled so the credential cannot follow a server redirect.
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('invalid endpoint');
  const stat = await lstat(secretPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384 || (stat.mode & 0o077)) throw new Error('secret must be a private regular mounted file');
  const secret = JSON.parse(await readFile(secretPath, 'utf8'));
  token = secret.bearerToken;
  if (typeof token !== 'string' || token.length < 16 || /[\s\u0000-\u001f]/.test(token) || Object.keys(secret).join(',') !== 'bearerToken') throw new Error('unsupported scoped credential file');
  const stepIds = new Set(['initialize', 'tools-list']);
  for (const step of config.steps) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(step.id) || stepIds.has(step.id) || /^(http-|tools-list-)/.test(step.id) || !config.authorizedTools.includes(step.tool) ||
        !step.arguments || typeof step.arguments !== 'object' || Array.isArray(step.arguments) ||
        (step.fault !== undefined && step.fault !== 'drop-response') || (step.fault && step.tool !== 'create_payment')) throw new Error('invalid/unauthorized step');
    stepIds.add(step.id);
    if (step.tool === 'create_payment' && (!pointer(step.arguments, step.binding?.keyPointer) || !pointer(step.arguments, step.binding?.correlationPointer))) throw new Error('missing actual correlation/key binding');
  }
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim();
  // A dirty tree has no reproducible source revision. Operator exports must include a commit.
  if (execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8', timeout: 5000 }).trim()) throw new Error('probe requires committed clean source');
  await mkdir(outputPath, { recursive: false, mode: 0o700 });
  const sdkPackage = JSON.parse(await readFile(new URL('../../node_modules/@modelcontextprotocol/sdk/package.json', import.meta.url), 'utf8'));
  const instrumentedFetch = createObservedFetch({
    endpoint, timeoutMs: config.timeoutMs, currentCall: () => activeCall,
    currentLoss: () => lossCall, clearLoss: () => { lossCall = undefined; }, record,
  });
  transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: instrumentedFetch,
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  client = new Client({ name: 'ukassa-payment-probe', version: probeVersion });
  await client.connect(transport, { timeout: config.timeoutMs });
  activeCall = 'tools-list';
  let cursor;
  const cursors = new Set();
  const toolNames = new Set();
  const tools = [];
  for (let page = 0; page < 50; page++) {
    activeCall = `tools-list-${page}`;
    const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: config.timeoutMs });
    trace.push({ id: `tools-list-${page}`, time: new Date().toISOString(), layer: 'sdk', method: 'tools/list', params: cursor ? { cursor } : {}, outcome: 'result', result });
    for (const tool of result.tools) {
      if (toolNames.has(tool.name)) throw new Error('duplicate tool in discovery');
      toolNames.add(tool.name);
    }
    tools.push(...result.tools);
    if (result.nextCursor === undefined) break;
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor) || page === 49) throw new Error('incomplete tools/list pagination');
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  if (!tools.some(tool => tool.name === 'create_payment')) throw new Error('required actual create_payment tool absent');
  const bindArguments = createArgumentGuard();
  for (const step of config.steps) {
    activeCall = step.id;
    if (!tools.some(tool => tool.name === step.tool)) throw new Error('configured tool absent from observed list');
    const event = { id: step.id, time: new Date().toISOString(), layer: 'sdk', method: 'tools/call', params: { name: step.tool, arguments: step.arguments }, scenario: step.scenario };
    if (step.tool === 'create_payment') {
      const binding = bindArguments(step);
      if (!binding.allowed) {
        trace.push({ ...event, outcome: 'local_conflict', key: binding.key, correlation: binding.correlation, networkRequests: 0 });
        continue;
      }
    }
    lossCall = step.fault ? step.id : undefined;
    try {
      const result = await client.callTool(event.params, undefined, { timeout: config.timeoutMs });
      trace.push({ ...event, outcome: 'result', result });
    } catch {
      // Do not export arbitrary upstream error messages or infer no effect.
      trace.push({ ...event, outcome: 'unknown', reason: lossCall === undefined && step.fault ? 'injected_response_loss' : 'transport_or_tool_error' });
    }
    lossCall = undefined;
  }
  await client.close();
  client = undefined;
  await writeBundle(outputPath, {
    startedAt, generatedAt: new Date().toISOString(), sourceRevision: revision,
    probe: { name: 'ukassa-payment-probe', version: probeVersion },
    sdk: { name: '@modelcontextprotocol/sdk', version: sdkPackage.version },
    transport: { name: 'streamable-http', version: sdkPackage.version, retryPolicy: 'no-tool-call-replay', proxyPolicyRef: config.proxyPolicyRef },
    origin: config.origin, profile: config.profile, endpointLabel: config.endpointLabel,
    // Partial capture is intentional: observations/mapping require actual review.
  }, { 'trace.json': trace }, [token]);
  process.stdout.write('Redacted MCP capture written. Add reviewed observations/mapping and independent effect/fault evidence before ingestion; checkout remains blocked.\n');
} catch {
  process.stderr.write('Payment probe failed. Check the private operator profile, scoped mounted credential, clean revision and authorized MCP access. No guarantee or no-effect conclusion established.\n');
  process.exitCode = 2;
} finally {
  if (client) await client.close().catch(() => {});
  else if (transport) await transport.close().catch(() => {});
}
