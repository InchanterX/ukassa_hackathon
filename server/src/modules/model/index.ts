import pg from 'pg';
import type { ServerModule } from '../../ports.js';
import { installSecurity, type SecurityOptions } from '../../platform/security/runtime.js';
import { PostgresBudget } from './budget.js';
import { OpenAICompatibleClient } from './client.js';
import { loadModelConfig } from './config.js';
import { ModelService } from './service.js';
export { ModelService } from './service.js';
export type { ExecutionRequest, ExecutionResult, ExecutableTool, ToolContext, ToolOutcome } from './service.js';
export { ModelError } from './errors.js';
export type { StopReason } from './errors.js';
export { loadModelConfig } from './config.js';
export type { ModelConfig, ModelLimits } from './config.js';
export type { Message, ToolCall } from './messages.js';
export type { ToolDefinition } from './client.js';
declare module 'fastify' { interface FastifyInstance { model: ModelService } }
/** No browser/model-selected endpoint, credentials, principal or execution policy. */
export function createModelModule(options: SecurityOptions & { http?: typeof fetch } = {}): ServerModule {
  return {
    name: 'model',
    async register(app, config) {
      const security = installSecurity(app, config, options);
      const env = options.env ?? process.env;
      const modelConfig = loadModelConfig(env);
      const pool = options.pool ?? new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 2000, statement_timeout: 5000 });
      if (!options.pool) app.addHook('onClose', () => pool.end());
      const budgets = new PostgresBudget(pool, modelConfig);
      await budgets.install();
      app.decorate('model', new ModelService(modelConfig, new OpenAICompatibleClient(modelConfig, env, options.http), budgets, security.limiter));
    },
  };
}
export default createModelModule();
