import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
// JS helper is used by the runner directly; these component tests never run e2e.
// @ts-expect-error JS helper has no declaration file
import { waitForCA, waitForHTTPS } from './wait-https.mjs';

it('waits through startup failures and rejects a service that stays unhealthy', async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    const ready = ++requests >= 3;
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: ready ? 'ready' : 'unavailable' }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await waitForHTTPS(url, 3000);
    expect(requests).toBeGreaterThanOrEqual(3);
    await expect(waitForHTTPS('http://127.0.0.1:1', 10)).rejects.toThrow('readiness timed out');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('requires a published CA and rejects a missing certificate', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-ca-'));
  try {
    const path = join(directory, 'ca.crt');
    await expect(waitForCA(path, 10)).rejects.toThrow('publication timed out');
    await writeFile(path, '-----BEGIN CERTIFICATE-----\ntest-public-certificate\n');
    await waitForCA(path, 100);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
