import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { expect, it } from 'vitest';

for (const role of ['store-a', 'store-b', 'model', 'payment-mcp']) {
  it(`starts ${role} with synthetic data and resets test-owned controls`, async () => {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const child = spawn(process.execPath, ['dev/checks/fixture-runtime.mjs'], { env: { ...process.env, ROLE: role, PORT: String(port) }, stdio: 'pipe' });
    const base = `http://127.0.0.1:${port}`;
    try {
      await expect.poll(async () => {
        if (child.exitCode !== null) throw new Error('Fixture exited');
        return fetch(`${base}/health`).then(r => r.json()).catch(() => null);
      }).toEqual({ status: 'ready', role, seed: 'ukassa-synthetic-v1', implementation: 'scaffold' });
      const post = (path: string, value: unknown) => fetch(`${base}/__fixtures/${path}`, { method: 'POST', body: JSON.stringify(value) });
      expect((await post('time', { now: 'invalid' })).status).toBe(400);
      expect((await post('faults', { outage: 'yes' })).status).toBe(400);
      expect((await post('time', { now: '2026-02-01T00:00:00Z' })).status).toBe(200);
      expect((await (await post('faults', { outage: true })).json()).faults).toEqual({ outage: true });
      const reset = await (await post('reset', {})).json();
      expect(reset).toMatchObject({ role, now: '2026-01-01T12:00:00.000Z', faults: {}, effects: [] });
      expect(reset.seed.products.map((p: { id: string }) => p.id)).toEqual(['pizza-vegetable', 'kvass', 'soup-vegetable', 'mors']);
      if (role === 'store-a') expect((await (await fetch(`${base}/products`)).json()).products[0].price).toEqual({ minor: '80000', currency: 'RUB' });
      if (role === 'store-b') expect((await (await fetch(`${base}/catalog`)).json()).items[0].sku).toBe('pizza-vegetable');
      expect((await fetch(`${base}/unimplemented`)).status).toBe(501);
    } finally {
      child.kill('SIGTERM');
      if (child.exitCode === null) await once(child, 'exit');
    }
  });
}
