// Evidence only. Never log the unredacted input or arbitrary caught errors.
const sensitiveKey = /authorization|cookie|secret|password|credential|signature|token|api.?key|session.?id/i;
const urlPattern = /https?:\/\/[^\s<>"']+/gi;
const protectedKey = /^(?:id|.*[Ii]d|.*_id|idempotencyKey|idempotency_key|idempotencyToken|idempotency_token|correlation|key|minor|currency|status)$/;
export function redact(value, secrets = [], key = '') {
  if (sensitiveKey.test(key) && !/^(?:authorizationRef|idempotency[_-]?(?:key|token))$/i.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map(item => redact(item, secrets, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redact(item, secrets, name)]));
  if (typeof value !== 'string') return value;
  if (secrets.some(secret => secret && value.includes(secret)) && protectedKey.test(key)) throw new Error('secret overlaps correlation evidence');
  // MCP text content often embeds JSON: scrub its fields as well.
  // Parse before replacing known secrets so an ID/key overlap still fails.
  // Only JSON syntax errors are ignorable; never swallow redaction failures.
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch { /* Ordinary text. */ }
  if (parsed && typeof parsed === 'object') return JSON.stringify(redact(parsed, secrets));
  let result = value;
  for (const secret of secrets.filter(Boolean)) result = result.split(secret).join('[REDACTED]');
  return result.replace(urlPattern, raw => {
    try { return `[URL_REDACTED host=${new URL(raw).hostname}]`; }
    catch { return '[REDACTED_URL]'; }
  }).replace(/\b(authorization|cookie|set-cookie|x-api-key)\s*[:=]\s*[^\r\n]+/gi, '$1: [REDACTED]').replace(/\b(token|password|secret|signature|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]').replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]');
}
export function assertRedacted(value) {
  if (JSON.stringify(value) !== JSON.stringify(redact(value))) throw new Error('bundle contains unredacted sensitive fields or URLs');
}
