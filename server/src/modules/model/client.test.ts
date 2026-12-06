import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadModelConfig, decimal } from './config.js';
import { OpenAICompatibleClient } from './client.js';
import type { BudgetPort } from './budget.js';
import { ModelService, type ExecutableTool } from './service.js';
import { ModelError } from './errors.js';
import type { Identity } from '../../platform/security/primitives.js';

let server: Server;
let env: NodeJS.ProcessEnv;
let received: { path: string; headers: Record<string, unknown>; body: any }[];
let responder: (body: any) => { status?: number; type?: string; headers?: Record<string, string>; body: unknown };
const ok = (content = '{"ok":true}', usage: unknown = { prompt_tokens: 40, completion_tokens: 8 }) => ({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }], ...(usage === null ? {} : { usage }),
});
const toolReply = (args = '{"product_id":"synthetic"}', name = 'get_product') => ({
  choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: args } }] } }], usage: { prompt_tokens: 45, completion_tokens: 12 },
});
const request = () => ({ messages: [{ role: 'user' as const, content: 'Synthetic JSON request' }], structured: true, validate: (v: any) => v?.ok === true });
const signal = () => new AbortController().signal;
const identity: Identity = { kind: 'guest', storeId: 'store', principalId: 'owner', sessionId: 'session', expiresAt: new Date('2100-01-01') };
function seamBudget(): BudgetPort {
  return { start: vi.fn(async () => ({ id: 'run', deadline: new Date(Date.now() + 60000) })), checkpoint: vi.fn(async () => {}),
    reserve: vi.fn(async (_o, _r, input, output) => ({ id: 'reservation', input, output })), settle: vi.fn(async () => {}),
    stop: vi.fn(async () => {}), complete: vi.fn(async () => {}) };
}
function service(budget = seamBudget(), limit = vi.fn(async () => {})) {
  const config = loadModelConfig(env);
  return { service: new ModelService(config, new OpenAICompatibleClient(config, env), budget, { consume: limit }), budget, limit };
}
const tool = (execute: ExecutableTool['execute']): ExecutableTool => ({ name: 'get_product', description: 'Get verified synthetic product', parameters: { type: 'object', properties: { product_id: { type: 'string' } } }, validate: (v: any) => typeof v?.product_id === 'string', execute });
beforeEach(async () => {
  received = [];
  responder = () => ({ body: ok() });
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push({ path: req.url!, headers: req.headers, body });
    const response = responder(body);
    res.writeHead(response.status ?? 200, { 'content-type': response.type ?? 'application/json', ...response.headers });
    res.end(typeof response.body === 'string' ? response.body : JSON.stringify(response.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  env = { MODEL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, MODEL_API_KEY_ENV: 'SCOPED_MODEL_KEY',
    SCOPED_MODEL_KEY: randomBytes(32).toString('hex'), STORE_API_TOKEN: randomBytes(32).toString('hex'),
    TARIFF_INPUT_USD_PER_MILLION: '0.28', TARIFF_OUTPUT_USD_PER_MILLION: '0.42' };
});
afterEach(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); vi.useRealTimers(); });

