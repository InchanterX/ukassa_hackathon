import pg from 'pg';
import { expect, it } from 'vitest';
// @ts-expect-error Runtime JS helper has no declaration file.
import { configureConnectionURLs } from './connection-env.mjs';

it('round-trips Secret metacharacters through PostgreSQL and Redis URL parsing', () => {
  const characters = '%@:/#? &+"\\';
  const env: NodeJS.ProcessEnv = { PGHOST: 'db.external.test', PGPORT: '5433', PGUSER: 'user with /%', PGDATABASE: 'db with /%', PGPASSWORD: characters, REDIS_HOST: 'cache.external.test', REDIS_PORT: '6380', REDIS_PASSWORD: characters };
  configureConnectionURLs(env);
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  expect(client.user).toBe('user with /%');
  expect(client.database).toBe('db with /%');
  expect(client.password).toBe(characters);
  expect(client.host).toBe('db.external.test');
  expect(client.port).toBe(5433);
  const redis = new URL(env.REDIS_URL!);
  expect(decodeURIComponent(redis.password)).toBe(characters);
  expect(redis.hostname).toBe('cache.external.test');
  expect(redis.port).toBe('6380');
});

it('keeps explicitly supplied connection URLs authoritative', () => {
  const env = { DATABASE_URL: 'postgresql://database.test/store', REDIS_URL: 'redis://cache.test:6379', PGHOST: 'unused.test', REDIS_HOST: 'unused.test' };
  configureConnectionURLs(env);
  expect(env.DATABASE_URL).toBe('postgresql://database.test/store');
  expect(env.REDIS_URL).toBe('redis://cache.test:6379');
});

it('rejects database names the pg URL path cannot represent without changing them', () => {
  for (const database of ['db?other', 'db#other', '']) {
    expect(() => configureConnectionURLs({ PGHOST: 'database.test', PGDATABASE: database })).toThrow('Unsupported PostgreSQL database name');
  }
});
