/** Disposable INTERNAL synthetic profiles; never Live provider evidence. */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { clearBarriers, execute, releaseBarrier, stopBarriers } from './engine.js';
import { extra, Failure, journal, requireValue, reset, role, save, seed, state, textId, type Data } from './state.js';
import { expire, getOrder, products } from './store.js';
import { visiblePayments } from './payment.js';
import { handleMcp } from './mcp.js';

const faultNames = ['outage', 'lost_reply', 'lost_ack', 'reserve_expired', 'cannot_fulfill', 'price_before_consent', 'price_after_consent', 'missed_callback', 'forged_callback', 'full_refund', 'partial_refund', 'contradictory_ack', 'payment_pending'];
const server = createServer(async (req, res) => {
  const send = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  try {
    const url = new URL(req.url ?? '/', 'http://fixture'), path = url.pathname;
    if (req.method === 'GET' && path === '/health') return send(200, { status: 'ready', role, seed: seed.id, implementation: 'synthetic-internal', state_format: 2 });
    if (req.method === 'GET' && path === '/__fixtures/state') { expire(); save(); return send(200, { ...state }); }
    if (req.method === 'GET' && path === '/__fixtures/seed') return send(200, { ...state.seed, ...extra });
    if (req.method === 'GET' && path === '/openapi.json' && role.startsWith('store-')) return send(200, JSON.parse(readFileSync(`dev/fixtures/openapi/${role}.json`, 'utf8')));
    if (req.method === 'GET' && path === '/docs') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(readFileSync('dev/fixtures/openapi/README.md', 'utf8')); }
    let body: Data = {};
    if (req.method === 'POST') {
      let input = '';
      for await (const chunk of req) { input += chunk; if (Buffer.byteLength(input) > 65536) return send(413, { error: 'body_too_large' }); }
      body = input ? JSON.parse(input) : {};
      requireValue(body && typeof body === 'object' && !Array.isArray(body), 'invalid_body');
    }
    if (req.method === 'POST' && ['/__fixtures/reset', '/__fixtures/seed'].includes(path)) {
      const scenario = body.scenario_id ? extra.scenarios.find((s: Data) => s.id === body.scenario_id) : null;
      requireValue(!body.scenario_id || scenario, 'unknown_scenario');
      clearBarriers(); reset();
      if (scenario) { state.scenario_id = scenario.id; state.features = structuredClone(scenario.features); save(); }
      return send(200, state);
    }
    if (req.method === 'POST' && path === '/__fixtures/time') {
      requireValue(typeof body.now === 'string' && Number.isFinite(Date.parse(body.now)), 'invalid_time');
      state.now = new Date(body.now).toISOString(); expire(); save(); return send(200, state);
    }
    if (req.method === 'POST' && path === '/__fixtures/faults') {
      requireValue(Object.entries(body).every(([name, value]) => faultNames.includes(name) && typeof value === 'boolean') && !(body.full_refund && body.partial_refund), 'invalid_faults');
      state.faults = body; expire(); journal('faults', path, '', body); save(); return send(200, state);
    }
    if (req.method === 'POST' && path === '/__fixtures/features') {
      requireValue(typeof body.priceHistory?.enabled === 'boolean' && Object.keys(body).length === 1, 'invalid_features');
      state.features = body; save(); return send(200, state.features);
    }
    if (req.method === 'POST' && path === '/__fixtures/barriers') {
      requireValue(textId(body.id) && typeof body.path === 'string' && body.path.startsWith('/') && ['before_effect', 'after_effect'].includes(body.phase), 'invalid_barrier');
      requireValue(!state.barriers[body.id], 'barrier_exists', 409);
      requireValue(body.key === undefined || textId(body.key), 'invalid_barrier_key');
      state.barriers[body.id] = { ...body, status: 'armed', arrivals: 0 }; save(); return send(200, state.barriers[body.id]);
    }
    if (req.method === 'POST' && path.startsWith('/__fixtures/barriers/') && path.endsWith('/release')) return send(200, releaseBarrier(decodeURIComponent(path.split('/')[3])));
    if (req.method === 'POST' && path === '/__fixtures/model' && role === 'model') {
      requireValue(Array.isArray(body.messages) && body.messages.length <= 100 && body.messages.every((message: Data) => message && message.role === 'assistant'), 'invalid_model_script');
      state.model_script = body.messages; state.model_cursor = 0; save(); return send(200, { configured: body.messages.length });
    }
    if (path === '/mcp' && role === 'payment-mcp') {
      if (req.method !== 'POST') return send(405, { error: 'stateless_synthetic_profile_post_only' });
      return await handleMcp(req, res, body);
    }
    if (state.faults.outage && (req.method !== 'POST' || role === 'model')) return send(503, { error: 'synthetic_outage' });
    if (req.method === 'GET' && role.startsWith('store-')) {
      if (role === 'store-a' && path === '/products') return send(200, { products: products() });
      if (role === 'store-b' && path === '/catalog') return send(200, { items: products().map((p: Data) => {
        const { product_id, name, ingredients, price, ...detail } = p;
        return { sku: product_id, title: name, composition: ingredients, amount: price, ...detail };
      }) });
      if (path.startsWith('/orders/')) { const result = getOrder(decodeURIComponent(path.slice(8))); save(); return send(200, result); }
      const match = path.match(/^\/(products|catalog)\/([^/]+)(\/history)?$/);
      if (match && match[1] === (role === 'store-a' ? 'products' : 'catalog')) {
        const p = state.seed.products.find((p: Data) => p.id === decodeURIComponent(match[2]));
        requireValue(p, 'not_found', 404);
        if (match[3]) {
          requireValue(state.features.priceHistory.enabled && p.history, 'history_unavailable', 404);
          return send(200, { product_id: p.id, points: p.history });
        }
        const product = products().find(p => p.product_id === decodeURIComponent(match[2]));
        return send(200, { product, checked_at: state.now });
      }
    }
    if (req.method === 'POST' && role === 'model' && ['/v1/chat/completions', '/chat/completions'].includes(path)) {
      requireValue(Array.isArray(body.messages) && body.messages.length > 0 && !body.stream, 'nonstream_messages_required');
      const last = [...body.messages].reverse().find((message: Data) => message.role === 'user');
      const scenario = extra.scenarios.find((s: Data) => s.request === last?.content);
      let message: Data;
      if (state.model_script?.[state.model_cursor ?? 0]) message = state.model_script[state.model_cursor++];
      else {
        requireValue(scenario, 'script_or_known_synthetic_request_required');
        const detail = { items: scenario.items, budget_minor: scenario.budget_minor, currency: 'RUB', fulfillment: { method: scenario.fulfillment }, excluded_ingredients: scenario.excluded_ingredients };
        const tool = body.tools?.find((tool: Data) => tool.function?.name === 'get_product');
        message = tool && body.messages.at(-1)?.role !== 'tool' && !body.response_format
          ? { role: 'assistant', content: null, tool_calls: [{ id: `synthetic-call-${state.counters.model + 1}`, type: 'function', function: { name: 'get_product', arguments: JSON.stringify({ product_id: scenario.items[0].product_id }) } }] }
          : { role: 'assistant', content: JSON.stringify(detail) };
      }
      state.counters.model++; journal('model_response', path, '', {}, { scenario_id: scenario?.id ?? 'scripted', message }); save();
      return send(200, { id: `synthetic-completion-${state.counters.model}`, object: 'chat.completion', created: Math.floor(Date.parse(state.now) / 1000), model: 'synthetic-internal-only', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
    }
    if (req.method === 'GET' && role === 'payment-mcp') {
      if (path === '/payments') return send(200, { payments: visiblePayments().filter(p => !url.searchParams.has('correlation') || p.correlation === url.searchParams.get('correlation')), complete: visiblePayments().length === Object.keys(state.payments).length, profile: 'synthetic-internal-only' });
      if (path.startsWith('/payments/')) { const payment = visiblePayments().find(p => p.id === decodeURIComponent(path.slice(10))); return payment ? send(200, payment) : send(404, { error: 'unresolved', complete: false }); }
      if (path === '/refunds') return send(200, { refunds: Object.values(state.refunds).filter((r: any) => r.payment_id === url.searchParams.get('payment_id')), complete: true });
      if (path === '/callbacks') return send(200, { notifications: state.callbacks.filter((c: Data) => visiblePayments().some(p => p.id === c.id || p.id === state.refunds[c.id]?.payment_id)) });
    }
    const paths = role === 'store-a' ? ['/prepare', '/cancel', '/events'] : role === 'store-b' ? ['/calculate', '/allocate', '/cancel', '/events'] : role === 'payment-mcp' ? ['/payments', '/payments/settle', '/refunds', '/callbacks/verify'] : [];
    requireValue(req.method === 'POST' && paths.includes(path), 'not_found', 404);
    const key = req.headers['idempotency-key'];
    requireValue(typeof key === 'string', 'idempotency_key_required');
    const result = await execute(path, body, key);
    return send(200, result);
  } catch (error) {
    if (error instanceof Failure && error.status === 599) return res.destroy();
    if (!res.headersSent) send(error instanceof Failure ? error.status : 400, { error: error instanceof Failure ? error.code : 'invalid_fixture_request' }); else res.destroy();
  }
});
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stopBarriers(); server.close(); server.closeAllConnections(); });
