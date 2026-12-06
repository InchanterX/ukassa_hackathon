import type { AppConfig } from './ports.js';
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.PORT ?? '8080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const publicOrigin = env.PUBLIC_ORIGIN ?? 'https://localhost';
  const url = new URL(publicOrigin);
  if (url.protocol !== 'https:' || url.origin !== publicOrigin) throw new Error('PUBLIC_ORIGIN must be an HTTPS origin');
  return { port, host: env.HOST ?? '0.0.0.0', publicOrigin, databaseUrl: env.DATABASE_URL, redisUrl: env.REDIS_URL };
}
