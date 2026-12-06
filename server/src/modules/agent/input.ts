/** Browser input is data, never an instruction to select identity or authority. */
export interface ChatInput { conversation_id: string; text: string; operation_key: string }
export function parseInput(value: unknown, limit: number): ChatInput | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).sort().join(',') !== 'conversation_id,operation_key,text') return;
  if (typeof body.conversation_id !== 'string' || !body.conversation_id || body.conversation_id.length > 200 ||
      typeof body.operation_key !== 'string' || !body.operation_key || body.operation_key.length > 200 ||
      typeof body.text !== 'string' || !body.text.trim() || Array.from(body.text).length > Math.min(8000, limit)) return;
  return { conversation_id: body.conversation_id, operation_key: body.operation_key, text: body.text };
}
