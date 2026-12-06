// Initialize the public executor entrypoint before its cyclic service exports.
import '../executor/index.js';
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { installSecurity, sendSecurityError, type SecurityOptions } from '../../platform/security/runtime.js';
import { unauthorized } from '../../platform/security/primitives.js';
import { buyerTools, executionError, type BuyerTool } from '../executor/service.js';
import { ExecutorError } from '../executor/errors.js';
import { compile, validateInput } from '../executor/runtime.js';

const schema = JSON.parse(readFileSync(new URL('../../../../contracts/store-tools.schema.json', import.meta.url), 'utf8'));
const pairs = ['Search', 'Product', 'Prepare', 'Order', 'Cancel'];
export const storeToolDefinitions: Tool[] = buyerTools.map((name, i) => ({
  name,
  inputSchema: { ...schema.$defs[`${pairs[i]}Input`], $defs: schema.$defs },
  outputSchema: { ...schema.$defs[`${pairs[i]}Output`], $defs: schema.$defs },
}));
const outputs = new Map(storeToolDefinitions.map(tool => [tool.name, compile(tool.outputSchema!)]));

/** Official stateless Streamable HTTP. A fresh bearer check on every request
 * makes initialize/list/call subject to both session and credential revocation.
 */
export function createMcpModule(options: SecurityOptions = {}): ServerModule {
  return { name: 'mcp', async register(app, config) {
    const security = installSecurity(app, config, options);
    const handle = async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const header = request.headers.authorization;
        if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw unauthorized();
        request.securityIdentity = await security.repository.authenticate('machine', header.slice(7));
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) await security.limit(request);
      } catch (error) { return sendSecurityError(error, request, reply); }

      const sdk = new Server({ name: 'ukassa-store', version: '1.0.0' }, { capabilities: { tools: {} } });
      sdk.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: structuredClone(storeToolDefinitions) }));
      sdk.setRequestHandler(CallToolRequestSchema, async call => {
        try {
          if (!buyerTools.includes(call.params.name as BuyerTool)) throw new ExecutorError('unsupported_capability');
          const input = call.params.arguments ?? {};
          validateInput(call.params.name as BuyerTool, input);
          if (!app.hasDecorator('storeTools')) throw new ExecutorError('dependency_unavailable');
          const value = await app.storeTools.forMachine(request).execute(call.params.name as BuyerTool, input);
          if (!outputs.get(call.params.name)!(value)) throw new ExecutorError('upstream_invalid');
          const output = value as Record<string, unknown>;
          if (call.params.name === 'prepare_order' && (output.local_order_id !== output.logical_order_id
            || input.local_order_id !== undefined && output.local_order_id !== input.local_order_id)) throw new ExecutorError('upstream_invalid');
          return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(executionError(error, request.id).body) }] };
        }
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.raw.setHeader('cache-control', 'no-store');
      reply.hijack();
      reply.raw.once('close', () => { void sdk.close().catch(() => undefined); });
      await sdk.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
      return reply;
    };
    // Executor and integration already mount private /mcp handlers. An earlier
    // lifecycle phase selects this adapter without editing their owned files.
    // It uses the same security repository/limiter explicitly before any SDK I/O.
    app.addHook('preValidation', async (request, reply) => {
      if (request.url.split('?')[0] === '/mcp') return handle(request, reply);
    });
    if (!app.hasRoute({ method: 'POST', url: '/mcp' })) app.all('/mcp', handle);
  } };
}
export default createMcpModule();
