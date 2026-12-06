import { ModelError } from './errors.js';
export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface Message { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
const sensitive = /(?:authorization|cookie|password|secret|api.?key|token|credential|headers)|^(session.?id|principal.?id)$/i;
/** Defense in depth. Callers must still project normalized data, never pass raw request/HTTP objects. */
export class MessageBoundary {
  private readonly secrets: string[];
  constructor(env: NodeJS.ProcessEnv = process.env, secretRef = 'MODEL_API_KEY') {
    this.secrets = Object.entries(env).filter(([key, value]) => value && (key === secretRef || /(?:TOKEN|SECRET|PASSWORD|COOKIE|API_KEY|DATABASE_URL|REDIS_URL)/.test(key)))
      .map(([, value]) => value!).sort((a, b) => b.length - a.length);
  }
  text(value: string): string {
    let clean = value;
    for (const secret of this.secrets) clean = clean.split(secret).join('[REDACTED]');
    return clean.replace(/"(?:authorization|cookie|set-cookie|api[_-]?key|password|secret|(?:access_|refresh_)?token)"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"redacted":"[REDACTED]"')
      .replace(/\b[gom]_[A-Za-z0-9_-]{43}\b/g, '[REDACTED]')
      .replace(/\bBearer\s+[^\s";,}]+/gi, 'Bearer [REDACTED]')
      .replace(/(?:__Host-ukassa-[a-z]+|authorization|set-cookie|cookie|api[_-]?key|password|secret|access_token)\s*[:=]\s*[^\r\n]+/gi, '[REDACTED]');
  }
  data(value: unknown, depth = 0): unknown {
    if (depth > 32) throw new ModelError('context_limit');
    if (typeof value === 'string') return this.text(value);
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
    if (Array.isArray(value)) return value.map(item => this.data(item, depth + 1));
    if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) throw new ModelError('invalid_request');
    return Object.fromEntries(Object.entries(value).filter(([key]) => !sensitive.test(key)).map(([key, item]) => [this.text(key), this.data(item, depth + 1)]));
  }
  messages(messages: readonly Message[]): Message[] {
    return messages.map(message => {
      if (!['system', 'user', 'assistant', 'tool'].includes(message.role) || (message.content !== null && typeof message.content !== 'string')) throw new ModelError('invalid_request');
      let content = message.content === null ? null : this.text(message.content);
      if (message.content !== null && /^\s*[\[{]/.test(message.content)) {
        let parsed: unknown;
        try { parsed = JSON.parse(message.content); } catch { /* Plain untrusted text remains text. */ }
        if (parsed !== undefined) content = JSON.stringify(this.data(parsed));
      }
      const clean: Message = { role: message.role, content };
      if (message.role === 'tool') {
        if (!message.tool_call_id) throw new ModelError('invalid_request');
        clean.tool_call_id = this.text(message.tool_call_id);
      }
      if (message.role === 'assistant' && message.tool_calls) clean.tool_calls = message.tool_calls.map(call => ({
        id: this.text(call.id), type: 'function', function: { name: call.function.name, arguments: JSON.stringify(this.data(JSON.parse(call.function.arguments))) },
      }));
      return clean;
    });
  }
}
