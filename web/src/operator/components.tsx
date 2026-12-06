import React from 'react';
import { canActivate, hasPlanChanges, type Candidate, type ReviewList } from './api';

export function LoginForm({ password, busy, onPassword, onSubmit }: {
  password: string; busy: boolean; onPassword: (value: string) => void; onSubmit: (event: React.FormEvent) => void;
}) {
  return <form onSubmit={onSubmit}>
    <p>Отдельный вход для сотрудников и интегратора.</p>
    <label>Пароль оператора<input type="password" autoComplete="current-password" required disabled={busy} value={password} onChange={e => onPassword(e.target.value)} /></label>
    <button disabled={busy}>Войти</button>
  </form>;
}

export function CandidateReport({ candidate, plan, busy, stale, onPlan, onEdit, onReject, onActivate, onRefresh }: {
  candidate: Candidate; plan: string; busy: boolean; stale: boolean;
  onPlan: (value: string) => void; onEdit: () => void; onReject: () => void; onActivate: () => void; onRefresh: () => void;
}) {
  const dirty = hasPlanChanges(candidate, plan);
  const planId = React.useId();
  return <section>
    <h3>Отчёт версии {candidate.version_id}</h3>
    <p>Состояние: {candidate.state} · API: {candidate.api_version ?? 'не указана'}</p>
    <button type="button" disabled={busy} onClick={onRefresh}>Обновить отчёт</button>
    {stale && <p>Отчёт требует обновления перед активацией.</p>}
    <dl><dt>OpenAPI hash</dt><dd><code>{candidate.openapi_hash}</code></dd><dt>Plan digest</dt><dd><code>{candidate.plan_digest}</code></dd></dl>
    <h4>Возможности и состояние</h4>
    {candidate.capabilities.length ? <ul>{candidate.capabilities.map((c, i) => <li key={i}><strong>{c.name}</strong>: {c.status}{c.reason ? ` — ${c.reason}` : ''}{c.depends_on.length ? `; зависимости: ${c.depends_on.join(', ')}` : ''}</li>)}</ul> : <p>Возможности не указаны.</p>}
    <h4>Диагностика</h4>
    {candidate.diagnostics.length ? <ul>{candidate.diagnostics.map((d, i) => <li key={i}>{d.severity}: {d.code} — {d.message}{d.step_id ? `; шаг ${d.step_id}` : ''}{d.field ? `; поле ${d.field}` : ''}</li>)}</ul> : <p>Предупреждений и ошибок нет.</p>}
    <label htmlFor={planId}>План сопоставлений (JSON)</label><textarea id={planId} className="operator-plan" spellCheck={false} readOnly={busy} value={plan} onChange={e => onPlan(e.target.value)} />
    {!candidate.plan && <p>План недоступен. Введите исправленный JSON, чтобы создать новую версию.</p>}
    {dirty && <p>Есть несохранённые изменения. Создайте исправленную версию и проверьте новый отчёт перед активацией.</p>}
    <div className="operator-actions">
      <button type="button" disabled={busy || !plan.trim()} onClick={onEdit}>Создать исправленную версию</button>
      <button type="button" disabled={busy || candidate.state !== 'candidate'} onClick={onReject}>Отклонить кандидата</button>
      <button type="button" disabled={busy || !canActivate(candidate, plan, stale)} onClick={onActivate}>Активировать эту версию</button>
    </div>
    <p>Активация отправляет указанные выше ID, hash и digest. Обновление отчёта заменяет текст редактора сохранённым планом.</p>
  </section>;
}

export function ReviewCases({ review }: { review: ReviewList | null }) {
  if (!review) return <p>Загрузите случаи для проверки оплаченных заказов.</p>;
  return review.cases.length ? <ul>{review.cases.map(c => <li key={c.order_id}>
    Заказ {c.order_id}; логический заказ {c.logical_order_id}; оплаченная версия {c.paid_version_id}; статус: {c.status}; сумма в минимальных единицах: {c.amount.minor} {c.amount.currency}; причина: {c.reason}
  </li>)}</ul> : <p>Случаев для проверки нет.</p>;
}
