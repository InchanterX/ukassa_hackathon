import React, { useEffect, useRef, useState } from 'react';
import type { UiModule } from '../ports';
import { activationTuple, call, canActivate, lines, OperatorError, planText, versionPath, type Candidate, type IntegrationList, type ReviewList, type Sources } from './api';
import { CandidateReport, LoginForm, ReviewCases } from './components';
import './operator.css';

const emptySources = { store_api_url: '', openapi_url: '', docs_urls: '', allowed_api_urls: '', allowed_source_urls: '', allow_internal_addresses: false };
function Operator() {
  const [authenticated, setAuthenticated] = useState(false);
  const [checking, setChecking] = useState(true);
  const [password, setPassword] = useState('');
  const [list, setList] = useState<IntegrationList>({ versions: [] });
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [plan, setPlan] = useState('');
  const [sources, setSources] = useState(emptySources);
  const [review, setReview] = useState<ReviewList | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [reportStale, setReportStale] = useState(false);
  const [listStale, setListStale] = useState(false);
  const sourceId = React.useId();

  function fail(e: unknown) {
    if (e instanceof OperatorError && (e.status === 401 || e.status === 403)) { setAuthenticated(false); setSelected(null); setReview(null); setList({ versions: [] }); setPlan(''); setSources(emptySources); setNotice(''); }
    setError(e instanceof OperatorError ? e.message : 'Не удалось выполнить запрос. Проверьте данные и повторите позже.');
  }
  async function refresh() {
    try { const data = await call<IntegrationList>('/api/operator/integration/versions'); setList(data); setListStale(false); return data; }
    catch (e) { setListStale(true); throw e; }
  }
  useEffect(() => {
    let mounted = true;
    call<IntegrationList>('/api/operator/integration/versions').then(data => {
      if (mounted) { setList(data); setAuthenticated(true); }
    }).catch(e => {
      if (mounted && (!(e instanceof OperatorError) || ![401, 403].includes(e.status))) fail(e);
    }).finally(() => { if (mounted) setChecking(false); });
    return () => { mounted = false; };
  }, []);
  async function run(action: () => Promise<void>, mutation = false) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (e) {
      if (mutation && e instanceof OperatorError && [0, 409, 504].includes(e.status)) {
        setReportStale(true);
        // Reconcile only through a read; never repeat an uncertain mutation.
        try { await refresh(); } catch (refreshError) { fail(refreshError); }
      }
      fail(e);
    } finally { busyRef.current = false; setBusy(false); }
  }
  function select(candidate: Candidate) { setSelected(candidate); setPlan(planText(candidate)); setReportStale(false); }
  async function loadVersion(id: string) { select(await call<Candidate>(versionPath(id))); }
  async function login(e: React.FormEvent) { e.preventDefault(); const value = password; setPassword(''); await run(async () => { await call('/api/operator/login', 'POST', { password: value }); await refresh(); setAuthenticated(true); setNotice('Вход выполнен.'); }); }
  async function logout() { await run(async () => { await call('/api/operator/logout', 'POST'); setAuthenticated(false); setSelected(null); setReview(null); setList({ versions: [] }); setPlan(''); setSources(emptySources); setNotice('Вы вышли из кабинета.'); }); }
  async function saveSources(e: React.FormEvent) { e.preventDefault(); await run(async () => { const payload: Sources = { ...sources, docs_urls: lines(sources.docs_urls), allowed_api_urls: lines(sources.allowed_api_urls), allowed_source_urls: lines(sources.allowed_source_urls) }; await call('/api/operator/integration/sources', 'PUT', payload); setReportStale(true); await refresh(); setNotice('Источники сохранены. Проверьте отчёт активной версии.'); }, true); }
  async function generate() { await run(async () => { const candidate = await call<Candidate>('/api/operator/integration/candidates', 'POST', { action: 'generate' }); select(candidate); await refresh(); setNotice('Кандидат создан; проверьте его перед активацией.'); }, true); }
  async function edit() { if (!selected) return; let parsed: unknown; try { parsed = JSON.parse(plan); } catch { setError('План должен быть корректным JSON.'); return; } await run(async () => { const candidate = await call<Candidate>('/api/operator/integration/candidates', 'POST', { action: 'edit', base_version_id: selected.version_id, plan: parsed }); select(candidate); await refresh(); setNotice('Создана новая версия для проверки.'); }, true); }
  async function activate() { if (!selected || !canActivate(selected, plan, reportStale)) return; await run(async () => { const candidate = await call<Candidate>('/api/operator/integration/activate', 'POST', activationTuple(selected)); select(candidate); await refresh(); setNotice('Версия активирована.'); }, true); }
  async function reject() { if (!selected) return; await run(async () => { const candidate = await call<Candidate>(`${versionPath(selected.version_id)}/reject`, 'POST'); select(candidate); await refresh(); setNotice('Кандидат отклонён. Предыдущая активная версия сохранена.'); }, true); }
  return <div className="operator">
    {checking ? <p>Проверяем сессию оператора…</p> : !authenticated ? <LoginForm password={password} busy={busy} onPassword={setPassword} onSubmit={login} /> : <>
      <div className="operator-bar"><p>Сессия оператора активна</p><button type="button" disabled={busy} onClick={logout}>Выйти</button></div>
      <section><h3>Источники интеграции</h3><p>Укажите разрешённые адреса; сохранение не активирует интеграцию. Секреты в адресах не указывайте.</p><form onSubmit={saveSources}><fieldset disabled={busy}>
        <label>URL API магазина<input type="url" required value={sources.store_api_url} onChange={e => setSources({ ...sources, store_api_url: e.target.value })} /></label>
        <label>URL OpenAPI<input type="url" required value={sources.openapi_url} onChange={e => setSources({ ...sources, openapi_url: e.target.value })} /></label>
        {([['docs_urls', 'URL документации'], ['allowed_api_urls', 'Разрешённые URL API'], ['allowed_source_urls', 'Разрешённые URL источников']] as const).map(([key, title]) => <React.Fragment key={key}><label htmlFor={`${sourceId}-${key}`}>{title} (по одному на строку)</label><textarea id={`${sourceId}-${key}`} required={key !== 'docs_urls'} value={sources[key]} onChange={e => setSources({ ...sources, [key]: e.target.value })} /></React.Fragment>)}
        <label className="operator-check"><input type="checkbox" checked={sources.allow_internal_addresses} onChange={e => setSources({ ...sources, allow_internal_addresses: e.target.checked })} />Разрешить внутренние адреса</label><button disabled={busy}>Сохранить источники</button>
      </fieldset></form></section>
      <section><h3>Версии интеграции</h3><p>Активная версия: <strong>{list.active_version_id ?? 'нет'}</strong>{listStale ? ' (данные требуют обновления)' : ''}</p><div className="operator-actions"><button type="button" disabled={busy} onClick={generate}>Создать кандидата</button><button type="button" disabled={busy} onClick={() => run(async () => { await refresh(); setNotice('Список обновлён.'); })}>Обновить список</button></div>
        {list.versions.length === 0 ? <p>Версий пока нет. Настройте источники и создайте кандидата.</p> : <ul>{list.versions.map(v => <li key={v.version_id}><button type="button" disabled={busy} onClick={() => run(() => loadVersion(v.version_id))}>Открыть {v.version_id}</button> — {v.state}{v.version_id === list.active_version_id ? ' (активная)' : ''}</li>)}</ul>}
      </section>
      {selected && <CandidateReport candidate={selected} plan={plan} busy={busy} stale={reportStale} onPlan={setPlan} onEdit={edit} onReject={reject} onActivate={activate} onRefresh={() => run(() => loadVersion(selected.version_id))} />}
      <section><h3>Оплаченные заказы для проверки</h3><p>Случаи требуют решения сотрудника; автоматический возврат не выполняется.</p><button type="button" disabled={busy} onClick={() => run(async () => { setReview(await call<ReviewList>('/api/operator/review')); })}>Загрузить случаи</button><ReviewCases review={review} /></section>
    </>}
    <div aria-live="polite">{error && <p className="operator-error" role="alert">{error}</p>}{notice && <p>{notice}</p>}</div>
  </div>;
}
const module: UiModule = { id: 'operator', title: 'Кабинет оператора', component: Operator };
export default module;
