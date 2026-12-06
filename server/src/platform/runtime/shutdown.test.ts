import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { testDatabase } from '../../modules/executor/postgres-fixture.js';
import { OutboxRepository } from '../../modules/outbox/repository.js';
import { OutboxWorker } from '../../modules/outbox/worker.js';
import type { Lease, ServiceContext } from '../persistence/ports.js';
import { PostgresPersistence } from '../persistence/repository.js';
import { runMigrations } from '../persistence/migrations.js';
import { installLifecycle } from './index.js';

it('stops new work during a committed claim and recovers its persisted event with a new fence', async () => {
  const db = await testDatabase();
  const admin = new pg.Pool({ connectionString: db.url });
  const schema = `shutdown_${randomUUID().replaceAll('-', '')}`;
  const pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
  const app = Fastify();
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let claimed!: () => void;
  const committed = new Promise<void>(resolve => { claimed = resolve; });
  const workers: OutboxWorker[] = [];
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await runMigrations({ connectionString: db.url, schema });
    await pool.query(`INSERT INTO principals(id,store_id,kind) VALUES ('guest','store','guest');
      INSERT INTO conversations(id,store_id,principal_id,expires_at) VALUES ('conversation','store','guest','2100-01-01');
      INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status)
      VALUES ('integration','store','https://synthetic.invalid','synthetic','1','{}','synthetic','active')`);
    const persistence = new PostgresPersistence(pool);
    const owner = { kind: 'owner' as const, storeId: 'store', principalId: 'guest' };
    const service: ServiceContext = { kind: 'financial-worker', storeId: 'store' };
    const money = { minor: '1000', currency: 'RUB' };
    await persistence.createOrder(owner, 'order', 'conversation');
    await persistence.saveVersion(owner, 'order', '0', {
      id: 'version-A', externalOrderId: 'external-A', integrationVersionId: 'integration',
      lines: [{ product_id: 'p', name: 'Synthetic', quantity: 1, unit_price: money, line_total: money }],
      total: money, charges: [], fulfillment: { method: 'pickup' }, reservationId: 'reserve-A',
      reservationExpiresAt: new Date('2100-01-01'), fingerprint: 'fingerprint-A',
    });
    await persistence.confirmVersion(owner, 'order', '1', 'version-A', 'fingerprint-A');
    await persistence.beginAttempt(owner, 'order', { id: 'attempt-A', versionId: 'version-A', revision: '1', fingerprint: 'fingerprint-A',
      provider: 'synthetic', operationKey: 'key-A', correlation: 'correlation-A', argsFingerprint: 'args-A', total: money, minimumReserveMs: 0 });
    await persistence.applyVerifiedSuccess(service, 'order', { attemptId: 'attempt-A', providerPaymentId: 'payment-A', correlation: 'correlation-A', amount: money, evidenceRef: 'synthetic/read' });
    const original = (await pool.query('SELECT event_id,payload,payload_hash FROM outbox')).rows[0];
    const repository = new OutboxRepository(pool);
    const claim = repository.claim.bind(repository);
    let old!: Lease;
    vi.spyOn(repository, 'claim').mockImplementation(async (...args) => {
      const leases = await claim(...args);
      old = leases[0];
      claimed(); // The real PostgreSQL claim is committed; its return is paused.
      await released;
      return leases;
    });
    // Simulate dependency loss before retry can be persisted. Lease expiry must
    // recover this case rather than relying on a successful graceful release.
    vi.spyOn(repository, 'retry').mockRejectedValue(new Error('Synthetic database outage'));
    const deliver = vi.fn(async () => { throw new Error('Stopped worker must not reach network'); });
    const worker = new OutboxWorker(repository, service, deliver);
    workers.push(worker);
    app.decorate('outbox', worker);
    installLifecycle(app);
    const work = vi.fn(async () => ({ ok: true }));
    app.post('/work', work);
    await app.ready();
    const active = worker.runOnce();
    const failed = expect(active).rejects.toThrow('Synthetic database outage');
    await committed;
    process.emit('SIGTERM');
    const response = await app.inject({ method: 'POST', url: '/work' });
    expect(response.statusCode).toBe(503);
    expect(work).not.toHaveBeenCalled();
    release();
    await failed;
    await app.close();
    expect(deliver).not.toHaveBeenCalled();
    expect(await worker.runOnce()).toEqual([]);
    expect(repository.claim).toHaveBeenCalledOnce();
    expect((await pool.query('SELECT event_id,status,payload,payload_hash FROM outbox')).rows).toEqual([{ ...original, status: 'processing' }]);

    await pool.query("UPDATE outbox SET lease_until='2000-01-01'");
    const recovered = new OutboxRepository(pool);
    const [fresh] = await recovered.claim(service, 1, 60000);
    expect(fresh.id).toBe(original.event_id);
    expect(BigInt(fresh.leaseToken)).toBe(BigInt(old.leaseToken) + 1n);
    const ack = { event_id: fresh.id, result: 'already_processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' };
    await expect(recovered.acknowledge(service, old, ack)).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(recovered.retry(service, old, 100, 'timeout')).rejects.toMatchObject({ code: 'state_conflict' });
    await recovered.acknowledge(service, fresh, ack);
    expect((await pool.query('SELECT event_id,status,payload,payload_hash FROM outbox')).rows).toEqual([{ ...original, status: 'delivered' }]);
    expect((await pool.query('SELECT status,operation_key FROM payment_attempts')).rows).toEqual([{ status: 'succeeded', operation_key: 'key-A' }]);
    expect((await pool.query('SELECT paid_version_id,status FROM logical_orders')).rows).toEqual([{ paid_version_id: 'version-A', status: 'paid_confirmed' }]);
  } finally {
    release();
    await Promise.all(workers.map(worker => worker.stop()));
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    await db.stop();
  }
}, 120000);
