import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { components } from '../../../server/src/generated/browser-api';
import type { UiModule } from '../ports';
import { isPaymentActionAllowed, money, OrderCard, Products } from './components';
import './widget.css';
import logo from './logo.svg';
type State = components['schemas']['State'];
type Order = components['schemas']['Order'];
async function call<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  if (!response.ok) { if (response.status === 401) throw new Error('Сессия истекла. Начните новый диалог.'); let reason = ''; try { const data = await response.json(); reason = typeof data.message === 'string' ? data.message : ''; } catch { /* no JSON */ } throw new Error(reason || 'Операция недоступна. Обновите состояние и попробуйте позже.'); }
  return response.json() as Promise<T>;
}
function Widget() {
  const [state, setState] = useState<State>(); const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [cart, setCart] = useState(false); const [text, setText] = useState(''); const [expired, setExpired] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null); const refreshSequence = useRef(0);
  const authoritativeState = useRef<State | undefined>(undefined);
  const refresh = useCallback(async () => { const sequence = ++refreshSequence.current; try { const next = await call<State>('/api/session/state'); if (sequence !== refreshSequence.current) return; authoritativeState.current = next; setState(next); setExpired(false); setError(''); } catch (e) { if (sequence !== refreshSequence.current) return; const message = (e as Error).message; if (message.startsWith('Сессия истекла')) { authoritativeState.current = undefined; setState(undefined); setExpired(true); } setError(message); } }, []);
  useEffect(() => { void refresh(); const timer = setInterval(() => void refresh(), 5000); return () => { clearInterval(timer); ++refreshSequence.current; authoritativeState.current = undefined; }; }, [refresh]);
  async function run(action: () => Promise<unknown>) { if (busy) return; setBusy(true); try { await action(); await refresh(); } catch (e) { setError((e as Error).message); await refresh(); setError((e as Error).message); } finally { setBusy(false); } }
  function consent(o: Order, decision: 'confirm' | 'decline') { void run(() => call(`/api/orders/${encodeURIComponent(o.id)}/consent`, { version_id: o.current_version_id, decision })); }
  function payment(o: Order) {
    // A retained card callback may outlive its render. Recheck the latest
    // accepted server state rather than treating its captured order as authority.
    const latest = authoritativeState.current;
    const capabilities = latest?.capabilities;
    const currentOrder = latest?.orders.find(current => current.id === o.id);
    if (!currentOrder || !isPaymentActionAllowed(currentOrder, capabilities?.checkout_available) || !isPaymentActionAllowed(o, capabilities?.checkout_available) || o.current_version_id !== currentOrder.current_version_id) {
      setError(capabilities?.checkout_available !== true ? `Оформление недоступно: ${capabilities?.checkout_reason || 'причина не указана сервером'}` : 'Версия или согласие изменились. Обновите текущую карту и подтвердите согласие заново.');
      return;
    }
    void run(() => call(`/api/orders/${encodeURIComponent(currentOrder.id)}/payment`, { version_id: currentOrder.current_version_id, operation_key: crypto.randomUUID() }));
  }
  function send(e: React.FormEvent) { e.preventDefault(); const value = text.trim(); if (!value || !state) return; void run(async () => { await call('/api/chat/runs', { conversation_id: state.conversation.id, text: value, operation_key: crypto.randomUUID() }); setText(''); if (input.current) input.current.style.height = ''; }); }
  return <div className="widget"><header className="w-header"><div><strong>Ассистент</strong><img className="w-logo" src={logo} alt="ЮKassa" /></div><div className="w-actions"><button type="button" disabled={!state?.cart.items.length} onClick={() => setCart(!cart)}>{cart ? 'Закрыть корзину' : 'Корзина'}</button><button type="button" disabled={!state?.cart.items.length} onClick={() => { setCart(false); setText('Оформить заказ'); input.current?.focus(); }}>Оформить</button></div></header>
    {!state && <div className="w-empty"><p>{expired ? 'Начните новый диалог, чтобы продолжить.' : 'Загружаем диалог…'}</p>{expired && <button disabled={busy} onClick={() => void run(() => call('/api/session', {}))}>Новый диалог</button>}</div>}
    {state && <><div className="w-dialogue" hidden={cart} aria-label="Диалог">{state.conversation.messages.length === 0 && <p>Расскажите, что вы хотите найти или заказать.</p>}{state.conversation.messages.map(m => <article className={`w-message w-${m.role}`} key={m.id}><strong>{m.role === 'user' ? 'Вы' : 'Ассистент'}</strong><p>{m.text}</p>{m.product_view && <Products products={m.product_view.products} resultId={m.product_view.result_id} historyEnabled={state.capabilities.price_history} />}</article>)}{state.orders.map(o => <OrderCard key={o.id} order={o} busy={busy} checkoutAvailable={state.capabilities.checkout_available} checkoutReason={state.capabilities.checkout_reason} onConsent={consent} onPayment={payment} />)}{!state.capabilities.checkout_available && <p className="w-notice">Оформление недоступно: {state.capabilities.checkout_reason}</p>}</div>
    {cart && <div className="w-cart"><h3>Корзина</h3>{state.cart.items.map((item, i) => <p key={i}>{item.name} × {item.quantity} — {money(item.unit_price)} за шт.</p>)}<p>Чтобы изменить количество, напишите об этом в диалоге.</p><button onClick={() => { setCart(false); input.current?.focus(); }}>Вернуться к диалогу</button></div>}
    <form className="w-composer" onSubmit={send}><label className="w-sr" htmlFor="widget-message">Сообщение ассистенту</label><textarea id="widget-message" ref={input} rows={1} maxLength={8000} value={text} onChange={e => { setText(e.target.value); e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 84)}px`; }} placeholder="Напишите сообщение" /><button disabled={busy || !text.trim()}>Отправить</button></form></>}
    <div aria-live="polite">{error && <p className="w-error">{error}</p>}</div></div>;
}
const module: UiModule = { id: 'widget', title: 'Покупки', component: Widget }; export default module;
