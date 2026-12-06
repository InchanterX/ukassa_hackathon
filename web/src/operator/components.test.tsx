import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import operator from './index';
import { CandidateReport, LoginForm, ReviewCases } from './components';
import { activationTuple, canActivate, planText, type Candidate } from './api';

// Render the actual components with the existing React server renderer. These
// assertions cover markup/state variants, not browser focus or event dispatch.
const candidate: Candidate = {
  version_id: 'candidate-B', state: 'candidate', openapi_hash: 'a'.repeat(64), plan_digest: 'b'.repeat(64), api_version: '2',
  plan: { schema_version: 1, openapi_sha256: 'a'.repeat(64),
    capabilities: { search_products: { enabled: true, depends_on: [] } },
    operations: { search_products: { steps: [{ id: 'search', operation_id: 'findProducts', request: {} }], output: { source: 'literal', value: {} } } },
  } as unknown as Candidate['plan'], // The generated OpenAPI type also requires schema-only $defs.
  capabilities: [
    { name: 'search', status: 'healthy', depends_on: [] },
    { name: 'checkout', status: 'suspended', depends_on: ['prepare'], reason: 'response drift' },
    { name: 'history', status: 'unsupported', depends_on: [], reason: 'no history endpoint' },
  ],
  diagnostics: [{ code: 'mapping_warning', severity: 'warning', message: '<script>external()</script>', step_id: 'reserve', field: '/output' }],
};
const noAction = () => {};
function report(overrides: Partial<React.ComponentProps<typeof CandidateReport>> = {}) {
  return renderToStaticMarkup(<CandidateReport candidate={candidate} plan={planText(candidate)} busy={false} stale={false}
    onPlan={noAction} onEdit={noAction} onReject={noAction} onActivate={noAction} onRefresh={noAction} {...overrides} />);
}
function buttonAttributes(markup: string, label: string) {
  const found = [...markup.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].find(match => match[2] === label);
  expect(found, `button ${label}`).toBeDefined();
  return found![1];
}

describe('operator component contracts', () => {
  it('initially renders only the protected-session check, without reports or configuration', () => {
    const markup = renderToStaticMarkup(React.createElement(operator.component));
    expect(markup).toContain('Проверяем сессию оператора');
    expect(markup).not.toContain('Источники интеграции');
    expect(markup).not.toContain('Активировать');
    expect(markup).not.toContain('План сопоставлений');
  });

  it('renders a separate local password login without role or unsupported-mode selectors', () => {
    const markup = renderToStaticMarkup(<LoginForm password="" busy={false} onPassword={noAction} onSubmit={noAction} />);
    expect(markup).toContain('Пароль оператора<input type="password"');
    expect(markup).toContain('autoComplete="current-password"');
    expect(markup).toContain('required=""');
    expect(buttonAttributes(markup, 'Войти')).not.toContain('disabled');
    expect(markup).not.toMatch(/<select|SSO|OIDC|iframe/);
    const pending = renderToStaticMarkup(<LoginForm password="" busy onPassword={noAction} onSubmit={noAction} />);
    expect(buttonAttributes(pending, 'Войти')).toContain('disabled');
    expect(pending).toContain('disabled=""');
  });

  it('shows the reviewed exact tuple, warnings and capability-specific suspension without hiding healthy search', () => {
    const markup = report();
    expect(markup).toContain('candidate-B');
    expect(markup).toContain('API: 2');
    expect(markup).toContain('a'.repeat(64));
    expect(markup).toContain('b'.repeat(64));
    expect(markup).toContain('<strong>search</strong>: healthy');
    expect(markup).toContain('<strong>checkout</strong>: suspended — response drift; зависимости: prepare');
    expect(markup).toContain('<strong>history</strong>: unsupported — no history endpoint');
    expect(markup).toContain('warning: mapping_warning');
    expect(markup).toContain('шаг reserve; поле /output');
    expect(markup).toContain('&lt;script&gt;external()&lt;/script&gt;');
    expect(markup).not.toContain('<script>');
    const planLabel = markup.match(/<label for="([^"]+)">План сопоставлений \(JSON\)<\/label>/);
    expect(planLabel).not.toBeNull();
    expect(markup).toContain(`<textarea id="${planLabel![1]}"`);
    expect(buttonAttributes(markup, 'Активировать эту версию')).not.toContain('disabled');
    expect(activationTuple(candidate)).toEqual({ version_id: 'candidate-B', openapi_hash: 'a'.repeat(64), plan_digest: 'b'.repeat(64) });
  });

  it.each(['edited', 'stale', 'busy', 'active', 'rejected', 'missing plan'] as const)('prevents activation for %s while leaving the saved tuple intact', state => {
    const selected = { ...candidate };
    if (state === 'active' || state === 'rejected') selected.state = state;
    if (state === 'missing plan') delete selected.plan;
    const plan = state === 'edited' ? '{"operations":{}}' : planText(selected);
    const markup = report({ candidate: selected, plan, stale: state === 'stale', busy: state === 'busy' });
    expect(buttonAttributes(markup, 'Активировать эту версию')).toContain('disabled');
    expect(activationTuple(selected)).toEqual({ version_id: 'candidate-B', openapi_hash: 'a'.repeat(64), plan_digest: 'b'.repeat(64) });
    if (state === 'edited') {
      expect(markup).toContain('Есть несохранённые изменения');
      expect(canActivate(selected, plan)).toBe(false);
    }
    if (state === 'stale') expect(markup).toContain('Отчёт требует обновления');
    if (state === 'active' || state === 'rejected') expect(buttonAttributes(markup, 'Отклонить кандидата')).toContain('disabled');
  });

  it('offers editing for schema-invalid candidates but cannot activate a missing plan', () => {
    const selected = { ...candidate, plan: undefined };
    const markup = report({ candidate: selected, plan: '{"schema_version":"1"}' });
    expect(markup).toContain('План недоступен');
    expect(buttonAttributes(markup, 'Создать исправленную версию')).not.toContain('disabled');
    expect(buttonAttributes(markup, 'Активировать эту версию')).toContain('disabled');
  });

  it('shows paid-version review evidence with exact minor units and no refund action', () => {
    const markup = renderToStaticMarkup(<ReviewCases review={{ cases: [{ order_id: 'order-1', logical_order_id: 'order-1',
      version_id: 'paid-A', paid_version_id: 'paid-A', status: 'requires_review', amount: { minor: '9007199254740993', currency: 'RUB' },
      reason: '<img src=x onerror=external()> reserve expired',
    }] }} />);
    expect(markup).toContain('оплаченная версия paid-A');
    expect(markup).toContain('статус: requires_review');
    expect(markup).toContain('сумма в минимальных единицах: 9007199254740993 RUB');
    expect(markup).toContain('&lt;img src=x onerror=external()&gt; reserve expired');
    expect(markup).not.toMatch(/<button|<form|<img/);
  });

  it('distinguishes unloaded review data from an authoritative empty response', () => {
    expect(renderToStaticMarkup(<ReviewCases review={null} />)).toContain('Загрузите случаи');
    expect(renderToStaticMarkup(<ReviewCases review={{ cases: [] }} />)).toContain('Случаев для проверки нет');
  });
});
