// Assemble connection URLs at runtime: Secret passwords are never URL-interpolated.
import pg from 'pg';
import { configureConnectionURLs } from './connection-env.mjs';
const env = process.env;
configureConnectionURLs(env);
const mode = process.argv[2] ?? 'app';
if (!['app', 'migrate'].includes(mode)) throw new Error('Usage: runtime-env.mjs app|migrate');
if (mode === 'migrate') {
  const deadline = Date.now() + Number(env.MIGRATION_WAIT_SECONDS ?? 120) * 1000;
  for (;;) {
    const client = new pg.Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 2000 });
    try { await client.connect(); break; }
    catch { if (Date.now() >= deadline) throw new Error('Migration database wait expired'); }
    finally { await client.end().catch(() => {}); }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}
await import(new URL(`../../server/dist/${mode === 'migrate' ? 'migrate' : 'index'}.js`, import.meta.url));
