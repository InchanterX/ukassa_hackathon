// S4 test-only fallback. Feature-owned dev/fixtures/dist/index.js takes precedence.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const role = process.env.ROLE;
if (!['store-a', 'store-b', 'model', 'payment-mcp'].includes(role)) throw new Error('Unsupported fixture ROLE');
const seed = JSON.parse(await readFile(process.env.FIXTURE_SEED_PATH ?? new URL('./fixtures-seed.json', import.meta.url), 'utf8'));
if (!seed.id || !Array.isArray(seed.products) || !Number.isFinite(Date.parse(seed.now))) throw new Error('Invalid synthetic seed');
let state;
function reset() { state = { seed: structuredClone(seed), now: seed.now, faults: {}, effects: [] }; }
reset();
const server = createServer(async (req, res) => {
  const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  try {
    const path = new URL(req.url, 'http://fixture').pathname;
    if (req.method === 'GET' && path === '/health') return send(200, { status: 'ready', role, seed: seed.id, implementation: 'scaffold' });
    if (req.method === 'GET' && path === '/__fixtures/state') return send(200, { role, ...state });
    if (req.method === 'POST' && path === '/__fixtures/reset') { reset(); return send(200, { role, ...state }); }
    if (req.method === 'POST' && ['/__fixtures/time', '/__fixtures/faults'].includes(path)) {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 8192) return send(413, { error: 'body_too_large' }); }
      const input = JSON.parse(body);
      if (path.endsWith('/time')) {
        if (typeof input.now !== 'string' || !Number.isFinite(Date.parse(input.now))) return send(400, { error: 'invalid_time' });
        state.now = new Date(input.now).toISOString();
      } else {
        if (!input || Array.isArray(input) || typeof input !== 'object' || Object.values(input).some(v => typeof v !== 'boolean')) return send(400, { error: 'invalid_faults' });
        state.faults = input;
      }
      return send(200, { role, ...state });
    }
    if (req.method === 'GET' && role === 'store-a' && path === '/products') return send(200, { products: state.seed.products });
    if (req.method === 'GET' && role === 'store-b' && path === '/catalog') return send(200, { items: state.seed.products.map(p => ({ sku: p.id, title: p.name, composition: p.ingredients, amount: p.price, available: p.stock })) });
    // Never invent model completions, payment effects or feature-contract success.
    return send(501, { error: 'fixture_feature_not_implemented', role });
  } catch { send(400, { error: 'invalid_fixture_request' }); }
});
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
