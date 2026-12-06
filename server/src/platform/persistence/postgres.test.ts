import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chown, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { fingerprint } from '../../domain/fingerprint.js';
import { PostgresPersistence } from './repository.js';
import { MIGRATION_LOCK, runMigrations } from './migrations.js';
import { transaction, withLogicalOrder } from './transaction.js';
import { retryDelayMs } from './jobs.js';
import type { AttemptInput, IntentInput, OwnerContext, ServiceContext, VerifiedIntentResolution, VersionInput } from './ports.js';

// Real PostgreSQL is mandatory, including when checks run with --no-deps.
const configuredDatabase = process.env.PERSISTENCE_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
let connectionString = configuredDatabase ?? 'postgres://ukassa@postgres:5432/ukassa';
const execute = promisify(execFile);
let stopDatabase: (() => Promise<void>) | undefined;

async function reachable(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try { await client.connect(); await client.query('SELECT 1'); return true; }
  catch { return false; }
  finally { await client.end(); }
}

/** Test-only bootstrap. Never touches an existing database or shared volume. */
async function startDatabase(): Promise<string> {
  try { await execute('pg_ctl', ['--version'], { timeout: 5000 }); }
  catch {
    // The pinned repository check image is root Alpine. Keep dependency setup
    // inside that disposable container; a configured external DB never enters here.
    const alpine = await readFile('/etc/os-release', 'utf8').catch(() => '');
    if (process.getuid?.() !== 0 || !/^ID=alpine$/m.test(alpine)) {
      throw new Error('Real PostgreSQL required: install PostgreSQL 17 or set PERSISTENCE_TEST_DATABASE_URL');
    }
    await execute('apk', ['add', '--no-cache', 'postgresql17'], { timeout: 90000 });
  }
  const { stdout: version } = await execute('pg_ctl', ['--version'], { timeout: 5000 });
  if (!/\b17\./.test(version)) throw new Error('Persistence tests require PostgreSQL 17');
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-pg-'));
  const data = join(directory, 'data');
  let identity: { uid?: number; gid?: number } = {};
  try {
    if (process.getuid?.() === 0) {
      const { stdout: uid } = await execute('id', ['-u', 'postgres'], { timeout: 5000 });
      const { stdout: gid } = await execute('id', ['-g', 'postgres'], { timeout: 5000 });
      identity = { uid: Number(uid.trim()), gid: Number(gid.trim()) };
      await chown(directory, identity.uid!, identity.gid!);
    }
    const command = (program: string, args: string[]) => execute(program, args, { ...identity, timeout: 20000 });
    stopDatabase = async () => {
      try { await command('pg_ctl', ['-D', data, '-m', 'immediate', '-w', '-t', '10', 'stop']); }
      finally { await rm(directory, { recursive: true, force: true }); }
    };
    await command('initdb', ['-D', data, '--auth=trust', '--username=ukassa', '--no-locale', '--encoding=UTF8']);
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve);
    });
    const port = (listener.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await command('pg_ctl', ['-D', data, '-l', join(directory, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${directory}`, '-w', '-t', '15', 'start']);
    return `postgres://ukassa@127.0.0.1:${port}/postgres`;
  } catch (error) {
    if (stopDatabase) await stopDatabase().catch(() => undefined);
    else await rm(directory, { recursive: true, force: true });
    stopDatabase = undefined;
    throw error;
  }
}
const owner: OwnerContext = { kind: 'owner', storeId: 'store', principalId: 'guest' };
const worker: ServiceContext = { kind: 'financial-worker', storeId: 'store' };
const money = (minor: string) => ({ minor, currency: 'RUB' });
let admin: pg.Pool;
let pool: pg.Pool;
let repo: PostgresPersistence;
let schema: string;
const newSchema = () => `s5_${randomUUID().replaceAll('-', '')}`;
const version = (id: string): VersionInput => ({ id, externalOrderId: ` 000/${id} `, integrationVersionId: 'integration',
  lines: [{ product_id: '0001 ', variant_id: 'VAR/A', name: 'Selected item', quantity: 2, unit_price: money('500'), line_total: money('1000') }],
  fulfillment: { method: 'pickup' }, total: money('1000'), charges: [], reservationId: ` reserve/${id} `,
  reservationExpiresAt: new Date('2100-01-01T00:00:00Z'), fingerprint: `fingerprint/${id}` });
const begin = (id: string, versionId = 'A', revision = '1'): AttemptInput => ({ id, versionId, revision, fingerprint: `fingerprint/${versionId}`,
  provider: 'verified-test-provider', operationKey: `key/${id}`, correlation: `correlation/${id}`, argsFingerprint: `args/${id}`,
  total: money('1000'), minimumReserveMs: 10000 });
const intent = (id: string, revision = '1'): IntentInput => ({ id, revision, versionId: 'A', reservationVersionId: 'A',
  integrationVersionId: 'integration', tool: 'prepare_order', operationKey: `intent-key/${id}`, argsFingerprint: 'canonical-args', scope: 'reprepare', mutates: true });
async function prepared(orderId = 'order', versionId = 'A') {
  await repo.createOrder(owner, orderId, 'conversation');
  await repo.saveVersion(owner, orderId, '0', version(versionId));
  await repo.confirmVersion(owner, orderId, '1', versionId, `fingerprint/${versionId}`);
}
async function successful(orderId = 'order', attemptId = 'attempt', versionId = 'A') {
  await prepared(orderId, versionId);
  await repo.beginAttempt(owner, orderId, begin(attemptId, versionId));
  await repo.applyVerifiedSuccess(worker, orderId, { attemptId, providerPaymentId: ` 000/pay/${attemptId} `,
    correlation: `correlation/${attemptId}`, amount: money('1000'), evidenceRef: 'verified/server-read' });
}
async function insertAttempt(client: pg.PoolClient, id: string, orderId: string, versionId: string) {
  return client.query(`INSERT INTO payment_attempts(id,logical_order_id,order_version_id,store_id,principal_id,provider,operation_key,correlation,args_fingerprint,expected_minor,currency)
    VALUES ($1,$2,$3,'store','guest','provider',$1,$1,'args',1000,'RUB')`, [id, orderId, versionId]);
}

describe('PostgreSQL durable state contracts', () => {
  beforeAll(async () => {
    if (!await reachable(connectionString)) {
      if (configuredDatabase !== undefined) throw new Error('Configured PostgreSQL is unavailable; check PERSISTENCE_TEST_DATABASE_URL / DATABASE_URL');
      connectionString = await startDatabase();
    }
    admin = new pg.Pool({ connectionString, connectionTimeoutMillis: 3000 });
    await admin.query('SELECT 1');
  }, 120000);
  afterAll(async () => {
    try { await admin?.end(); }
    finally { await stopDatabase?.(); }
  });
  beforeEach(async () => {
    schema = newSchema();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await runMigrations({ connectionString, schema });
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema} -c statement_timeout=8000`, max: 8 });
    repo = new PostgresPersistence(pool);
    await pool.query("INSERT INTO principals(id,store_id,kind) VALUES ('guest','store','guest'),('other','store','guest'),('guest','other-store','guest')");
    await pool.query(`INSERT INTO conversations(id,store_id,principal_id,expires_at) VALUES ('conversation','store','guest','2100-01-01')`);
    await pool.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status)
      VALUES ('integration','store','https://store.invalid/openapi','checksum','v1','{}','digest','active')`);
  });
  afterEach(async () => {
    await pool?.end();
    if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });

  it('creates every state table group and repeats/upgrades migrations under the advisory lock', async () => {
    const expected = ['principals','guest_sessions','operator_sessions','mcp_credentials','conversations','messages','carts','selected_snapshots',
      'tool_results','integration_versions','integration_capabilities','logical_orders','order_versions','consents','reservations',
      'operation_intents','operation_steps','payment_attempts','refunds','outbox','reconciliation_jobs','agent_usage'];
    const tables = (await pool.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [schema])).rows.map(r => r.tablename);
    expect(tables).toEqual(expect.arrayContaining(expected));
    const before = (await pool.query('SELECT name FROM schema_migrations ORDER BY name')).rows;
    await Promise.all([runMigrations({ connectionString, schema }), runMigrations({ connectionString, schema })]);
    expect((await pool.query('SELECT name FROM schema_migrations ORDER BY name')).rows).toEqual(before);
    const upgradeSchema = newSchema();
    await admin.query(`CREATE SCHEMA "${upgradeSchema}"`);
    try {
      await admin.query(`CREATE TABLE "${upgradeSchema}".schema_migrations(name text PRIMARY KEY)`);
      await admin.query(`INSERT INTO "${upgradeSchema}".schema_migrations VALUES ('0001_scaffold.sql')`);
      await runMigrations({ connectionString, schema: upgradeSchema });
      expect((await admin.query(`SELECT name FROM "${upgradeSchema}".schema_migrations ORDER BY name`)).rows).toEqual(before);
      expect((await admin.query(`SELECT count(*) FROM "${upgradeSchema}".currencies`)).rows[0].count).toBe('5');
    } finally { await admin.query(`DROP SCHEMA "${upgradeSchema}" CASCADE`); }
    const lockClient = await pool.connect();
    try {
      await lockClient.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
      let complete = false;
      const waiting = runMigrations({ connectionString, schema }).then(() => { complete = true; });
      await expect.poll(async () => (await admin.query("SELECT count(*) FROM pg_stat_activity WHERE wait_event='advisory' AND query LIKE '%pg_advisory_lock%' ")).rows[0].count, { timeout: 5000 }).not.toBe('0');
      expect(complete).toBe(false);
      await lockClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]);
      await waiting;
      expect(complete).toBe(true);
    } finally { await lockClient.query('SELECT pg_advisory_unlock_all()'); lockClient.release(); }
  });

  it('enforces a concurrent A/B barrier across connections while independent orders can commit', async () => {
    await prepared();
    await repo.saveVersion(owner, 'order', '1', version('B'));
    await prepared('independent','C');
    const a = await pool.connect(); const b = await pool.connect(); const independent = await pool.connect();
    try {
      await a.query('BEGIN'); await b.query('BEGIN'); await independent.query('BEGIN');
      await insertAttempt(a, 'attempt-A','order','A');
      const pid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const competing = insertAttempt(b, 'attempt-B','order','B').then(() => 'unexpected success', error => error.code);
      await expect.poll(async () => (await admin.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0]?.wait_event_type, { timeout: 5000 }).toBe('Lock');
      await insertAttempt(independent, 'attempt-C','independent','C');
      await independent.query('COMMIT');
      await a.query('COMMIT');
      expect(await competing).toBe('23505');
      await b.query('ROLLBACK');
      expect((await pool.query('SELECT id FROM payment_attempts ORDER BY id')).rows.map(r => r.id)).toEqual(['attempt-A','attempt-C']);
    } finally { await Promise.all([a.query('ROLLBACK'),b.query('ROLLBACK'),independent.query('ROLLBACK')]); a.release(); b.release(); independent.release(); }
  });

  it('rejects cross-order current/version/intent/reservation/attempt ownership and conceals foreign IDs', async () => {
    await prepared(); await prepared('other-order','X');
    await expect(pool.query("UPDATE logical_orders SET current_version_id='X' WHERE id='order'")).rejects.toMatchObject({ code:'23503' });
    const client = await pool.connect();
    try { await expect(insertAttempt(client, 'wrong','order','X')).rejects.toMatchObject({ code:'23503' }); } finally { client.release(); }
    await expect(repo.prepareIntent(owner, 'order', { ...intent('wrong-intent'), versionId:'X' })).rejects.toMatchObject({ code:'state_conflict' });
    await expect(repo.prepareIntent(owner, 'order', { ...intent('wrong-reserve'), reservationVersionId:'X' })).rejects.toMatchObject({ code:'state_conflict' });
    await expect(repo.saveVersion(worker as unknown as OwnerContext,'order','1',version('worker-edit'))).rejects.toMatchObject({code:'not_found'});
    await expect(repo.saveVersion({ ...owner, principalId:undefined as unknown as string },'order','1',version('invalid-context'))).rejects.toMatchObject({code:'not_found'});
    await expect(withLogicalOrder(pool,{ ...owner, kind:'invalid' as 'owner' },'order',async () => undefined)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.claim(owner as unknown as ServiceContext,'outbox',1,60000)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.readOrder({ ...owner, principalId:'other' }, 'order')).rejects.toMatchObject({ code:'not_found' });
    await expect(repo.beginAttempt({ ...owner, storeId:'other-store' }, 'order', begin('foreign'))).rejects.toMatchObject({ code:'not_found' });
    await expect(repo.applyVerifiedSuccess({ ...worker, storeId:'other-store' }, 'order', { attemptId:'none',providerPaymentId:'x',correlation:'x',amount:money('1000'),evidenceRef:'x' })).rejects.toMatchObject({ code:'not_found' });
  });

  it('serializes confirm/begin with committed consent, exact money, reservation and idempotent retry checks', async () => {
    await repo.createOrder(owner, 'order');
    await repo.saveVersion(owner, 'order', '0', version('A'));
    await expect(repo.beginAttempt(owner,'order',begin('attempt'))).rejects.toMatchObject({ code:'confirmation_required' });
    await Promise.all([repo.confirmVersion(owner,'order','1','A','fingerprint/A'), repo.confirmVersion(owner,'order','1','A','fingerprint/A')]);
    expect((await pool.query('SELECT count(*) FROM consents')).rows[0].count).toBe('1');
    await expect(repo.beginAttempt(owner,'order',{ ...begin('attempt'), total: money('999') })).rejects.toMatchObject({ code:'stale_version' });
    await pool.query("UPDATE reservations SET expires_at='2000-01-01' WHERE logical_order_id='order'");
    await expect(repo.beginAttempt(owner,'order',begin('attempt'))).rejects.toMatchObject({ code:'reservation_invalid' });
    await pool.query("UPDATE reservations SET expires_at='2100-01-01' WHERE logical_order_id='order'");
    const first = await repo.beginAttempt(owner,'order',begin('attempt'));
    expect(first.inserted).toBe(true);
    expect(first.attempt).toMatchObject({ status:'created', correlation:'correlation/attempt', expected_minor:'1000', order_version_id:'A' });
    expect((await repo.beginAttempt(owner,'order',begin('attempt'))).inserted).toBe(false);
    await expect(repo.beginAttempt(owner,'order',{ ...begin('attempt'), argsFingerprint:'changed' })).rejects.toMatchObject({ code:'idempotency_conflict' });
    expect((await pool.query('SELECT payment_attempt_id,kind FROM reconciliation_jobs')).rows).toEqual([{payment_attempt_id:'attempt',kind:'payment'}]);
  });

  it('persists intent/step identities, blocks begin during mutation and fences stale responses', async () => {
    await prepared();
    const { intent: started, inserted } = await repo.prepareIntent(owner,'order',intent('intent'));
    expect(inserted).toBe(true); expect(started).toMatchObject({ revision:'2', fence:'1', status:'prepared' });
    expect((await repo.prepareIntent(owner,'order',intent('intent'))).inserted).toBe(false);
    await expect(repo.prepareIntent(owner,'order',{ ...intent('intent'), argsFingerprint:'changed' })).rejects.toMatchObject({ code:'idempotency_conflict' });
    await expect(repo.beginAttempt(owner,'order',begin('attempt','A','2'))).rejects.toMatchObject({ code:'state_conflict' });
    const token = { id:started.id, revision:started.revision, fence:started.fence };
    await repo.saveStep(owner,'order',token,{ id:'step',stepId:'POST-1',derivedKey:'stable/POST-1',argsFingerprint:'step-args',status:'prepared',result:null });
    await expect(repo.saveStep(owner,'order',token,{ id:'step',stepId:'POST-1',derivedKey:'different',argsFingerprint:'step-args',status:'prepared',result:null })).rejects.toMatchObject({ code:'idempotency_conflict' });
    // A validated store may namespace the same original key by HTTP operation.
    await repo.saveStep(owner,'order',token,{ id:'step-2',stepId:'POST-2',derivedKey:'stable/POST-1',argsFingerprint:'reserve-args',status:'prepared',result:null });
    expect((await pool.query('SELECT step_id,derived_key FROM operation_steps ORDER BY step_id')).rows).toEqual([{step_id:'POST-1',derived_key:'stable/POST-1'},{step_id:'POST-2',derived_key:'stable/POST-1'}]);
    const claimed = await repo.fenceIntent(worker,'order',token);
    expect(claimed.fence).toBe('2');
    await expect(repo.finishIntent(owner,'order',token,'completed',{ external_order_id:'late' })).rejects.toMatchObject({ code:'stale_version' });
    const current = { ...token, fence:claimed.fence };
    await repo.saveStep(worker,'order',current,{ id:'step',stepId:'POST-1',derivedKey:'stable/POST-1',argsFingerprint:'step-args',status:'completed',result:{external_order_id:' 001 '} });
    await repo.finishIntent(worker,'order',current,'completed',{external_order_id:' 001 '});
    expect((await pool.query("SELECT derived_key,result FROM operation_steps WHERE step_id='POST-1'")).rows[0]).toEqual({derived_key:'stable/POST-1',result:{external_order_id:' 001 '}});
    await repo.beginAttempt(owner,'order',begin('attempt','A','2'));
    await expect(repo.prepareIntent(owner,'order',intent('reserve-A','2'))).rejects.toMatchObject({ code:'state_conflict' });
    expect((await pool.query('SELECT count(*) FROM operation_intents')).rows[0].count).toBe('1');
  });

  it('rejects an intent result after an independent edit advances the logical revision', async () => {
    await prepared(); const {intent: started} = await repo.prepareIntent(owner,'order',intent('intent'));
    await repo.saveVersion(owner,'order','2',version('B'));
    await expect(repo.finishIntent(worker,'order',{id:started.id,revision:started.revision,fence:started.fence},'completed',{})).rejects.toMatchObject({ code:'stale_version' });
    expect((await repo.readOrder(owner,'order')).current_version_id).toBe('B');
    expect((await pool.query('SELECT status FROM operation_intents')).rows[0].status).toBe('prepared');
  });

  it.each([
    ['prepared','edit'], ['processing','edit'], ['unknown','edit'],
    ['prepared','second-intent'], ['processing','second-intent'], ['unknown','second-intent'],
  ] as const)('reconciles a stale %s intent after %s without applying its result to current state', async (status, advance) => {
    await prepared();
    // No target means this intent blocks every version until its effect is resolved.
    const { intent: started } = await repo.prepareIntent(owner,'order',{
      ...intent('original'), scope:'prepare', versionId:undefined, reservationVersionId:undefined,
    });
    let token = { id:started.id, revision:started.revision, fence:started.fence };
    const step = {id:'step',stepId:'POST-1',derivedKey:'original-key',argsFingerprint:'original-args',status:'prepared' as const,result:null};
    await repo.saveStep(owner,'order',token,step);
    if (status === 'processing') {
      const claimed = await repo.fenceIntent(worker,'order',token);
      token = {...token,fence:claimed.fence};
    } else if (status === 'unknown') {
      await repo.finishIntent(worker,'order',token,'unknown',{reason:'lost response'});
    }
    const second = advance === 'second-intent'
      ? (await repo.prepareIntent(owner,'order',intent('second','2'))).intent : undefined;
    if (advance === 'edit') {
      await repo.saveVersion(owner,'order','2',version('B'));
      await repo.confirmVersion(owner,'order','3','B','fingerprint/B');
    }
    const before = await repo.readOrder(owner,'order');
    // A restarted worker obtains the persisted original token/step binding,
    // rather than using the newer logical-order revision or manufacturing keys.
    const restarted = new PostgresPersistence(pool);
    const persisted = await restarted.readIntent(worker,'order',started.id);
    expect(persisted.intent).toMatchObject({revision:'2',fence:token.fence,status,operation_key:'intent-key/original',tool:'prepare_order'});
    expect(persisted.steps).toEqual([step]);
    const versions = (await pool.query('SELECT * FROM order_versions ORDER BY id')).rows;
    const reservations = (await pool.query('SELECT * FROM reservations ORDER BY order_version_id')).rows;
    const consents = (await pool.query('SELECT * FROM consents ORDER BY order_version_id')).rows;
    const attemptInput = begin('after-recovery',advance === 'edit' ? 'B' : 'A','3');
    await expect(repo.beginAttempt(owner,'order',attemptInput)).rejects.toMatchObject({code:'state_conflict'});
    await expect(repo.fenceIntent(worker,'order',token)).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.saveStep(worker,'order',token,{...step,status:'completed',result:{unverified:true}})).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.finishIntent(worker,'order',token,'completed',{unverified:true})).rejects.toMatchObject({code:'stale_version'});

    const terminal = status === 'unknown' ? 'failed' as const : 'completed' as const;
    const result = {external_order_id:' 000/original ',effect:terminal === 'completed' ? 'verified' : 'verified_absent'};
    const recoveredToken = {id:persisted.intent.id,revision:persisted.intent.revision,fence:persisted.intent.fence};
    const resolved = await restarted.reconcileIntent(worker,'order',recoveredToken,{
      status:terminal, evidenceRef:'verified/original-operation', result,
      steps:[{...step,status:terminal,result}],
    });
    expect(resolved).toMatchObject({id:started.id,revision:'2',fence:(BigInt(token.fence)+1n).toString(),status:terminal,
      order_version_id:null,reservation_version_id:null,result:{evidence_ref:'verified/original-operation',result}});
    expect((await pool.query('SELECT status,result,derived_key,args_fingerprint FROM operation_steps')).rows).toEqual([
      {status:terminal,result,derived_key:'original-key',args_fingerprint:'original-args'},
    ]);
    expect(await restarted.readIntent(worker,'order',started.id)).toEqual({intent:resolved,steps:[{...step,status:terminal,result}]});
    expect(await repo.readOrder(owner,'order')).toEqual(before);
    expect((await pool.query('SELECT * FROM order_versions ORDER BY id')).rows).toEqual(versions);
    expect((await pool.query('SELECT * FROM reservations ORDER BY order_version_id')).rows).toEqual(reservations);
    expect((await pool.query('SELECT * FROM consents ORDER BY order_version_id')).rows).toEqual(consents);
    for (const table of ['payment_attempts','outbox','reconciliation_jobs']) {
      expect((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count).toBe('0');
    }
    await expect(repo.reconcileIntent(worker,'order',{id:resolved.id,revision:resolved.revision,fence:resolved.fence},
      {status:terminal,evidenceRef:'verified/duplicate',result})).rejects.toMatchObject({code:'stale_version'});
    if (second) {
      // Resolving one intent must not release another outstanding mutation.
      await expect(repo.beginAttempt(owner,'order',attemptInput)).rejects.toMatchObject({code:'state_conflict'});
      await repo.finishIntent(worker,'order',{id:second.id,revision:second.revision,fence:second.fence},'completed',{});
    }
    // Represents a fresh verified get_order of the current snapshot, outside SQL.
    expect((await repo.beginAttempt(owner,'order',attemptInput)).inserted).toBe(true);
  });

  it.each(['prepared','processing','unknown'] as const)('keeps an order-wide %s cancel A barrier across edit B and pool restart until verified resolution', async status => {
    await prepared();
    const { intent: started } = await repo.prepareIntent(owner,'order',{
      ...intent('cancel-A'), tool:'cancel_order', scope:'cancel',
    });
    let token = {id:started.id,revision:started.revision,fence:started.fence};
    if (status !== 'prepared') {
      const claimed = await repo.fenceIntent(worker,'order',token);
      token = {...token,fence:claimed.fence};
      if (status === 'unknown') await repo.finishIntent(worker,'order',token,'unknown',{reason:'timeout after cancel send'});
    }
    await repo.saveVersion(owner,'order','2',version('B'));
    await repo.confirmVersion(owner,'order','3','B','fingerprint/B');
    await prepared('independent','C');
    await pool.end();
    pool = new pg.Pool({connectionString,options:`-c search_path=${schema} -c statement_timeout=8000`});
    repo = new PostgresPersistence(pool);
    const persisted = await repo.readIntent(worker,'order',started.id);
    expect(persisted.intent).toMatchObject({scope:'cancel',mutates:true,order_version_id:'A',reservation_version_id:'A',
      status,revision:token.revision,fence:token.fence,operation_key:'intent-key/cancel-A'});
    const before = await repo.readOrder(owner,'order');
    const versions = (await pool.query('SELECT * FROM order_versions ORDER BY id')).rows;
    const reservations = (await pool.query('SELECT * FROM reservations ORDER BY order_version_id')).rows;
    const consents = (await pool.query('SELECT * FROM consents ORDER BY order_version_id')).rows;
    await expect(repo.beginAttempt(owner,'order',begin('attempt-B','B','3'))).rejects.toMatchObject({code:'state_conflict'});
    expect((await repo.beginAttempt(owner,'independent',begin('attempt-C','C'))).inserted).toBe(true);
    // A late cancellation response cannot be applied as a current-version result.
    const result = {external_order_id:version('A').externalOrderId,canceled:true,reservation_status:'released'};
    await expect(repo.finishIntent(worker,'order',token,'completed',result)).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.beginAttempt(owner,'order',begin('attempt-B','B','3'))).rejects.toMatchObject({code:'state_conflict'});
    expect((await repo.readIntent(worker,'order',started.id)).intent.status).toBe(status);
    const recovered = {id:persisted.intent.id,revision:persisted.intent.revision,fence:persisted.intent.fence};
    const terminal = status === 'unknown' ? 'failed' as const : 'completed' as const;
    const resolution = terminal === 'completed' ? result : {external_order_id:version('A').externalOrderId,verified_final_failure:true};
    const closed = await repo.reconcileIntent(worker,'order',recovered,{
      status:terminal,evidenceRef:'verified/cancel-A/server-read',result:resolution,
    });
    expect(closed).toMatchObject({status:terminal,revision:token.revision,fence:(BigInt(token.fence)+1n).toString(),
      result:{evidence_ref:'verified/cancel-A/server-read',result:resolution}});
    expect(await repo.readOrder(owner,'order')).toEqual(before);
    expect((await pool.query('SELECT * FROM order_versions ORDER BY id')).rows).toEqual(versions);
    expect((await pool.query('SELECT * FROM reservations ORDER BY order_version_id')).rows).toEqual(reservations);
    expect((await pool.query('SELECT * FROM consents ORDER BY order_version_id')).rows).toEqual(consents);
    expect((await pool.query('SELECT logical_order_id FROM payment_attempts')).rows).toEqual([{logical_order_id:'independent'}]);
    expect((await pool.query('SELECT count(*) FROM outbox')).rows[0].count).toBe('0');
    // A fresh checked snapshot can now begin; recovery itself authorized no send.
    expect((await repo.beginAttempt(owner,'order',begin('attempt-B','B','3'))).attempt).toMatchObject({status:'created',order_version_id:'B'});
  });

  it('rechecks all current guards after verified closure of an old cancel intent', async () => {
    await prepared();
    const {intent: started} = await repo.prepareIntent(owner,'order',{...intent('cancel-A'),tool:'cancel_order',scope:'cancel'});
    await repo.saveVersion(owner,'order','2',version('B'));
    await repo.reconcileIntent(worker,'order',{id:started.id,revision:started.revision,fence:started.fence},
      {status:'completed',evidenceRef:'verified/cancel-A',result:{canceled:true,reservation_status:'released'}});
    const input = begin('attempt-B','B','3');
    await expect(repo.beginAttempt({...owner,principalId:'other'},'order',input)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.beginAttempt(owner,'order',input)).rejects.toMatchObject({code:'confirmation_required'});
    await repo.confirmVersion(owner,'order','3','B','fingerprint/B');
    await expect(repo.beginAttempt(owner,'order',{...input,revision:'2'})).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.beginAttempt(owner,'order',begin('attempt-A','A','3'))).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.beginAttempt(owner,'order',{...input,fingerprint:'old snapshot'})).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.beginAttempt(owner,'order',{...input,total:money('999')})).rejects.toMatchObject({code:'stale_version'});
    await pool.query("UPDATE reservations SET expires_at='2000-01-01' WHERE order_version_id='B'");
    await expect(repo.beginAttempt(owner,'order',input)).rejects.toMatchObject({code:'reservation_invalid'});
    await pool.query("UPDATE reservations SET expires_at='2100-01-01' WHERE order_version_id='B'");
    const {intent: next} = await repo.prepareIntent(owner,'order',{
      ...intent('reprepare-B','3'),versionId:'B',reservationVersionId:'B',
    });
    await expect(repo.beginAttempt(owner,'order',{...input,revision:'4'})).rejects.toMatchObject({code:'state_conflict'});
    expect((await pool.query('SELECT count(*) FROM payment_attempts')).rows[0].count).toBe('0');
    expect((await pool.query('SELECT count(*) FROM reconciliation_jobs')).rows[0].count).toBe('0');
    await repo.finishIntent(worker,'order',{id:next.id,revision:next.revision,fence:next.fence},'completed',{});
    expect((await repo.beginAttempt(owner,'order',{...input,revision:'4'})).inserted).toBe(true);
    await expect(repo.beginAttempt(owner,'order',begin('second-B','B','4'))).rejects.toMatchObject({code:'state_conflict'});
    expect((await pool.query('SELECT id,order_version_id FROM payment_attempts')).rows).toEqual([{id:'attempt-B',order_version_id:'B'}]);
  });

  it.each(['cancel','payment'] as const)('serializes competing cancel/payment replicas when %s obtains the logical-order lock first', async first => {
    await prepared(); await prepared('independent','C');
    const cancelPool = new pg.Pool({connectionString,options:`-c search_path=${schema} -c statement_timeout=8000`,max:1});
    const paymentPool = new pg.Pool({connectionString,options:`-c search_path=${schema} -c statement_timeout=8000`,max:1});
    const gate = await pool.connect();
    try {
      const cancelPid = (await cancelPool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const paymentPid = (await paymentPool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const cancel = () => new PostgresPersistence(cancelPool).prepareIntent(owner,'order',{
        ...intent('cancel-A'),tool:'cancel_order',scope:'cancel',
      }).then(() => 'committed', (error: {code: string}) => error.code);
      const payment = () => new PostgresPersistence(paymentPool).beginAttempt(owner,'order',begin('attempt-A'))
        .then(() => 'committed', (error: {code: string}) => error.code);
      const waiting = async (pid: number) => {
        await expect.poll(async () => (await admin.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[pid])).rows[0]?.wait_event_type,
          {timeout:5000}).toBe('Lock');
      };
      await gate.query('BEGIN');
      await gate.query("SELECT id FROM logical_orders WHERE id='order' FOR UPDATE");
      const firstResult = first === 'cancel' ? cancel() : payment();
      await waiting(first === 'cancel' ? cancelPid : paymentPid);
      const secondResult = first === 'cancel' ? payment() : cancel();
      await waiting(first === 'cancel' ? paymentPid : cancelPid);
      // A locked order and two waiting replicas cannot block an independent order.
      expect((await repo.beginAttempt(owner,'independent',begin('attempt-C','C'))).inserted).toBe(true);
      await gate.query('COMMIT');
      expect(await firstResult).toBe('committed');
      expect(await secondResult).toBe(first === 'cancel' ? 'stale_version' : 'state_conflict');
      if (first === 'cancel') {
        await expect(repo.beginAttempt(owner,'order',begin('attempt-A','A','2'))).rejects.toMatchObject({code:'state_conflict'});
        expect((await pool.query("SELECT scope,status FROM operation_intents WHERE logical_order_id='order'")).rows).toEqual([{scope:'cancel',status:'prepared'}]);
        expect((await pool.query("SELECT count(*) FROM payment_attempts WHERE logical_order_id='order'")).rows[0].count).toBe('0');
      } else {
        expect((await pool.query("SELECT count(*) FROM operation_intents WHERE logical_order_id='order'")).rows[0].count).toBe('0');
        expect((await pool.query("SELECT id,status FROM payment_attempts WHERE logical_order_id='order'")).rows).toEqual([{id:'attempt-A',status:'created'}]);
        expect((await repo.readOrder(owner,'order')).revision).toBe('1');
      }
    } finally {
      await gate.query('ROLLBACK'); gate.release();
      await Promise.all([cancelPool.end(),paymentPool.end()]);
    }
  });

  it.each([
    {scope:'reprepare',mutates:true}, {scope:'cancel',mutates:false},
  ] as const)('does not make a $scope intent with mutates=$mutates an unrelated-version barrier', async effect => {
    await prepared();
    await repo.prepareIntent(owner,'order',{...intent('version-A'),...effect});
    await repo.saveVersion(owner,'order','2',version('B'));
    await repo.confirmVersion(owner,'order','3','B','fingerprint/B');
    expect((await repo.beginAttempt(owner,'order',begin('attempt-B','B','3'))).inserted).toBe(true);
    expect((await repo.readIntent(worker,'order','version-A')).intent.status).toBe('prepared');
  });

  it('scopes verified intent recovery and fences competing reconcilers and obsolete tokens', async () => {
    await prepared(); await prepared('other-order','X');
    const { intent: started } = await repo.prepareIntent(owner,'order',intent('original'));
    const obsolete = {id:started.id,revision:started.revision,fence:started.fence};
    const claimed = await repo.fenceIntent(worker,'order',obsolete);
    const token = {...obsolete,fence:claimed.fence};
    await repo.saveVersion(owner,'order','2',version('B'));
    const before = await repo.readOrder(owner,'order');
    const verified: VerifiedIntentResolution = {status:'completed',evidenceRef:'verified/original',result:{external_order_id:' 000/A '}};
    await expect(repo.readIntent({...owner,principalId:'other'},'order',started.id)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.readIntent({...worker,storeId:'other-store'},'order',started.id)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.readIntent(worker,'other-order',started.id)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.readIntent(worker,'order','missing')).rejects.toMatchObject({code:'not_found'});
    expect((await repo.readIntent(owner,'order',started.id)).intent).toEqual(claimed);
    await expect(repo.reconcileIntent(owner as unknown as ServiceContext,'order',token,verified)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.reconcileIntent({...worker,storeId:'other-store'},'order',token,verified)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.reconcileIntent(worker,'other-order',token,verified)).rejects.toMatchObject({code:'not_found'});
    await expect(repo.reconcileIntent(worker,'order',obsolete,verified)).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.reconcileIntent(worker,'order',{...token,revision:'3'},verified)).rejects.toMatchObject({code:'stale_version'});
    await expect(repo.reconcileIntent(worker,'order',token,{...verified,evidenceRef:''})).rejects.toMatchObject({code:'state_conflict'});
    await expect(repo.reconcileIntent(worker,'order',token,{...verified,status:'unknown' as 'completed'})).rejects.toMatchObject({code:'state_conflict'});
    expect((await pool.query("SELECT status,fence,result FROM operation_intents WHERE id='original'")).rows[0]).toEqual({status:'processing',fence:'2',result:null});

    const otherReplica = new PostgresPersistence(pool);
    const outcomes = await Promise.allSettled([
      repo.reconcileIntent(worker,'order',token,verified),
      otherReplica.reconcileIntent(worker,'order',token,verified),
    ]);
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.status === 'rejected')).toEqual([
      expect.objectContaining({reason:expect.objectContaining({code:'stale_version'})}),
    ]);
    expect((await pool.query("SELECT status,fence,revision,result FROM operation_intents WHERE id='original'")).rows[0]).toEqual({
      status:'completed',fence:'3',revision:'2',result:{evidence_ref:'verified/original',result:verified.result},
    });
    expect(await repo.readOrder(owner,'order')).toEqual(before);
    await expect(repo.finishIntent(worker,'order',token,'unknown',{})).rejects.toMatchObject({code:'stale_version'});
  });

  it('rolls back reconciled steps and intent closure together if an immutable binding conflicts', async () => {
    await prepared();
    const {intent: started} = await repo.prepareIntent(owner,'order',intent('original'));
    const token = {id:started.id,revision:started.revision,fence:started.fence};
    const step = {id:'step',stepId:'POST-1',derivedKey:'original-key',argsFingerprint:'original-args',status:'prepared' as const,result:null};
    await repo.saveStep(owner,'order',token,step);
    await repo.saveVersion(owner,'order','2',version('B'));
    const resolution: VerifiedIntentResolution = {status:'completed',evidenceRef:'verified/original',result:{external_order_id:' 000/A '},steps:[
      {...step,status:'completed',result:{external_order_id:' 000/A '}},
      {...step,status:'completed',argsFingerprint:'changed',result:{}},
    ]};
    await expect(repo.reconcileIntent(worker,'order',token,resolution)).rejects.toMatchObject({code:'idempotency_conflict'});
    expect((await pool.query('SELECT status,result FROM operation_steps')).rows).toEqual([{status:'prepared',result:null}]);
    expect((await pool.query('SELECT status,revision,fence,result FROM operation_intents')).rows).toEqual([{status:'prepared',revision:'2',fence:'1',result:null}]);
    await expect(repo.reconcileIntent(worker,'order',token,{...resolution,steps:[{...step,status:'unknown' as 'completed'}]})).rejects.toMatchObject({code:'state_conflict'});
    await repo.reconcileIntent(worker,'order',token,{...resolution,steps:resolution.steps!.slice(0,1)});
    expect((await pool.query('SELECT status,result FROM operation_steps')).rows[0]).toEqual({status:'completed',result:{external_order_id:' 000/A '}});
  });

  it('keeps current B, settles late success A and emits only the immutable A event', async () => {
    await prepared(); await repo.beginAttempt(owner,'order',begin('attempt'));
    await pool.query("UPDATE payment_attempts SET status='unknown' WHERE id='attempt'");
    await repo.saveVersion(owner,'order','1',version('B'));
    await repo.confirmVersion(owner,'order','2','B','fingerprint/B');
    await expect(repo.beginAttempt(owner,'order',begin('attempt-B','B','2'))).rejects.toMatchObject({ code:'state_conflict' });
    const success = {attemptId:'attempt', providerPaymentId:' PAY/0001 ',correlation:'correlation/attempt',amount:money('1000'),evidenceRef:'verified/read'};
    await expect(repo.applyVerifiedSuccess(worker,'order',{ ...success, correlation:'forged' })).rejects.toMatchObject({code:'state_conflict'});
    await expect(repo.applyVerifiedSuccess(worker,'order',{ ...success, amount:money('999') })).rejects.toMatchObject({code:'state_conflict'});
    await Promise.all([repo.applyVerifiedSuccess(worker,'order',success),repo.applyVerifiedSuccess(worker,'order',success)]);
    expect(await repo.readOrder(owner,'order')).toMatchObject({current_version_id:'B',paid_version_id:'A',status:'paid_pending_business'});
    const events = (await pool.query('SELECT * FROM outbox')).rows;
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({logical_order_id:'order',local_order_id:'order',order_version_id:'A',external_order_id:' 000/A ',payment_id:' PAY/0001 ',amount:money('1000')});
    expect((await pool.query('SELECT status,operation_key,expected_minor FROM payment_attempts')).rows).toEqual([{status:'succeeded',operation_key:'key/attempt',expected_minor:'1000'}]);
    await expect(pool.query("UPDATE payment_attempts SET status='canceled' WHERE id='attempt'")).rejects.toMatchObject({code:'23514'});
    await expect(pool.query("UPDATE order_versions SET external_order_id='changed' WHERE id='A'")).rejects.toMatchObject({code:'23514'});
  });

  it('rolls back success + paid_version + event together on a write failure and denies incomplete direct commits', async () => {
    await prepared(); await repo.beginAttempt(owner,'order',begin('attempt'));
    await pool.query(`CREATE FUNCTION injected_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER injected BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION injected_failure()`);
    const success = {attemptId:'attempt',providerPaymentId:'pay',correlation:'correlation/attempt',amount:money('1000'),evidenceRef:'verified'};
    await expect(repo.applyVerifiedSuccess(worker,'order',success)).rejects.toThrow('injected');
    expect((await pool.query('SELECT status FROM payment_attempts')).rows[0].status).toBe('created');
    expect(await repo.readOrder(owner,'order')).toMatchObject({paid_version_id:null,status:'awaiting_payment'});
    expect((await pool.query('SELECT count(*) FROM outbox')).rows[0].count).toBe('0');
    await pool.query('DROP TRIGGER injected ON outbox');
    await expect(transaction(pool, async client => {
      await client.query("UPDATE payment_attempts SET status='succeeded',provider_payment_id='pay',evidence_ref='verified' WHERE id='attempt'");
      await client.query("UPDATE logical_orders SET paid_version_id='A',status='paid_pending_business' WHERE id='order'");
    })).rejects.toMatchObject({code:'state_conflict'});
    expect((await pool.query('SELECT status FROM payment_attempts')).rows[0].status).toBe('created');
    await repo.applyVerifiedSuccess(worker,'order',success);
    expect((await pool.query('SELECT count(*) FROM outbox')).rows[0].count).toBe('1');
  });

  it('serializes refund cap races, preserves success/barrier after full refund and deduplicates provider IDs', async () => {
    await successful();
    const refund = (id:string,minor:string) => ({id,attemptId:'attempt',providerRefundId:`REF/${id}`,amount:money(minor),status:'succeeded' as const,evidenceRef:'verified/refund'});
    const results = await Promise.allSettled([repo.applyVerifiedRefund(worker,'order',refund('R1','600')), repo.applyVerifiedRefund(worker,'order',refund('R2','600'))]);
    expect(results.filter(r => r.status==='fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status==='rejected')).toHaveLength(1);
    expect((await pool.query("SELECT sum(amount_minor) AS total FROM refunds WHERE status='succeeded'")).rows[0].total).toBe('600');
    const winner = (await pool.query('SELECT id FROM refunds')).rows[0].id;
    await repo.applyVerifiedRefund(worker,'order',refund(winner,'600'));
    await expect(repo.applyVerifiedRefund(worker,'order',refund(winner,'601'))).rejects.toMatchObject({code:'idempotency_conflict'});
    await repo.applyVerifiedRefund(worker,'order',refund('rest','400'));
    await expect(repo.beginAttempt(owner,'order',begin('again'))).rejects.toMatchObject({code:'state_conflict'});
    expect((await pool.query("SELECT count(*) FROM outbox WHERE type='refund.succeeded'")).rows[0].count).toBe('2');
    expect((await pool.query('SELECT status FROM payment_attempts')).rows[0].status).toBe('succeeded');
    await expect(repo.applyVerifiedRefund(worker,'order',{...refund('bad-currency','1'),amount:{minor:'1',currency:'USD'}})).rejects.toMatchObject({code:'currency_mismatch'});
    await expect(repo.applyVerifiedRefund(worker,'order',{...refund('stale','600'),providerRefundId:`REF/${winner}`,status:'canceled'})).rejects.toMatchObject({code:'state_conflict'});
  });

  it.each([
    { label: 'a known provider time', providerOccurredAt: new Date('2026-01-03T06:04:05.123+03:00') },
    { label: 'no provider time', providerOccurredAt: undefined },
  ])('settles a pending refund with $label and keeps its outbox event stable on replay', async ({ providerOccurredAt }) => {
    await successful();
    const refund = {
      id: 'timed-refund', attemptId: 'attempt', providerRefundId: 'REF/timed',
      amount: money('300'), evidenceRef: 'verified/refund',
    };
    await repo.applyVerifiedRefund(worker, 'order', { ...refund, status: 'pending', providerOccurredAt });
    expect((await pool.query("SELECT event_id FROM outbox WHERE type='refund.succeeded'")).rows).toEqual([]);

    const settled = { ...refund, status: 'succeeded' as const };
    await repo.applyVerifiedRefund(worker, 'order', settled);
    const refundRow = await pool.query('SELECT status,provider_occurred_at FROM refunds WHERE id=$1', [refund.id]);
    expect(refundRow.rows).toEqual([{ status: 'succeeded', provider_occurred_at: providerOccurredAt ?? null }]);

    const eventQuery = "SELECT event_id,payload,payload_hash FROM outbox WHERE type='refund.succeeded'";
    const { rows } = await pool.query(eventQuery);
    expect(rows).toHaveLength(1);
    const [{ payload, payload_hash: payloadHash }] = rows;
    if (providerOccurredAt) {
      expect(payload.occurred_at).toBe('2026-01-03T03:04:05.123Z');
    } else {
      expect(payload).not.toHaveProperty('occurred_at');
    }
    expect(payloadHash).toBe(fingerprint(payload));

    await repo.applyVerifiedRefund(worker, 'order', { ...settled, providerOccurredAt: new Date('2026-01-04T00:00:00Z') });
    expect((await pool.query(eventQuery)).rows).toEqual(rows);
    expect((await pool.query('SELECT status,provider_occurred_at FROM refunds WHERE id=$1', [refund.id])).rows).toEqual(refundRow.rows);
  });

  it('keeps finances and unfinished jobs through credential/dialogue cleanup and pool restart', async () => {
    await successful();
    await pool.query(`INSERT INTO guest_sessions(id,store_id,principal_id,credential_hash,expires_at) VALUES ('session','store','guest','hash-only','2100-01-01');
      INSERT INTO mcp_credentials(id,store_id,principal_id,guest_session_id,credential_hash,scope,expires_at) VALUES ('machine','store','guest','session','machine-hash',ARRAY['store:tools'],'2100-01-01');
      INSERT INTO agent_usage(guest_session_id,cost_currency) VALUES ('session','USD');
      INSERT INTO messages(id,conversation_id,role,content) VALUES ('message','conversation','user','"synthetic"')`);
    const before = (await pool.query('SELECT event_id,payload,payload_hash FROM outbox')).rows;
    await pool.query("DELETE FROM guest_sessions WHERE id='session'; DELETE FROM conversations WHERE id='conversation'");
    await pool.end();
    pool = new pg.Pool({connectionString,options:`-c search_path=${schema}`}); repo = new PostgresPersistence(pool);
    expect((await pool.query('SELECT event_id,payload,payload_hash FROM outbox')).rows).toEqual(before);
    expect(await repo.readOrder(owner,'order')).toMatchObject({conversation_id:null,paid_version_id:'A'});
    expect((await pool.query('SELECT count(*) FROM reconciliation_jobs')).rows[0].count).toBe('1');
    expect((await pool.query('SELECT count(*) FROM messages')).rows[0].count).toBe('0');
    expect((await pool.query('SELECT count(*) FROM mcp_credentials')).rows[0].count).toBe('0');
    expect((await pool.query('SELECT count(*) FROM payment_attempts')).rows[0].count).toBe('1');
  });

  it('uses SKIP LOCKED leases, recovers expired work and rejects stale delivery tokens', async () => {
    await successful(); await successful('order-2','attempt-2','X');
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN'); await lock.query("SELECT id FROM logical_orders WHERE id='order' FOR UPDATE");
      const leases = await repo.claim(worker,'outbox',10,60000);
      expect(leases).toHaveLength(1); expect(leases[0].logicalOrderId).toBe('order-2');
      await lock.query('COMMIT');
      const [old] = await repo.claim(worker,'outbox',10,60000);
      expect(old.logicalOrderId).toBe('order');
      await pool.query("UPDATE outbox SET lease_until='2000-01-01' WHERE event_id=$1",[old.id]);
      await expect(repo.acknowledge(worker,old,{event_id:old.id,result:'processed',fulfillment_outcome:'fulfilled',reservation_status:'committed'})).rejects.toMatchObject({code:'state_conflict'});
      const [fresh] = await repo.claim(worker,'outbox',10,60000);
      expect(fresh.id).toBe(old.id); expect(BigInt(fresh.leaseToken)).toBe(BigInt(old.leaseToken)+1n);
      const ack = {event_id:fresh.id,result:'already_processed' as const,fulfillment_outcome:'fulfilled' as const,reservation_status:'committed' as const};
      await expect(repo.acknowledge(worker,old,ack)).rejects.toMatchObject({code:'state_conflict'});
      await expect(repo.acknowledge(worker,fresh,{...ack,event_id:'foreign'})).rejects.toMatchObject({code:'state_conflict'});
      await repo.acknowledge(worker,fresh,ack);
      expect(await repo.readOrder(owner,'order')).toMatchObject({status:'paid_confirmed',paid_version_id:'A'});
      expect((await pool.query("SELECT status FROM reservations WHERE order_version_id='A'")).rows[0].status).toBe('committed');
      expect((await pool.query('SELECT status,ack FROM outbox WHERE event_id=$1',[fresh.id])).rows[0]).toEqual({status:'delivered',ack});
      await expect(repo.retry(worker,'outbox',old,new Date(),'timeout')).rejects.toMatchObject({code:'state_conflict'});
    } finally { await lock.query('ROLLBACK'); lock.release(); }
  });

  it.each(['released','expired'] as const)('separates retryable outage, malformed ack, terminal refusal (%s) and refund-only delivery', async refusalStatus => {
    await successful();
    const [lease] = await repo.claim(worker,'outbox',1,60000);
    await repo.retry(worker,'outbox',lease,new Date('2000-01-01'),'upstream_timeout');
    expect(await repo.readOrder(owner,'order')).toMatchObject({status:'paid_pending_business'});
    const [retry] = await repo.claim(worker,'outbox',1,60000);
    expect(retry.id).toBe(lease.id); expect(retry.payload).toEqual(lease.payload);
    await expect(repo.acknowledge(worker,retry,{event_id:retry.id,result:'processed'})).rejects.toMatchObject({code:'state_conflict'});
    await expect(repo.acknowledge(worker,retry,{event_id:retry.id,result:'processed',fulfillment_outcome:'fulfilled',reservation_status:'released'})).rejects.toMatchObject({code:'state_conflict'});
    await expect(repo.acknowledge(worker,retry,{event_id:retry.id,result:'processed',fulfillment_outcome:'cannot_fulfill',reservation_status:refusalStatus})).rejects.toMatchObject({code:'state_conflict'});
    const refusal = {event_id:retry.id,result:'processed' as const,fulfillment_outcome:'cannot_fulfill' as const,reservation_status:refusalStatus,reason:'Store explicitly cannot fulfill the original reserve'};
    await repo.acknowledge(worker,retry,refusal);
    expect(await repo.readOrder(owner,'order')).toMatchObject({status:'requires_review',paid_version_id:'A'});
    expect((await pool.query('SELECT status FROM payment_attempts')).rows[0].status).toBe('succeeded');
    await repo.applyVerifiedRefund(worker,'order',{id:'refund',attemptId:'attempt',providerRefundId:'external-refund',amount:money('300'),status:'succeeded',evidenceRef:'verified/refund'});
    const [refundLease] = await repo.claim(worker,'outbox',10,60000);
    expect(refundLease.type).toBe('refund.succeeded');
    await expect(repo.acknowledge(worker,refundLease,{...refusal,event_id:refundLease.id})).rejects.toMatchObject({code:'state_conflict'});
    await repo.acknowledge(worker,refundLease,{event_id:refundLease.id,result:'already_processed'});
    expect(await repo.readOrder(owner,'order')).toMatchObject({status:'requires_review'});
    expect((await pool.query('SELECT status FROM reservations')).rows[0].status).toBe(refusalStatus);
    expect(await repo.claim(worker,'outbox',10,60000)).toEqual([]);
    const [job] = await repo.claim(worker,'reconciliation_jobs',1,60000);
    expect(job.payload).toEqual({attemptId:'attempt',refundId:null,kind:'payment'});
    await repo.finishReconciliation(worker,job,{verified:true});
    expect((await pool.query('SELECT status,result FROM reconciliation_jobs WHERE id=$1',[job.id])).rows[0]).toEqual({status:'delivered',result:{verified:true}});
  });


  it('retries a failed database handshake before acquiring the real PostgreSQL migration lock', async () => {
    const target = new URL(connectionString);
    let connections = 0;
    const sockets = new Set<Socket>();
    const proxy = createServer(socket => {
      sockets.add(socket); socket.once('close', () => sockets.delete(socket));
      if (++connections === 1) { socket.destroy(); return; } // deliberate transient readiness fault
      const upstream = createConnection({host:target.hostname,port:Number(target.port || 5432)});
      sockets.add(upstream); upstream.once('close', () => sockets.delete(upstream));
      socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy());
      socket.pipe(upstream); upstream.pipe(socket);
    });
    await new Promise<void>(resolve => proxy.listen(0,'127.0.0.1',resolve));
    const forwarded = new URL(connectionString);
    forwarded.hostname = '127.0.0.1'; forwarded.port = String((proxy.address() as AddressInfo).port);
    try {
      await runMigrations({connectionString:forwarded.href,schema,timeoutMs:5000,retryMs:1});
      expect(connections).toBeGreaterThanOrEqual(2);
      expect((await pool.query('SELECT count(*) FROM schema_migrations')).rows[0].count).toBe('5');
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve,reject) => proxy.close(error => error ? reject(error) : resolve()));
    }
  });

  it('rolls back failed migration DDL/markers and releases the advisory lock', async () => {
    for (let attempt=0;attempt<2;attempt++) {
      await expect(runMigrations({connectionString,schema,directory:new URL('./fixtures/failing/',import.meta.url)})).rejects.toMatchObject({code:'22012'});
      expect((await pool.query("SELECT to_regclass('must_roll_back') AS table_name")).rows[0].table_name).toBeNull();
      expect((await pool.query("SELECT count(*) FROM schema_migrations WHERE name='9999_injected_failure.sql'")).rows[0].count).toBe('0');
    }
    await runMigrations({connectionString,schema});
  });

  it.each(['pending','unknown'] as const)('retains the %s barrier until verified cancellation/failure and full revalidation', async status => {
    await prepared(); await repo.beginAttempt(owner,'order',begin('attempt'));
    await pool.query('UPDATE payment_attempts SET status=$1 WHERE id=$2',[status,'attempt']);
    await repo.saveVersion(owner,'order','1',version('B'));
    await repo.confirmVersion(owner,'order','2','B','fingerprint/B');
    await expect(repo.beginAttempt(owner,'order',begin('B-attempt','B','2'))).rejects.toMatchObject({code:'state_conflict'});
    await expect(pool.query("UPDATE payment_attempts SET status='failed_to_create' WHERE id='attempt'")).rejects.toMatchObject({code:'23514'});
    await pool.query("UPDATE payment_attempts SET status='canceled',evidence_ref='verified/provider-canceled' WHERE id='attempt'");
    await expect(repo.beginAttempt(owner,'order',{...begin('B-attempt','B','2'),fingerprint:'stale'})).rejects.toMatchObject({code:'stale_version'});
    expect((await repo.beginAttempt(owner,'order',begin('B-attempt','B','2'))).inserted).toBe(true);
    await pool.query("UPDATE payment_attempts SET status='failed_to_create',evidence_ref='verified/not-created' WHERE id='B-attempt'");
    expect((await repo.beginAttempt(owner,'order',begin('next-attempt','B','2'))).inserted).toBe(true);
    expect((await pool.query('SELECT status FROM payment_attempts ORDER BY created_at,id')).rows.map(r=>r.status)).toEqual(['canceled','failed_to_create','created']);
  });

  it('enforces unique provider/event/scoped keys and immutable fingerprints in PostgreSQL', async () => {
    await successful(); await prepared('second','B');
    await repo.beginAttempt(owner,'second',begin('second-attempt','B'));
    await expect(repo.applyVerifiedSuccess(worker,'second',{attemptId:'second-attempt',providerPaymentId:' 000/pay/attempt ',correlation:'correlation/second-attempt',amount:money('1000'),evidenceRef:'verified'})).rejects.toMatchObject({code:'idempotency_conflict'});
    expect((await repo.readOrder(owner,'second')).paid_version_id).toBeNull();
    expect((await pool.query("SELECT status FROM payment_attempts WHERE id='second-attempt'")).rows[0].status).toBe('created');
    await expect(pool.query('INSERT INTO outbox SELECT * FROM outbox')).rejects.toMatchObject({code:'23505'});
    await expect(pool.query("UPDATE payment_attempts SET args_fingerprint='changed' WHERE id='attempt'")).rejects.toMatchObject({code:'23514'});
    await expect(pool.query("UPDATE integration_versions SET plan='{}',plan_digest='different'")).rejects.toMatchObject({code:'23514'});
    await expect(repo.beginAttempt(owner,'second',{...begin('different','B'),operationKey:'key/attempt'})).rejects.toMatchObject({code:'idempotency_conflict'});
    await prepared('third','C');
    const {intent: first} = await repo.prepareIntent(owner,'third',{...intent('scoped'),versionId:'C',reservationVersionId:'C'});
    await expect(pool.query("UPDATE operation_intents SET args_fingerprint='changed' WHERE id=$1",[first.id])).rejects.toMatchObject({code:'23514'});
    await expect(repo.prepareIntent(owner,'third',{...intent('scoped'),versionId:'C',reservationVersionId:'C',mutates:false})).rejects.toMatchObject({code:'idempotency_conflict'});
    await expect(repo.prepareIntent(owner,'second',{...intent('scoped'),versionId:'B',reservationVersionId:'B'})).rejects.toMatchObject({code:'idempotency_conflict'});
    await repo.applyVerifiedRefund(worker,'order',{id:'R',attemptId:'attempt',providerRefundId:'opaque-refund',amount:money('100'),status:'succeeded',evidenceRef:'verified'});
    await expect(pool.query("INSERT INTO refunds(id,logical_order_id,payment_attempt_id,store_id,provider,provider_refund_id,amount_minor,currency,status,evidence_ref) VALUES ('duplicate','order','attempt','store','verified-test-provider','opaque-refund',100,'RUB','pending','verified')")).rejects.toMatchObject({code:'23505'});
  });

  it('does not count pending/canceled refunds toward captured funds and schedules durable refund jobs', async () => {
    await successful();
    const refund = (id:string,status:'pending'|'canceled'|'succeeded') => ({id,attemptId:'attempt',providerRefundId:id,amount:money('1000'),status,evidenceRef:'verified'});
    await repo.applyVerifiedRefund(worker,'order',refund('pending','pending'));
    await repo.applyVerifiedRefund(worker,'order',refund('canceled','canceled'));
    await repo.applyVerifiedRefund(worker,'order',refund('full','succeeded'));
    expect((await pool.query("SELECT sum(amount_minor) AS total FROM refunds WHERE status='succeeded'")).rows[0].total).toBe('1000');
    expect((await pool.query("SELECT refund_id FROM reconciliation_jobs WHERE kind='refund' ORDER BY refund_id")).rows.map(r=>r.refund_id)).toEqual(['canceled','full','pending']);
    expect((await pool.query("SELECT count(*) FROM outbox WHERE type='refund.succeeded'")).rows[0].count).toBe('1');
    await expect(repo.applyVerifiedRefund(worker,'order',refund('pending','succeeded'))).rejects.toMatchObject({code:'state_conflict'});
    expect((await pool.query("SELECT status FROM refunds WHERE id='pending'")).rows[0].status).toBe('pending');
  });

  it('guards lower-level SQL callers and rolls back arbitrary SQL-only guard failures', async () => {
    await prepared();
    await expect(withLogicalOrder(pool,owner,'order',async client => {
      await client.query("UPDATE logical_orders SET revision=revision+1 WHERE id='order'"); throw new Error('abort');
    })).rejects.toThrow('abort');
    expect((await repo.readOrder(owner,'order')).revision).toBe('1');
    await expect(pool.query("UPDATE consents SET fingerprint='changed'")).rejects.toMatchObject({code:'23514'});
    // Change the JSON line only during INSERT, bypassing the domain parser deliberately.
    await expect(pool.query(`INSERT INTO order_versions(id,logical_order_id,store_id,external_order_id,integration_version_id,lines,fulfillment,total_minor,currency,reservation_id,reservation_expires_at,fingerprint)
      SELECT 'invalid',logical_order_id,store_id,external_order_id,integration_version_id,jsonb_set(lines,'{0,line_total,minor}','"999"'),fulfillment,total_minor,currency,reservation_id,reservation_expires_at,fingerprint FROM order_versions WHERE id='A'`)).rejects.toMatchObject({code:'23514'});
    expect(retryDelayMs(1000,100,10000,()=>0.5)).toBe(7500);
    expect(retryDelayMs(0,100,10000,()=>0)).toBe(50);
  });
});
