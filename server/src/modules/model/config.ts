import { ModelError } from './errors.js';
export interface ModelLimits {
  inputCharacters: number; contextTokens: number; steps: number; seconds: number;
  sessionTokens: number; sessionPicoUsd: bigint; requestsPerMinute: number; burst: number;
  outputTokens: number; responseBytes: number;
}
export interface ModelConfig {
  endpoint?: string; model: string; secretRef: string; limits: ModelLimits;
  inputPicoUsdPerToken: bigint; outputPicoUsdPerToken: bigint;
}
function integer(value: string | undefined, fallback: number): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw new ModelError('invalid_request');
  return n;
}
/** Fixed decimal arithmetic: one USD = 10^12 picodollars. Never use floating point for budget guards. */
export function decimal(value: string, scale: number): bigint {
  if (!new RegExp(`^(0|[1-9][0-9]{0,9})(\\.[0-9]{1,${scale}})?$`).test(value)) throw new ModelError('invalid_request');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
}
export function loadModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  let endpoint: string | undefined;
  if (env.MODEL_URL) {
    const url = new URL(env.MODEL_URL);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ModelError('invalid_request');
    // MODEL_URL is trusted deployment configuration, never a model-selected destination.
    const path = url.pathname.replace(/\/$/, '');
    url.pathname = path.endsWith('/chat/completions') ? path : `${path || '/v1'}/chat/completions`;
    endpoint = url.href;
  }
  const model = env.MODEL_NAME ?? 'deepseek-chat';
  const secretRef = env.MODEL_API_KEY_ENV ?? 'MODEL_API_KEY';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretRef) || !model || model.length > 200) throw new ModelError('invalid_request');
  return {
    endpoint, model, secretRef,
    // USD/million to picoUSD/token: decimal * 10^6 is exactly the conversion.
    inputPicoUsdPerToken: decimal(env.TARIFF_INPUT_USD_PER_MILLION ?? '0', 6),
    outputPicoUsdPerToken: decimal(env.TARIFF_OUTPUT_USD_PER_MILLION ?? '0', 6),
    limits: {
      inputCharacters: integer(env.INPUT_MAX_CHARACTERS, 8000), contextTokens: integer(env.CONTEXT_MAX_TOKENS, 32000),
      steps: integer(env.TURN_MAX_STEPS, 12), seconds: integer(env.TURN_MAX_SECONDS, 60),
      sessionTokens: integer(env.SESSION_MAX_TOKENS, 100000), sessionPicoUsd: decimal(env.SESSION_MAX_USD ?? '1', 12),
      requestsPerMinute: integer(env.RATE_REQUESTS_PER_MINUTE, 30), burst: integer(env.RATE_BURST, 10),
      outputTokens: integer(env.MODEL_MAX_OUTPUT_TOKENS, 2048), responseBytes: integer(env.MODEL_MAX_RESPONSE_BYTES, 1048576),
    },
  };
}
