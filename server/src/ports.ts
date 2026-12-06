import type { FastifyInstance } from 'fastify';

/** Modules own their routes and health dependencies. Throw on invalid configuration. */
export interface ServerModule {
  name: string;
  register(app: FastifyInstance, config: AppConfig): Promise<void>;
  ready?(): Promise<void>;
}
export interface AppConfig { port: number; host: string; publicOrigin: string; databaseUrl?: string; redisUrl?: string }
