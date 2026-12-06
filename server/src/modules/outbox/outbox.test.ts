import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { BusinessEvent } from '../../generated/store-tools.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { transaction, withLogicalOrder } from '../../platform/persistence/transaction.js';
import { retryDelayMs } from '../../platform/persistence/jobs.js';
import type { OwnerContext, ServiceContext, VersionInput } from '../../platform/persistence/ports.js';
import { createPostgresExecutor, type ExecutorConfig } from '../executor/index.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { fixture } from '../plan/test-fixtures.js';
import { createOutboxModule, enqueueEvent, OutboxRepository, OutboxWorker } from './index.js';

const owner: OwnerContext = { kind: 'owner', storeId: 'store', principalId: 'guest' };
const context: ServiceContext = { kind: 'financial-worker', storeId: 'store' };
const money = { minor: '1000', currency: 'RUB' };
const good = (eventId: string, result = 'processed') => ({ event_id: eventId, result, fulfillment_outcome: 'fulfilled', reservation_status: 'committed' });
const version = (id: string): VersionInput => ({ id, externalOrderId: ` 000/${id} `, integrationVersionId: 'integration',
  lines: [{ product_id: 'p', name: 'Synthetic item', quantity: 1, unit_price: money, line_total: money }],
  fulfillment: { method: 'pickup' }, total: money, charges: [], reservationId: ` reserve/${id} `,
  reservationExpiresAt: new Date('2100-01-01'), fingerprint: `fingerprint/${id}` });

