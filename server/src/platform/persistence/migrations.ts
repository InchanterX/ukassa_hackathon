import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

export const MIGRATION_LOCK = 1743394241; // shared with scaffold migrate.ts
export interface MigrationOptions {
  connectionString: string; directory?: URL; timeoutMs?: number; retryMs?: number;
  /** Test isolation / trusted deployment setting only. */
  schema?: string;
}
/** Wait for PostgreSQL, then serialize clean/upgrade/repeat runs across replicas.
 * No diagnostics include connection strings. Failed migrations roll back their marker.
 */
export async function runMigrations(options: MigrationOptions): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 60000);
  let client: pg.Client;
  for (;;) {
    client = new pg.Client({ connectionString: options.connectionString, connectionTimeoutMillis: 2000 });
    try { await client.connect(); break; }
    catch {
      await client.end().catch(() => undefined);
      if (Date.now() >= deadline) throw new Error('Database readiness deadline exceeded');
      await delay(Math.min(options.retryMs ?? 250, Math.max(1, deadline - Date.now())));
    }
  }
  try {
    if (options.schema) {
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(options.schema)) throw new TypeError('Invalid migration schema');
      await client.query(`SET search_path TO "${options.schema}"`);
    }
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const directory = options.directory ?? new URL('../../../db/migrations/', import.meta.url);
    const files = (await readdir(directory)).filter(f => /^\d+[-_][a-zA-Z0-9_-]+\.sql$/.test(f)).sort();
    for (const file of files) {
      if ((await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [file])).rowCount) continue;
      await client.query('BEGIN');
      try {
        await client.query(await readFile(new URL(file, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
    }
  } finally { await client.end(); } // session advisory lock is released even on failure
}