describe('production HTTP transport offline', () => {
  it('sends deepseek JSON output and only a Secret-ref bearer header, sanitizing context at the boundary', async () => {
    const client = new OpenAICompatibleClient(loadModelConfig(env), env);
    const cookie = `g_${randomBytes(32).toString('base64url')}`;
    const prepared = client.prepare({ ...request(), messages: [{ role: 'user', content: `${env.SCOPED_MODEL_KEY}\n${env.STORE_API_TOKEN}\nCookie: __Host-ukassa-guest=${cookie}`, headers: { cookie } } as any] });
    const result = await client.send(prepared, signal());
    expect(result.value).toEqual({ ok: true });
    expect(result.usage).toEqual({ input: 40, output: 8 });
    expect(received[0].path).toBe('/v1/chat/completions');
    expect(received[0].headers.authorization).toBe(`Bearer ${env.SCOPED_MODEL_KEY}`);
    expect(received[0].headers.cookie).toBeUndefined();
    expect(received[0].body).toMatchObject({ model: 'deepseek-chat', max_tokens: 2048, stream: false, response_format: { type: 'json_object' } });
    const wire = JSON.stringify(received[0].body);
    for (const secret of [env.SCOPED_MODEL_KEY, env.STORE_API_TOKEN, cookie]) expect(wire).not.toContain(secret);
    expect(wire).not.toContain('headers');
  });
  it('strips unknown credential fields from JSON text and normalized nested results', async () => {
    const client = new OpenAICompatibleClient(loadModelConfig(env), env);
    const context = { products: [{ name: 'Synthetic soup', price_minor: '35000', cookie: 'unknown-cookie' }], authorization: 'unknown-auth', nested: { token: 'unknown-token', api_key: 'unknown-key', result_id: 'result' } };
    const prepared = client.prepare({ ...request(), messages: [{ role: 'user', content: JSON.stringify(context) }] });
    await client.send(prepared, signal());
    const messages = received[0].body.messages;
    expect(JSON.parse(messages.at(-1).content)).toEqual({ products: [{ name: 'Synthetic soup', price_minor: '35000' }], nested: { result_id: 'result' } });
    expect(JSON.stringify(messages)).not.toContain('unknown-');
  });
  it('supports configurable root, versioned and full completion URLs without silently changing the profile', () => {
    for (const [url, path] of [['https://example.test', '/v1/chat/completions'], ['https://example.test/v1/', '/v1/chat/completions'], ['https://example.test/chat/completions', '/chat/completions']]) {
      expect(loadModelConfig({ ...env, MODEL_URL: url, MODEL_NAME: 'custom-profile' })).toMatchObject({ endpoint: `https://example.test${path}`, model: 'custom-profile' });
    }
    for (const url of ['file:///tmp/model', 'https://user:password@example.test', 'https://example.test?q=1']) expect(() => loadModelConfig({ ...env, MODEL_URL: url })).toThrow();
  });
  it.each([
    ['HTTP error', () => ({ status: 429, body: { error: env.SCOPED_MODEL_KEY } }), 'model_http_error'],
    ['wrong content type', () => ({ type: 'text/html', body: 'provider error' }), 'model_protocol_error'],
    ['invalid JSON', () => ({ body: '{invalid' }), 'model_protocol_error'],
    ['invalid schema', () => ({ body: ok('{"ok":false}') }), 'model_protocol_error'],
    ['truncated output', () => ({ body: { choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '{}' } }] } }), 'model_output_limit'],
    ['provider refusal', () => ({ body: { choices: [{ finish_reason: 'content_filter', message: { role: 'assistant', content: 'refused' } }] } }), 'model_protocol_error'],
    ['malformed usage', () => ({ body: ok('{"ok":true}', { prompt_tokens: -1, completion_tokens: 0 }) }), 'model_protocol_error'],
    ['oversized body', () => ({ body: 'x'.repeat(1048577) }), 'model_output_limit'],
  ] as const)('rejects %s with a stable sanitized reason', async (_label, respond, code) => {
    responder = respond;
    const client = new OpenAICompatibleClient(loadModelConfig(env), env);
    await expect(client.send(client.prepare(request()), signal())).rejects.toMatchObject({ code, message: code });
    expect(received).toHaveLength(1); // No hidden retries, including HTTP 429.
  });
  it.each([['{}', 'unknown_tool'], ['{invalid', 'get_product'], ['{"product_id":2}', 'get_product']])('rejects unrecognized or invalid tool args before dispatch', async (args, name) => {
    responder = () => ({ body: toolReply(args, name) });
    const execute = vi.fn(async () => ({ ok: true as const, value: {} }));
    const { service: client } = service();
    expect(await client.execute(identity, 'synthetic', { ...request(), tools: [tool(execute)] })).toMatchObject({ status: 'stopped', reason: 'model_protocol_error' });
    expect(execute).not.toHaveBeenCalled();
    expect(received[0].body.tools[0].function).toMatchObject({ name: 'get_product' });
  });
  it('rejects a real HTTP redirect without sending another request or bearer', async () => {
    responder = () => ({ status: 307, headers: { location: `${env.MODEL_URL}/forbidden` }, body: {} });
    const client = new OpenAICompatibleClient(loadModelConfig(env), env);
    await expect(client.send(client.prepare(request()), signal())).rejects.toMatchObject({ code: 'model_protocol_error' });
    expect(received).toHaveLength(1);
    expect(received[0].path).toBe('/v1/chat/completions');
  });
  it('validates the sanitized structured value that consumers actually receive', async () => {
    responder = () => ({ body: ok(JSON.stringify({ ok: true, token: 'provider-credential' })) });
    const { service: model } = service();
    const result = await model.execute(identity, 'synthetic', { ...request(), validate: (v: any) => v?.ok === true && typeof v?.token === 'string' });
    expect(result).toMatchObject({ status: 'stopped', reason: 'model_protocol_error' });
    expect(result).not.toHaveProperty('message');
  });
  it('does not follow a credential-bearing redirect', async () => {
    const http = vi.fn<typeof fetch>(async (_url, init) => { expect(init?.redirect).toBe('error'); throw new Error(env.SCOPED_MODEL_KEY); });
    const client = new OpenAICompatibleClient(loadModelConfig(env), env, http);
    await expect(client.send(client.prepare(request()), signal())).rejects.toMatchObject({ code: 'model_protocol_error' });
    expect(http).toHaveBeenCalledTimes(1);
  });
});

