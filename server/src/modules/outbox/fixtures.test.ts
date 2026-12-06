import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fingerprint } from '../../domain/fingerprint.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import type { OwnerContext, ServiceContext } from '../../platform/persistence/ports.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { OutboxRepository, OutboxWorker } from './index.js';

const execute = promisify(execFile);
const owner: OwnerContext = { kind: 'owner', storeId: 'store', principalId: 'guest' };
const service: ServiceContext = { kind: 'financial-worker', storeId: 'store' };
let buildDirectory: string, db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool;

// Compile to a private temporary directory: the existing fixture suite can build
// its normal dist concurrently, without either suite deleting the other's files.
beforeAll(async () => {
  buildDirectory = await mkdtemp(join(tmpdir(), 'outbox-fixture-build-'));
  await writeFile(join(buildDirectory, 'package.json'), '{"type":"module"}');
  await symlink(resolve('node_modules'), join(buildDirectory, 'node_modules'), 'dir');
  await execute(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'dev/fixtures/tsconfig.json', '--outDir', join(buildDirectory, 'dist')], { timeout: 60000 });
  db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url });
}, 120000);
afterAll(async () => {
  try { await admin?.end(); await db?.stop(); }
  finally { if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true }); }
});

describe.each(['store-a', 'store-b'])('worker with repository fixture %s inventory', role => {
  let directory: string, child: ChildProcess, pool: pg.Pool, schema: string, origin: string;
  let persistence: PostgresPersistence, worker: OutboxWorker, snapshot: any;
  const post = (path: string, body: unknown, key = 'fixture-control') => fetch(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const control = async (path: string, body: unknown) => { expect((await post('/__fixtures/' + path, body)).status).toBe(200); };
  const state = async () => (await fetch(origin + '/__fixtures/state', { signal: AbortSignal.timeout(5000) })).json();
  const eventRow = async () => (await pool.query("SELECT * FROM outbox WHERE type='payment.succeeded'")).rows[0];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'outbox-store-'));
    const socket = createServer().listen(0, '127.0.0.1'); await once(socket, 'listening');
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    origin = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [join(buildDirectory, 'dist/index.js')], {
      env: { ...process.env, ROLE: role, PORT: String(port), FIXTURE_STATE_PATH: join(directory, 'state.json') }, stdio: 'ignore',
    });
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error('Synthetic store exited before readiness');
      return fetch(origin + '/health').then(response => response.status).catch(() => 0);
    }, { timeout: 10000, interval: 20 }).toBe(200);
    await control('time', { now: '2100-01-01T12:00:00Z' });
    const args = { logical_order_id: 'order', version_id: 'A', operation_key: 'reserve-key', requested_ttl_seconds: 7200,
      items: [{ product_id: 'pizza-vegetable', quantity: 1 }, { product_id: 'kvass', quantity: 2 }], fulfillment: { method: 'pickup' } };
    if (role === 'store-a') {
      const response = await post('/prepare', args, 'reserve-key'); expect(response.status).toBe(200); snapshot = await response.json();
    } else {
      const response = await post('/calculate', args, 'reserve-key'); expect(response.status).toBe(200);
      const estimate = await response.json();
      const allocation = await post('/allocate', { estimate_key: estimate.estimate_key, operation_key: 'reserve-key', logical_order_id: 'order', version_id: 'A' }, 'reserve-key');
      expect(allocation.status).toBe(200); snapshot = await allocation.json();
    }
    schema = `stock_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` }); persistence = new PostgresPersistence(pool);
    await pool.query("INSERT INTO principals(id,store_id,kind) VALUES ('guest','store','guest'); INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid','synthetic','1','{}','synthetic','active')");
    await persistence.createOrder(owner, 'order');
    await persistence.saveVersion(owner, 'order', '0', { id: 'A', externalOrderId: snapshot.external_order_id, integrationVersionId: 'integration',
      lines: snapshot.lines, fulfillment: snapshot.fulfillment, total: snapshot.total, charges: [snapshot.delivery_fee],
      reservationId: snapshot.reservation_id, reservationExpiresAt: new Date(snapshot.expires_at), fingerprint: fingerprint(snapshot) });
    await persistence.confirmVersion(owner, 'order', '1', 'A', fingerprint(snapshot));
    await persistence.beginAttempt(owner, 'order', { id: 'attempt', versionId: 'A', revision: '1', fingerprint: fingerprint(snapshot), provider: 'synthetic',
      operationKey: 'pay-key', correlation: 'correlation', argsFingerprint: 'pay-args', total: snapshot.total, minimumReserveMs: 0 });
    await persistence.applyVerifiedSuccess(service, 'order', { attemptId: 'attempt', providerPaymentId: 'payment-A', correlation: 'correlation', amount: snapshot.total, evidenceRef: 'synthetic/read' });
    worker = new OutboxWorker(new OutboxRepository(pool), service, async (delivery, _ctx, signal) => {
      const response = await fetch(origin + '/events', { method: 'POST', signal, headers: { 'content-type': 'application/json', 'idempotency-key': delivery.event.event_id }, body: JSON.stringify(delivery.event) });
      if (!response.ok) throw new Error('Synthetic store unavailable');
      return response.json();
    }, { baseDelayMs: 10000, capDelayMs: 100000, random: () => 0 });
  }, 20000);
  afterEach(async () => {
    await worker?.stop();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    }
    await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it.each(['fulfilled', 'released', 'expired', 'already_processed', 'outage', 'lost_ack', 'contradictory_ack'])('agrees with persisted reserve/event/stock counters for %s', async outcome => {
    const original = await eventRow();
    const reserved = await state();
    expect(reserved.counters).toMatchObject({ reserve: 1, stock: 0, stock_units: 0, delivery: 0 });
    expect(reserved.inventory['pizza-vegetable']).toEqual({ available: 9, reserved: 1, committed: 0 });
    expect(reserved.inventory.kvass).toEqual({ available: 18, reserved: 2, committed: 0 });
    if (outcome === 'released') await control('faults', { cannot_fulfill: true });
    if (outcome === 'expired') await control('faults', { reserve_expired: true });
    if (['outage', 'lost_ack', 'contradictory_ack'].includes(outcome)) await control('faults', { [outcome]: true });
    if (outcome === 'already_processed') {
      // The store saw this immutable event before the local worker got a reply.
      expect((await post('/events', original.payload, 'earlier-delivery')).status).toBe(200);
    }
    const retryable = ['outage', 'lost_ack', 'contradictory_ack'].includes(outcome);
    expect(await worker.runOnce()).toEqual([retryable ? 'needs_retry' : 'delivered']);
    if (retryable) {
      expect(await persistence.readOrder(owner, 'order')).toMatchObject({ status: 'paid_pending_business', paid_version_id: 'A' });
      expect((await pool.query('SELECT status FROM reservations')).rows).toEqual([{ status: 'active' }]);
      expect((await eventRow()).ack).toBeNull();
      await control('faults', {});
      await pool.query("UPDATE outbox SET next_at='2000-01-01' WHERE status='needs_retry'");
      expect(await worker.runOnce()).toEqual(['delivered']);
    }
    const refused = ['released', 'expired'].includes(outcome);
    const persisted = await eventRow(), observed = await state();
    expect(persisted).toMatchObject({ event_id: original.event_id, payload: original.payload, payload_hash: original.payload_hash, status: 'delivered' });
    expect(await persistence.readOrder(owner, 'order')).toMatchObject({ current_version_id: 'A', paid_version_id: 'A', status: refused ? 'requires_review' : 'paid_confirmed' });
    expect((await pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'succeeded' }]);
    expect((await pool.query('SELECT reservation_id,status FROM reservations')).rows).toEqual([{ reservation_id: snapshot.reservation_id, status: refused ? outcome : 'committed' }]);
    expect(observed.counters).toMatchObject({ reserve: 1, delivery: 1, stock: refused ? 0 : 1, stock_units: refused ? 0 : 3, fulfillment: refused ? 0 : 1, release: refused ? 1 : 0 });
    expect(observed.inventory['pizza-vegetable']).toEqual({ available: refused ? 10 : 9, reserved: 0, committed: refused ? 0 : 1 });
    expect(observed.inventory.kvass).toEqual({ available: refused ? 20 : 18, reserved: 0, committed: refused ? 0 : 2 });
    expect(Object.keys(observed.events)).toEqual([original.event_id]);
    expect(observed.events[original.event_id]).toMatchObject({ input: original.payload, reservation_id: snapshot.reservation_id });
    const deliveries = observed.journal.filter((entry: any) => entry.action === 'received' && entry.path === '/events');
    expect(deliveries.length).toBe(retryable || outcome === 'already_processed' ? 2 : 1);
    for (const delivery of deliveries) expect(delivery.input).toEqual(original.payload);
    expect(await worker.runOnce()).toEqual([]);
  });
});