describe.each(['A', 'B'])('outbox with PostgreSQL 17 and HTTP store %s', profile => {
  let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, schema: string;
  let persistence: PostgresPersistence, repository: OutboxRepository, server: Server, config: ExecutorConfig;
  let f: ReturnType<typeof fixture>, journal: { event: BusinessEvent; key: string }[];
  let decisions: Map<string, any>, effects: number, commits: number, stock: number;
  let mode: string, refusal: 'released' | 'expired', result: string;
  let workers: OutboxWorker[];
  let beforeReply: (() => Promise<void>) | undefined;

  const worker = (repo = repository) => {
    const w = new OutboxWorker(repo, context, (delivery, ctx, signal) =>
      createPostgresExecutor(JSON.stringify(f.plan), f.context, config, pool).execute('deliver_event', delivery.event, ctx, signal),
    { baseDelayMs: 10000, capDelayMs: 100000, random: () => 0 });
    workers.push(w); return w;
  };
  const row = async () => (await pool.query('SELECT * FROM outbox WHERE type=\'payment.succeeded\'')).rows[0];
  const due = async () => { await pool.query("UPDATE outbox SET next_at='2000-01-01' WHERE status='needs_retry'"); };
  async function seed(orderId = 'order', suffix = '') {
    await persistence.createOrder(owner, orderId, 'conversation');
    const a = `A${suffix}`, b = `B${suffix}`, attempt = `attempt${suffix}`;
    await persistence.saveVersion(owner, orderId, '0', version(a));
    await persistence.confirmVersion(owner, orderId, '1', a, `fingerprint/${a}`);
    await persistence.beginAttempt(owner, orderId, { id: attempt, versionId: a, revision: '1', fingerprint: `fingerprint/${a}`,
      provider: 'synthetic', operationKey: `pay-key${suffix}`, correlation: `correlation${suffix}`, argsFingerprint: 'pay-args', total: money, minimumReserveMs: 0 });
    await pool.query("UPDATE payment_attempts SET status='unknown' WHERE id=$1", [attempt]);
    await persistence.saveVersion(owner, orderId, '1', version(b));
    await persistence.confirmVersion(owner, orderId, '2', b, `fingerprint/${b}`);
    await persistence.applyVerifiedSuccess(context, orderId, { attemptId: attempt, providerPaymentId: ` pay/0001${suffix} `,
      correlation: `correlation${suffix}`, amount: money, evidenceRef: 'synthetic/read' });
  }
  async function assertState(status: string, reserve: string, delivery = 'delivered') {
    expect(await persistence.readOrder(owner, 'order')).toMatchObject({ current_version_id: 'B', paid_version_id: 'A', status });
    expect((await pool.query('SELECT order_version_id,status FROM reservations ORDER BY order_version_id')).rows).toEqual([
      { order_version_id: 'A', status: reserve }, { order_version_id: 'B', status: 'active' },
    ]);
    expect((await pool.query('SELECT status,operation_key,expected_minor FROM payment_attempts')).rows).toEqual([{ status: 'succeeded', operation_key: 'pay-key', expected_minor: '1000' }]);
    expect((await row()).status).toBe(delivery);
    expect(stock).toBe(9); // prepare already reserved one unit from stock=10
  }

  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `outbox_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    persistence = new PostgresPersistence(pool); repository = new OutboxRepository(pool);
    await pool.query("INSERT INTO principals(id,store_id,kind) VALUES ('guest','store','guest'); INSERT INTO conversations(id,store_id,principal_id,expires_at) VALUES ('conversation','store','guest','2100-01-01')");
    f = fixture(); f.event();
    const path = profile === 'A' ? '/events' : '/notifications';
    const header = profile === 'A' ? 'Idempotency-Key' : 'X-Notification-Key';
    const paymentField = profile === 'A' ? 'payment' : 'receipt';
    const refundField = profile === 'A' ? 'refund' : 'refund_receipt';
    if (profile === 'B') {
      const operation = f.api.paths['/events']; delete f.api.paths['/events']; f.api.paths[path] = operation;
      operation.post.parameters[0].name = header;
      const response = operation.post.responses['200'].content['application/json'].schema;
      response.properties = { receipt: response.properties.payment, refund_receipt: response.properties.refund };
      response.required = ['receipt', 'refund_receipt'];
      f.plan.operations.deliver_event.steps[0].idempotency.field = header;
      f.plan.operations.deliver_event.output.path = '/receipt';
      f.plan.operations.deliver_event.refund_output.path = '/refund_receipt';
      f.context.operationPolicy.event.idempotency![0].field = header;
      for (const [kind, field] of [['payment', paymentField], ['refund', refundField]]) {
        for (const [key, mapping] of Object.entries(f.context.operationPolicy.event.acknowledgements![kind as 'payment' | 'refund']!)) mapping.path = `/${field}/${key}`;
      }
    }
    f.refresh();
    await pool.query("INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid',$1,'1',$2,$3,'active')", [f.plan.openapi_sha256, JSON.stringify(f.plan), fingerprint(f.plan)]);
    decisions = new Map(); journal = []; effects = 0; commits = 0; stock = 9; mode = 'fulfilled'; refusal = 'released'; result = 'processed'; workers = []; beforeReply = undefined;
    server = createServer(async (req, res) => {
      try {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const event = JSON.parse(Buffer.concat(chunks).toString()) as BusinessEvent;
        const key = String(req.headers[header.toLowerCase()]);
        journal.push({ event, key });
        if (req.url !== path || key !== event.event_id) { res.writeHead(400).end(); return; }
        // Acquiring this NOWAIT lock proves the worker released SQL before HTTP.
        await transaction(pool, async client => { await client.query('SELECT id FROM logical_orders WHERE id=$1 FOR UPDATE NOWAIT', [event.logical_order_id]); });
        if (mode === 'outage') { res.writeHead(503).end(); return; }
        const duplicate = decisions.has(key);
        if (!duplicate) {
          effects++;
          const decision = mode === 'refused' ? { event_id: key, result, fulfillment_outcome: 'cannot_fulfill', reservation_status: refusal, reason: 'Store explicitly refused the paid reserve' } : good(key, result);
          if (decision.fulfillment_outcome === 'fulfilled' && event.type === 'payment.succeeded') commits++;
          decisions.set(key, decision);
        }
        let ack = { ...decisions.get(key), result: duplicate ? 'already_processed' : result };
        if (mode === 'no_decision') ack = { event_id: key, result: 'processed' };
        if (mode === 'contradictory') ack = { ...good(key), reservation_status: 'released' };
        if (mode === 'foreign') ack = { ...good('another-event') };
        if (mode === 'foreign_version') ack = { ...good(key), order_version_id: 'B' };
        if (mode === 'blank_reason') ack = { event_id: key, result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released', reason: '  ' };
        if (beforeReply) await beforeReply();
        if (mode === 'lost') { mode = 'fulfilled'; res.destroy(); return; }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ [paymentField]: ack, [refundField]: { event_id: key, result: duplicate ? 'already_processed' : 'processed' } }));
      } catch { res.writeHead(500).end(); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config = { storeId: 'store', integrationVersionId: 'integration', serverUrl: origin,
      destinations: { allowlist: [{ origin, internal: { operatorPermission: 'explicit synthetic fixture access' } }], timeoutMs: 2000, maxRequestBytes: 65536, maxResponseBytes: 65536 },
      replay: { event: { evidence: 'synthetic store deduplicates immutable event ID and payload', originalKey: true, sameResult: true, concurrentSafe: true } } };
    await seed();
  });
  afterEach(async () => {
    await Promise.all(workers?.map(w => w.stop()) ?? []);
    server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it.each(['processed', 'already_processed'])('applies %s/fulfilled atomically to paid A and never decrements stock again', async ackResult => {
    result = ackResult;
    const original = await row();
    expect(await worker().runOnce()).toEqual(['delivered']);
    await assertState('paid_confirmed', 'committed');
    expect(journal).toEqual([{ key: original.event_id, event: original.payload }]);
    expect(journal[0].event).toMatchObject({ logical_order_id: 'order', local_order_id: 'order', order_version_id: 'A', external_order_id: ' 000/A ', payment_id: ' pay/0001 ', amount: money });
    expect(commits).toBe(1); expect(effects).toBe(1);
    expect(await worker().runOnce()).toEqual([]);
    expect((await row()).payload_hash).toBe(original.payload_hash);
  });

  it.each([
    ['released', 'processed'], ['expired', 'processed'], ['released', 'already_processed'], ['expired', 'already_processed'],
  ] as const)('terminates cannot_fulfill/%s/%s with reason and retains succeeded A', async (reserve, ackResult) => {
    mode = 'refused'; refusal = reserve; result = ackResult;
    expect(await worker().runOnce()).toEqual(['delivered']);
    await assertState('requires_review', reserve);
    expect(await worker().runOnce()).toEqual([]);
    expect((await row()).ack).toMatchObject({ result: ackResult, fulfillment_outcome: 'cannot_fulfill', reservation_status: reserve, reason: expect.any(String) });
    expect(effects).toBe(1); expect(commits).toBe(0);
  });

  it.each(['outage', 'no_decision', 'contradictory', 'foreign', 'foreign_version', 'blank_reason'])('preserves unfinished work for %s without inventing fulfillment', async fault => {
    mode = fault;
    const original = await row();
    expect(await worker().runOnce()).toEqual(['needs_retry']);
    await assertState('paid_pending_business', 'active', 'needs_retry');
    const saved = await row();
    expect(saved).toMatchObject({ event_id: original.event_id, payload: original.payload, payload_hash: original.payload_hash, attempts: 1, ack: null });
    expect(saved.next_at.getTime()).toBeGreaterThan(original.next_at.getTime());
    expect(await worker().runOnce()).toEqual([]);
  });

  it('recovers a lost HTTP reply with the same event/payload/key and one store effect', async () => {
    mode = 'lost';
    const original = await row();
    expect(await worker().runOnce()).toEqual(['needs_retry']);
    await assertState('paid_pending_business', 'active', 'needs_retry');
    expect(effects).toBe(1); expect(commits).toBe(1);
    await due();
    expect(await worker().runOnce()).toEqual(['delivered']);
    await assertState('paid_confirmed', 'committed');
    expect(journal).toEqual(Array(2).fill({ key: original.event_id, event: original.payload }));
    expect((await row()).ack.result).toBe('already_processed');
    expect(effects).toBe(1); expect(commits).toBe(1); expect((await row()).attempts).toBe(2);
  });

  it('recovers a crash after a durable HTTP result but before local ack without a resend', async () => {
    class LostAck extends OutboxRepository { override async acknowledge(): Promise<void> { throw new Error('simulated crash before ack'); } }
    expect(await worker(new LostAck(pool)).runOnce()).toEqual(['needs_retry']);
    await assertState('paid_pending_business', 'active', 'needs_retry');
    await due();
    expect(await worker().runOnce()).toEqual(['delivered']);
    await assertState('paid_confirmed', 'committed');
    expect(journal).toHaveLength(1); expect(effects).toBe(1); expect(commits).toBe(1);
  });

  it('lets a replacement replica finish while an old HTTP reply is still in flight', async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    let first = true;
    beforeReply = async () => { if (first) { first = false; entered(); await gate; } };
    const old = worker().runOnce();
    try {
      await ready;
      await pool.query("UPDATE outbox SET lease_until='2000-01-01' WHERE status='processing'");
      expect(await worker().runOnce()).toEqual(['delivered']);
    } finally { release(); }
    expect(await old).toEqual(['lease_lost']);
    await assertState('paid_confirmed', 'committed');
    expect(journal).toHaveLength(2); expect(effects).toBe(1); expect(commits).toBe(1);
    expect((await row()).ack.result).toBe('already_processed');
  });

  it('rolls back reservation/order changes if writing the acknowledgment fails', async () => {
    await pool.query(`CREATE FUNCTION fail_ack() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.status='delivered' THEN RAISE EXCEPTION 'injected_ack_failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_ack BEFORE UPDATE ON outbox FOR EACH ROW EXECUTE FUNCTION fail_ack()`);
    expect(await worker().runOnce()).toEqual(['needs_retry']);
    await assertState('paid_pending_business', 'active', 'needs_retry');
    expect((await row()).ack).toBeNull();
    await pool.query('DROP TRIGGER fail_ack ON outbox'); await due();
    expect(await worker().runOnce()).toEqual(['delivered']);
    await assertState('paid_confirmed', 'committed');
    expect(effects).toBe(1);
  });

  it('rechecks lease expiry at the final acknowledgment write and rolls back preceding state changes', async () => {
    const [lease] = await repository.claim(context, 1, 60000);
    await pool.query(`CREATE FUNCTION expire_during_ack() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      UPDATE outbox SET lease_until='2000-01-01' WHERE logical_order_id=NEW.logical_order_id AND status='processing';
      RETURN NEW; END $$;
      CREATE TRIGGER expire_during_ack BEFORE UPDATE ON reservations FOR EACH ROW EXECUTE FUNCTION expire_during_ack()`);
    await expect(repository.acknowledge(context, lease, good(lease.id))).rejects.toMatchObject({ code: 'state_conflict' });
    await assertState('paid_pending_business', 'active', 'processing');
    expect((await row()).ack).toBeNull();
    await pool.query('DROP TRIGGER expire_during_ack ON reservations');
    await repository.acknowledge(context, lease, good(lease.id));
    await assertState('paid_confirmed', 'committed');
  });

  it('enqueues payment/refund with provider time in the financial transaction, rolls back failures, and rejects changed identity', async () => {
    await persistence.createOrder(owner, 'atomic');
    await persistence.saveVersion(owner, 'atomic', '0', version('atomic-A'));
    await persistence.confirmVersion(owner, 'atomic', '1', 'atomic-A', 'fingerprint/atomic-A');
    await persistence.beginAttempt(owner, 'atomic', { id: 'atomic-attempt', versionId: 'atomic-A', revision: '1', fingerprint: 'fingerprint/atomic-A',
      provider: 'synthetic', operationKey: 'atomic-key', correlation: 'atomic-correlation', argsFingerprint: 'args', total: money, minimumReserveMs: 0 });
    const input = { eventId: 'atomic-event', logicalOrderId: 'atomic', paymentAttemptId: 'atomic-attempt', providerOccurredAt: new Date('2026-01-02T03:04:05Z') };
    const settle = (fail: boolean) => withLogicalOrder(pool, context, 'atomic', async client => {
      await client.query("UPDATE payment_attempts SET status='succeeded',provider_payment_id='external-payment',evidence_ref='synthetic/evidence' WHERE id='atomic-attempt'");
      await client.query("UPDATE logical_orders SET paid_version_id='atomic-A',status='paid_pending_business' WHERE id='atomic'");
      await enqueueEvent(client, context, input);
      if (fail) throw new Error('injected bundle rollback');
    });
    await expect(settle(true)).rejects.toThrow('injected bundle rollback');
    expect((await persistence.readOrder(owner, 'atomic')).paid_version_id).toBeNull();
    expect((await pool.query("SELECT status FROM payment_attempts WHERE id='atomic-attempt'")).rows[0].status).toBe('created');
    expect((await pool.query("SELECT count(*) FROM outbox WHERE logical_order_id='atomic'")).rows[0].count).toBe('0');
    await settle(false);
    const event = await withLogicalOrder(pool, context, 'atomic', client => enqueueEvent(client, context, input));
    expect(event).toEqual({ event_id: 'atomic-event', type: 'payment.succeeded', logical_order_id: 'atomic', local_order_id: 'atomic',
      order_version_id: 'atomic-A', external_order_id: ' 000/atomic-A ', payment_id: 'external-payment', amount: money, occurred_at: '2026-01-02T03:04:05.000Z' });
    for (const changed of [{ eventId: 'changed' }, { providerOccurredAt: new Date('2026-01-02T03:04:06Z') }]) {
      await expect(withLogicalOrder(pool, context, 'atomic', client => enqueueEvent(client, context, { ...input, ...changed }))).rejects.toMatchObject({ code: 'idempotency_conflict' });
    }
    const refundEvent = await withLogicalOrder(pool, context, 'atomic', async client => {
      await client.query(`INSERT INTO refunds(id,logical_order_id,payment_attempt_id,store_id,provider,provider_refund_id,amount_minor,currency,status,evidence_ref,provider_occurred_at)
        VALUES ('atomic-refund','atomic','atomic-attempt','store','synthetic','external-refund',300,'RUB','succeeded','synthetic/refund','2026-01-03T03:04:05Z')`);
      return enqueueEvent(client, context, { eventId: 'refund-event', logicalOrderId: 'atomic', paymentAttemptId: 'atomic-attempt', refundId: 'atomic-refund' });
    });
    expect(refundEvent).toEqual({ ...event, event_id: 'refund-event', type: 'refund.succeeded', refund_id: 'external-refund', amount: { minor: '300', currency: 'RUB' }, occurred_at: '2026-01-03T03:04:05.000Z' });
    const events = (await pool.query("SELECT payload,payload_hash FROM outbox WHERE logical_order_id='atomic'")).rows;
    expect(events).toHaveLength(2);
    for (const saved of events) expect(saved.payload_hash).toBe(fingerprint(saved.payload));
    await expect(pool.query("UPDATE outbox SET payload=jsonb_set(payload,'{order_version_id}','\"B\"') WHERE event_id='atomic-event'")).rejects.toMatchObject({ code: '23514' });
  });

  it('uses SKIP LOCKED across replicas and rejects expired and replaced lease tokens', async () => {
    await seed('second', '2');
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN'); await lock.query("SELECT id FROM logical_orders WHERE id='order' FOR UPDATE");
      const other = await repository.claim(context, 10, 60000);
      expect(other).toHaveLength(1); expect(other[0].logicalOrderId).toBe('second');
      await lock.query('COMMIT');
      const [old] = await repository.claim(context, 10, 60000);
      expect(old.logicalOrderId).toBe('order');
      await pool.query("UPDATE outbox SET lease_until='2000-01-01' WHERE event_id=$1", [old.id]);
      await expect(repository.acknowledge(context, old, good(old.id))).rejects.toMatchObject({ code: 'state_conflict' });
      const [fresh] = await repository.claim(context, 10, 60000);
      expect(fresh.id).toBe(old.id); expect(BigInt(fresh.leaseToken)).toBe(BigInt(old.leaseToken) + 1n);
      await expect(repository.prepare(context, old)).rejects.toMatchObject({ code: 'state_conflict' });
      await expect(repository.retry(context, old, 100, 'timeout')).rejects.toMatchObject({ code: 'state_conflict' });
      await expect(repository.acknowledge(context, old, good(old.id))).rejects.toMatchObject({ code: 'state_conflict' });
      await repository.acknowledge(context, fresh, good(fresh.id));
      expect((await pool.query('SELECT event_id,status,attempts FROM outbox ORDER BY logical_order_id')).rows).toEqual([
        { event_id: fresh.id, status: 'delivered', attempts: 2 }, { event_id: other[0].id, status: 'processing', attempts: 1 },
      ]);
    } finally { await lock.query('ROLLBACK'); lock.release(); }
  });

  it('rejects malformed, foreign, refund-only and extra version/reservation acknowledgments directly', async () => {
    const [lease] = await repository.claim(context, 1, 60000);
    for (const ack of [null, {}, { event_id: lease.id, result: 'processed' }, good('foreign'),
      { ...good(lease.id), order_version_id: 'B' }, { ...good(lease.id), reservation_id: 'reserve/B' },
      { ...good(lease.id), fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released', reason: ' ' }]) {
      await expect(repository.acknowledge(context, lease, ack)).rejects.toMatchObject({ code: 'state_conflict' });
    }
    await assertState('paid_pending_business', 'active', 'processing');
    expect((await row()).ack).toBeNull();
    await expect(repository.acknowledge({ ...context, storeId: 'foreign' }, lease, good(lease.id))).rejects.toMatchObject({ code: 'not_found' });
    await repository.acknowledge(context, lease, good(lease.id));
    await expect(repository.acknowledge(context, lease, good(lease.id))).rejects.toMatchObject({ code: 'state_conflict' });
  });

  it('RefundAck only delivers the refund while the payment still awaits its business decision', async () => {
    const [paymentLease] = await repository.claim(context, 1, 60000);
    await persistence.applyVerifiedRefund(context, 'order', { id: 'refund', attemptId: 'attempt', providerRefundId: ' 000/refund ', amount: { minor: '300', currency: 'RUB' }, status: 'succeeded', evidenceRef: 'synthetic/refund' });
    const [refundLease] = await repository.claim(context, 1, 60000);
    expect(refundLease.type).toBe('refund.succeeded');
    await expect(repository.acknowledge(context, refundLease, good(refundLease.id))).rejects.toMatchObject({ code: 'state_conflict' });
    await repository.retry(context, refundLease, 1, 'test_retry'); await due();
    expect(await worker().runOnce()).toEqual(['delivered']);
    await assertState('paid_pending_business', 'active', 'processing');
    const refund = (await pool.query("SELECT * FROM outbox WHERE type='refund.succeeded'")).rows[0];
    expect(refund.payload).toMatchObject({ refund_id: ' 000/refund ', payment_id: ' pay/0001 ', order_version_id: 'A', amount: { minor: '300', currency: 'RUB' } });
    expect(refund.ack).toEqual({ event_id: refund.event_id, result: 'processed' });
    expect(commits).toBe(0);
    await repository.acknowledge(context, paymentLease, good(paymentLease.id));
  });

  it.each([
    ['succeeded', false], ['pending', false], ['pending', true],
  ] as const)('retains provider time from shared refund settlement (%s, retained time=%s) through lost reply and duplicate delivery', async (initialStatus, retainedTime) => {
    // Keep payment delivery claimed so this scenario observes only the refund.
    await repository.claim(context, 1, 60000);
    const verified = { id: 'timed-refund', attemptId: 'attempt', providerRefundId: 'provider/timed-refund',
      amount: { minor: '300', currency: 'RUB' }, status: initialStatus, evidenceRef: 'synthetic/timed-refund',
      providerOccurredAt: new Date('2026-01-03T06:04:05.123+03:00') };
    await persistence.applyVerifiedRefund(context, 'order', verified);
    if (initialStatus === 'pending') {
      expect((await pool.query("SELECT count(*) FROM outbox WHERE type='refund.succeeded'")).rows[0].count).toBe('0');
      await persistence.applyVerifiedRefund(context, 'order', { ...verified, status: 'succeeded', providerOccurredAt: retainedTime ? undefined : verified.providerOccurredAt });
    }
    expect((await pool.query('SELECT status,provider_occurred_at FROM refunds WHERE id=$1', [verified.id])).rows).toEqual([
      { status: 'succeeded', provider_occurred_at: new Date('2026-01-03T03:04:05.123Z') },
    ]);
    const saved = (await pool.query("SELECT * FROM outbox WHERE type='refund.succeeded'")).rows[0];
    await persistence.applyVerifiedRefund(context, 'order', { ...verified, status: 'succeeded', providerOccurredAt: new Date('2026-01-04T03:04:05Z') });
    expect((await pool.query('SELECT provider_occurred_at FROM refunds WHERE id=$1', [verified.id])).rows[0].provider_occurred_at).toEqual(new Date('2026-01-03T03:04:05.123Z'));
    expect((await pool.query("SELECT event_id,payload,payload_hash FROM outbox WHERE type='refund.succeeded'")).rows).toEqual([
      { event_id: saved.event_id, payload: saved.payload, payload_hash: saved.payload_hash },
    ]);
    mode = 'lost';
    expect(await worker().runOnce()).toEqual(['needs_retry']);
    await due();
    expect(await worker().runOnce()).toEqual(['delivered']);
    await assertState('paid_pending_business', 'active', 'processing');
    const delivered = (await pool.query("SELECT * FROM outbox WHERE type='refund.succeeded'")).rows[0];
    expect(delivered).toMatchObject({ event_id: saved.event_id, payload: saved.payload, payload_hash: saved.payload_hash,
      status: 'delivered', attempts: 2, ack: { event_id: saved.event_id, result: 'already_processed' } });
    expect(effects).toBe(1); expect(commits).toBe(0);
    expect((await pool.query('SELECT count(*),sum(amount_minor) FROM refunds WHERE status=\'succeeded\'')).rows).toEqual([{ count: '1', sum: '300' }]);
    const expected: BusinessEvent = { event_id: saved.event_id, type: 'refund.succeeded', local_order_id: 'order', logical_order_id: 'order',
      order_version_id: 'A', external_order_id: ' 000/A ', payment_id: ' pay/0001 ', refund_id: 'provider/timed-refund',
      amount: { minor: '300', currency: 'RUB' }, occurred_at: '2026-01-03T03:04:05.123Z' };
    expect(journal).toEqual(Array(2).fill({ key: saved.event_id, event: expected }));
    expect(delivered.payload_hash).toBe(fingerprint(expected));
  });

  it('rolls back shared refund settlement and its provider time if atomic enqueue fails', async () => {
    await pool.query(`CREATE FUNCTION fail_refund_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.type='refund.succeeded' THEN RAISE EXCEPTION 'injected_refund_enqueue_failure'; END IF;
      RETURN NEW; END $$;
      CREATE TRIGGER fail_refund_enqueue BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION fail_refund_enqueue()`);
    const verified = { id: 'rollback-refund', attemptId: 'attempt', providerRefundId: 'provider/rollback-refund',
      amount: { minor: '300', currency: 'RUB' }, status: 'succeeded' as const, evidenceRef: 'synthetic/refund',
      providerOccurredAt: new Date('2026-01-03T03:04:05.123Z') };
    await expect(persistence.applyVerifiedRefund(context, 'order', verified)).rejects.toThrow('injected_refund_enqueue_failure');
    expect((await pool.query('SELECT count(*) FROM refunds')).rows[0].count).toBe('0');
    expect((await pool.query("SELECT count(*) FROM outbox WHERE type='refund.succeeded'")).rows[0].count).toBe('0');
    expect((await pool.query("SELECT count(*) FROM reconciliation_jobs WHERE kind='refund'")).rows[0].count).toBe('0');
    await assertState('paid_pending_business', 'active', 'pending');
  });

  it('continues after session/dialogue deletion and pool restart without Redis or payment services', async () => {
    await pool.query("INSERT INTO guest_sessions(id,store_id,principal_id,credential_hash,expires_at) VALUES ('session','store','guest','hash','2100-01-01'); DELETE FROM guest_sessions; DELETE FROM conversations");
    const original = await row();
    await pool.end(); pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    persistence = new PostgresPersistence(pool); repository = new OutboxRepository(pool);
    const app = await buildApp({ publicOrigin: 'https://app.test', port: 8080, host: '127.0.0.1' }, [createOutboxModule({ pool, storeId: 'store', env: {}, pollMs: 20,
      deliver: (delivery, ctx, signal) => createPostgresExecutor(JSON.stringify(f.plan), f.context, config, pool).execute('deliver_event', delivery.event, ctx, signal) })]);
    try {
      await app.ready(); expect(app.hasDecorator('security')).toBe(false);
      await expect.poll(async () => (await row()).status, { timeout: 5000, interval: 10 }).toBe('delivered');
      expect((await row()).payload).toEqual(original.payload);
      await assertState('paid_confirmed', 'committed');
    } finally { await app.close(); }
  });
});

it('bounds jitter at the configurable cap without exhausting unfinished jobs', () => {
  expect(retryDelayMs(0, 100, 1000, () => 0)).toBe(50);
  expect(retryDelayMs(1, 100, 1000, () => 0.5)).toBe(150);
  expect(retryDelayMs(1000000, 100, 1000, () => 0.5)).toBe(750);
  expect(retryDelayMs(1000000, 100, 1000, () => 0.999)).toBe(999);
  expect(() => retryDelayMs(1, 100, 1000, () => 1)).toThrow();
});