describe('execution policy boundaries', () => {
  it('loads contract defaults and computes tariff precisely', () => {
    const config = loadModelConfig(env);
    expect(config.limits).toMatchObject({ inputCharacters: 8000, contextTokens: 32000, steps: 12, seconds: 60, sessionTokens: 100000, sessionPicoUsd: 1000000000000n, requestsPerMinute: 30, burst: 10 });
    expect(config.inputPicoUsdPerToken).toBe(280000n);
    expect(decimal('1.000000000001', 12)).toBe(1000000000001n);
    for (const value of ['-1', 'NaN', '1e9', '0.0000001']) expect(() => decimal(value, 6)).toThrow();
  });
  it.each(['input', 'context', 'tariff', 'secret'] as const)('rejects %s violations before rate limit, PG or HTTP', async kind => {
    if (kind === 'context') env.CONTEXT_MAX_TOKENS = '100';
    if (kind === 'tariff') { env.TARIFF_INPUT_USD_PER_MILLION = '0'; env.TARIFF_OUTPUT_USD_PER_MILLION = '0'; }
    if (kind === 'secret') delete env.SCOPED_MODEL_KEY;
    const { service: model, budget, limit } = service();
    const result = await model.execute(identity, kind === 'input' ? 'a'.repeat(8001) : 'synthetic', request());
    expect(result).toMatchObject({ status: 'stopped', reason: kind === 'input' ? 'input_limit' : kind === 'context' ? 'context_limit' : 'model_unconfigured' });
    expect(budget.start).not.toHaveBeenCalled(); expect(limit).not.toHaveBeenCalled(); expect(received).toEqual([]);
  });
  it('fails closed on Redis outage and denial before reserving any budget', async () => {
    for (const [error, expected] of [[new Error('Redis offline'), 'dependency_unavailable'], [{ code: 'limit_exceeded' }, 'rate_limit']] as const) {
      const limit = vi.fn(async () => { throw error; });
      const { service: model, budget } = service(seamBudget(), limit);
      expect(await model.execute(identity, 'synthetic', request())).toEqual({ status: 'stopped', reason: expected });
      expect(budget.start).not.toHaveBeenCalled();
    }
    expect(received).toEqual([]);
  });
  it('uses a bounded tool loop, feeds only sanitized normalized results, and settles reported usage', async () => {
    responder = () => ({ body: received.length === 1 ? toolReply() : ok() });
    const execute = vi.fn(async (_args, context) => { await context.beforeEffect(); return { ok: true as const, value: { product_id: 'synthetic', name: 'Vegetable soup', authorization: env.STORE_API_TOKEN, headers: { cookie: 'private' } } }; });
    const { service: model, budget } = service();
    expect(await model.execute(identity, 'synthetic', { ...request(), tools: [tool(execute)] })).toMatchObject({ status: 'completed', value: { ok: true } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(budget.reserve).toHaveBeenCalledTimes(2);
    expect(budget.settle).toHaveBeenNthCalledWith(1, identity, expect.anything(), expect.anything(), { input: 45, output: 12 });
    const history = received[1].body.messages;
    expect(history.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(JSON.parse(history.at(-1).content)).toEqual({ ok: true, value: { product_id: 'synthetic', name: 'Vegetable soup' } });
    expect(JSON.stringify(history)).not.toContain(env.STORE_API_TOKEN);
  });
  it.each(['returned', 'thrown'] as const)('a %s tool failure cannot become a claimed success or another model call', async kind => {
    responder = () => ({ body: toolReply() });
    const execute = vi.fn(async () => { if (kind === 'thrown') throw new Error(env.SCOPED_MODEL_KEY); return { ok: false as const, reason: 'synthetic failure' }; });
    const { service: model, budget } = service();
    expect(await model.execute(identity, 'synthetic', { ...request(), tools: [tool(execute)] })).toEqual({ status: 'stopped', runId: 'run', reason: 'tool_failed' });
    expect(received).toHaveLength(1); expect(budget.complete).not.toHaveBeenCalled();
    expect(budget.stop).toHaveBeenCalledWith(identity, expect.anything(), 'tool_failed');
  });
  it('retains the conservative reservation on transport failure or missing usage', async () => {
    const { service: model, budget } = service();
    responder = () => ({ body: ok('{"ok":true}', null) });
    expect(await model.execute(identity, 'synthetic', request())).toMatchObject({ status: 'completed' });
    expect(budget.settle).toHaveBeenCalledWith(identity, expect.anything(), expect.anything(), null);
    responder = () => ({ status: 503, body: 'no' });
    expect(await model.execute(identity, 'synthetic', request())).toMatchObject({ status: 'stopped', reason: 'model_http_error' });
    expect(budget.reserve).toHaveBeenCalledTimes(2); expect(budget.settle).toHaveBeenCalledTimes(1);
  });
  it('stops new tools at a step limit even after a valid model result', async () => {
    responder = () => ({ body: toolReply() });
    const budget = seamBudget();
    let steps = 0;
    budget.checkpoint = vi.fn(async (_owner, _run, step) => { if (step && ++steps > 1) throw new ModelError('step_limit'); });
    const execute = vi.fn(async () => ({ ok: true as const, value: {} }));
    expect(await service(budget).service.execute(identity, 'synthetic', { ...request(), tools: [tool(execute)] })).toMatchObject({ status: 'stopped', reason: 'step_limit' });
    expect(execute).not.toHaveBeenCalled();
  });
  it('cancels during an outstanding tool without discarding its already-started recovery obligation', async () => {
    responder = () => ({ body: toolReply() });
    const controller = new AbortController();
    let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    let newEffects = 0;
    let recoveryIntent = false;
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const execute = vi.fn(async (_args, context) => {
      await context.beforeEffect(); recoveryIntent = true; started(); await held;
      await context.beforeEffect(); newEffects++; return { ok: true as const, value: {} };
    });
    const { service: model } = service();
    const result = model.execute(identity, 'synthetic', { ...request(), tools: [tool(execute)] }, controller.signal);
    await begun; controller.abort();
    expect(await result).toMatchObject({ status: 'stopped', reason: 'canceled' });
    finish();
    await Promise.resolve();
    expect(recoveryIntent).toBe(true); expect(newEffects).toBe(0); expect(received).toHaveLength(1);
  });
  it('times out a non-cooperative model without dispatching tools', async () => {
    vi.useFakeTimers();
    const config = loadModelConfig(env);
    const http = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const budget = seamBudget();
    const model = new ModelService(config, new OpenAICompatibleClient(config, env, http), budget, { consume: vi.fn(async () => {}) });
    const result = model.execute(identity, 'synthetic', request());
    await vi.advanceTimersByTimeAsync(60001);
    expect(await result).toMatchObject({ status: 'stopped', reason: 'time_limit' });
    expect(budget.stop).toHaveBeenCalledWith(identity, expect.anything(), 'time_limit');
  });
});
