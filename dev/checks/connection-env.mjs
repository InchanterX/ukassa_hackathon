// Build connection strings from separate configuration and Secret environment.
// WHATWG URL setters preserve '%' literally, so encode userinfo explicitly.
export function configureConnectionURLs(env) {
  if (!env.DATABASE_URL && env.PGHOST) {
    const url = new URL('postgresql://localhost');
    url.hostname = env.PGHOST;
    url.port = env.PGPORT ?? '5432';
    url.username = encodeURIComponent(env.PGUSER ?? 'ukassa');
    url.password = encodeURIComponent(env.PGPASSWORD ?? '');
    const database = env.PGDATABASE ?? 'ukassa';
    if (!database || /[?#\r\n]/.test(database)) throw new Error('Unsupported PostgreSQL database name');
    // pg decodes the path with decodeURI, preserving encoded reserved characters.
    url.pathname = `/${encodeURI(database)}`;
    env.DATABASE_URL = url.href;
  }
  if (!env.REDIS_URL && env.REDIS_HOST) {
    const url = new URL('redis://localhost');
    url.hostname = env.REDIS_HOST;
    url.port = env.REDIS_PORT ?? '6379';
    url.password = encodeURIComponent(env.REDIS_PASSWORD ?? '');
    env.REDIS_URL = url.href;
  }
}
