/** Official transport carrying an explicitly synthetic internal payment schema. */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { visiblePayments } from './payment.js';
import { execute } from './engine.js';
import { Failure, state, type Data } from './state.js';
const tools = JSON.parse(readFileSync('dev/fixtures/openapi/payment-tools.json', 'utf8'));
export async function handleMcp(req: IncomingMessage, res: ServerResponse, body: Data) {
  const server = new Server({ name: 'synthetic-internal-payment-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const args = request.params.arguments ?? {};
    try {
      let result: Data;
      if (request.params.name === 'synthetic_create_payment') result = await execute('/payments', args, String(args.operation_key ?? ''));
      else if (request.params.name === 'synthetic_get_payment') {
        if (state.faults.outage) throw new Failure(503, 'synthetic_outage');
        const value = visiblePayments().find((p: any) => p.id === args.payment_id || (args.correlation && p.correlation === args.correlation));
        result = value ? structuredClone(value) as Data : { status: 'unresolved', complete: false };
      } else if (request.params.name === 'synthetic_list_refunds') {
        if (state.faults.outage) throw new Failure(503, 'synthetic_outage');
        result = { refunds: Object.values(state.refunds).filter((r: any) => r.payment_id === args.payment_id), complete: true };
      } else throw new Failure(400, 'unknown_synthetic_tool');
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      if (error instanceof Failure && error.status === 599) res.destroy();
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: error instanceof Failure ? error.code : 'invalid_request' }) }] };
    }
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
