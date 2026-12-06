import type { components } from '../../../server/src/generated/browser-api';

type Schemas = components['schemas'];
export type Candidate = Schemas['Candidate'];
export type Sources = Schemas['Sources'];
export type IntegrationList = Schemas['IntegrationList'];
export type ReviewList = Schemas['ReviewList'];

// Never surface upstream bodies: they may contain credentials or untrusted diagnostics.
export class OperatorError extends Error {
  constructor(public status: number) { super(messageFor(status)); }
}
export function messageFor(status: number): string {
  if (status === 401 || status === 403) return 'Нет доступа или сессия истекла. Войдите снова.';
  if (status === 409) return 'Конфликт или устаревшая версия. Обновите список и проверьте отчёт заново.';
  if (status === 422) return 'Проверка не пройдена. Исправьте данные и попробуйте снова.';
  if (status === 429) return 'Слишком много запросов. Попробуйте позже.';
  if (status === 0 || status === 504) return 'Результат неизвестен. Обновите данные перед повтором.';
  return 'Не удалось выполнить запрос. Проверьте данные и повторите позже.';
}
export async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { method, credentials: 'same-origin', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch { throw new OperatorError(0); }
  if (!response.ok) throw new OperatorError(response.status);
  if (response.status === 204) return undefined as T;
  try { return await response.json() as T; } catch { throw new OperatorError(0); }
}
export const versionPath = (id: string) => `/api/operator/integration/versions/${encodeURIComponent(id)}`;
export const activationTuple = (candidate: Candidate) => ({ version_id: candidate.version_id, openapi_hash: candidate.openapi_hash, plan_digest: candidate.plan_digest });
export const planText = (candidate: Candidate) => candidate.plan ? JSON.stringify(candidate.plan, null, 2) : '';
export const hasPlanChanges = (candidate: Candidate, text: string) => text !== planText(candidate);
export const canActivate = (candidate: Candidate, text: string, stale = false) => !stale && candidate.state === 'candidate' && Boolean(candidate.plan) && !hasPlanChanges(candidate, text);
export const lines = (text: string) => text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
