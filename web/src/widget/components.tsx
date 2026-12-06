import React, { useEffect, useState } from 'react';
import type { components } from '../../../server/src/generated/browser-api';
import type { Product, Money } from '../../../server/src/generated/store-tools';

type Order = components['schemas']['Order'];
export function money(value: Money) { return `${value.minor.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} коп. ${value.currency}`; }
// Product destinations come from server-persisted structured store records,
// never model prose. Q21 permits absolute HTTPS records without credentials.
// Payment destinations use a separate provider-host policy below.
export function safeUrl(value: string | undefined, payment = false): string | undefined {
  if (!value || !/^https:\/\//i.test(value) || /[\\\u0000-\u0020\u007f]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return;
    if (payment && !['yookassa.ru', 'yoomoney.ru'].includes(url.hostname)) return;
    return url.href;
  } catch { /* malformed URL */ }
  return;
}
type History = { product_id: string; points: { date: string; price: Money }[] };
export function HistoryView({ history, currency }: { history: History; currency: string }) {
  if (!history.points.length || !history.points.every(p => p && typeof p.date === 'string' && p.price && typeof p.price.minor === 'string' && Number.isFinite(Date.parse(p.date)) && p.price.currency === currency && /^(0|[1-9][0-9]*)$/.test(p.price.minor))) return null;
  const values = history.points.map(p => Number(p.price.minor));
  if (!values.every(Number.isSafeInteger)) return null;
  const min = Math.min(...values), max = Math.max(...values);
  const points = values.map((value, i) => `${values.length === 1 ? 50 : i * 100 / (values.length - 1)},${90 - (value - min) * 80 / (max - min || 1)}`).join(' ');
  return <section><h5>История цены</h5><svg viewBox="0 0 100 100" role="img" aria-label="График истории цены"><polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" /></svg><ul>{history.points.map((p, i) => <li key={i}>{p.date}: {money(p.price)}</li>)}</ul></section>;
}
function ProductHistory({ resultId, product, initialHistory, hasInitial }: { resultId: string; product: Product; initialHistory?: History | null; hasInitial: boolean }) {
  const [history, setHistory] = useState<History | undefined>(initialHistory ?? undefined);
  useEffect(() => {
    // A cached server response is already authoritative for this display. A
    // null entry records an unavailable response and must not retry on render.
    if (hasInitial) return;
    const controller = new AbortController(); void fetch(`/api/results/${encodeURIComponent(resultId)}/products/${encodeURIComponent(product.product_id)}/price-history`, { credentials: 'same-origin', signal: controller.signal }).then(r => r.ok ? r.json() : undefined).then((value: History | undefined) => { if (value?.product_id === product.product_id && Array.isArray(value.points)) setHistory(value); }).catch(() => {}); return () => controller.abort();
  }, [hasInitial, resultId, product.product_id]);
  return history ? <HistoryView history={history} currency={product.price.currency} /> : null;
}
function ProductCard({ product, resultId, historyEnabled, historyByProduct }: { product: Product; resultId?: string; historyEnabled: boolean; historyByProduct?: Record<string, History | null> }) {
  const imageUrl = safeUrl(product.image_url);
  const [failedImageUrl, setFailedImageUrl] = useState<string>();
  const imageFailed = imageUrl !== undefined && failedImageUrl === imageUrl;
  return <article className="w-card">
    {imageUrl && !imageFailed ? <img key={imageUrl} src={imageUrl} alt={product.name} referrerPolicy="no-referrer" onError={() => setFailedImageUrl(imageUrl)} /> : <div className="w-placeholder" aria-label="Нет изображения">Нет изображения</div>}
    <h4>{product.name}</h4><strong>{money(product.price)}</strong>{product.discount && <p>Скидка: {money(product.discount)}</p>}{product.description && <p>{product.description}</p>}
    {historyEnabled && resultId && <ProductHistory resultId={resultId} product={product} initialHistory={historyByProduct?.[product.product_id]} hasInitial={!!historyByProduct && Object.prototype.hasOwnProperty.call(historyByProduct, product.product_id)} />}
    {safeUrl(product.url) && <a href={safeUrl(product.url)} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Открыть товар</a>}
  </article>;
}
export function Products({ products, resultId, historyEnabled = false, historyByProduct }: { products: Product[]; resultId?: string; historyEnabled?: boolean; historyByProduct?: Record<string, History | null> }) {
  const comparable = products.length > 1 ? (products[0].characteristics ?? []).filter(c => products.slice(1).every(p => p.characteristics?.some(x => x.name === c.name && x.unit === c.unit && x.value_type === c.value_type))) : [];
  return <><div className="w-products">{products.map((p, i) => <ProductCard key={`${p.product_id}-${i}-${p.image_url ?? ''}`} product={p} resultId={resultId} historyEnabled={historyEnabled} historyByProduct={historyByProduct} />)}</div>{comparable.length > 0 && <div className="w-table"><table><caption>Сравнение характеристик</caption><thead><tr><th>Характеристика</th>{products.map((p, i) => <th key={i}>{p.name}</th>)}</tr></thead><tbody>{comparable.map((c, i) => <tr key={i}><th>{c.name}{c.unit ? `, ${c.unit}` : ''}</th>{products.map((p, j) => <td key={j}>{String(p.characteristics?.find(x => x.name === c.name && x.unit === c.unit && x.value_type === c.value_type)?.value ?? '—')}</td>)}</tr>)}</tbody></table></div>}</>;
}
function Snapshot({ snapshot, title }: { snapshot: Order['snapshot']; title: string }) { return <div><h4>{title} — {snapshot.version_id}</h4><ul>{snapshot.lines.map((l, i) => <li key={i}>{l.name} × {l.quantity} — {money(l.line_total)}</li>)}</ul><p>Получение: {snapshot.fulfillment.method}; итого: {money(snapshot.total)}</p></div>; }
function isCurrentVersion(order: Order): boolean {
  return typeof order.current_version_id === 'string' && order.current_version_id.length > 0 && order.snapshot?.version_id === order.current_version_id;
}
export function isPaymentActionAllowed(order: Order, checkoutAvailable: boolean | undefined): boolean {
  return checkoutAvailable === true && order.status === 'awaiting_payment' && order.consent === 'confirmed' && !order.attempt && isCurrentVersion(order);
}
export function OrderCard({ order, busy, checkoutAvailable, checkoutReason, onConsent, onPayment }: { order: Order; busy: boolean; checkoutAvailable?: boolean; checkoutReason?: string; onConsent: (o: Order, d: 'confirm' | 'decline') => void; onPayment: (o: Order) => void }) {
  const ack = order.business_ack;
  const success = order.status === 'paid_confirmed' && ack?.fulfillment_outcome === 'fulfilled' && ack.reservation_status === 'committed';
  const review = order.status === 'requires_review' && ack?.fulfillment_outcome === 'cannot_fulfill' && (ack.reservation_status === 'released' || ack.reservation_status === 'expired') && !!ack.reason;
  const unknown = order.attempt?.status === 'unknown';
  const currentVersion = isCurrentVersion(order);
  const paymentAllowed = isPaymentActionAllowed(order, checkoutAvailable);
  const link = currentVersion && order.status === 'awaiting_payment' && order.consent === 'confirmed' && order.attempt && order.attempt.version_id === order.current_version_id && ['created', 'pending'].includes(order.attempt.status) ? safeUrl(order.attempt.payment_url, true) : undefined;
  function requestPayment() { if (!busy && paymentAllowed) onPayment(order); }
  return <article className="w-order"><Snapshot snapshot={order.snapshot} title="Текущая версия" />{order.paid_snapshot && <Snapshot snapshot={order.paid_snapshot} title="Оплаченная версия" />}
    {unknown ? <p>◌ Проверяем результат операции. Статус обновится после подтверждения</p> : success ? <p>✓ Заказ оформлен</p> : review ? <p>⚠ Требуется проверка (requires_review). Оплата: {order.attempt?.status ?? 'статус недоступен'}; доставка уведомления: {order.delivery_status ?? 'статус недоступен'}. Требуется сотрудник: {ack?.reason}</p> : order.status === 'paid_pending_business' || order.status === 'paid_confirmed' || order.status === 'requires_review' ? <p>◷ Оплата получена, оформление заказа завершается</p> : order.status === 'canceled' ? <p>✕ Заказ отменён</p> : order.status === 'awaiting_payment' && order.attempt ? <p>◷ Ожидаем оплату</p> : null}
    {order.status === 'awaiting_confirmation' && order.consent === 'none' && currentVersion && <div className="w-actions"><button disabled={busy} onClick={() => onConsent(order, 'confirm')}>Подтвердить</button><button disabled={busy} onClick={() => onConsent(order, 'decline')}>Не подтверждать</button></div>}
    {order.status === 'awaiting_payment' && order.consent === 'confirmed' && !order.attempt && currentVersion && checkoutAvailable !== true && <p className="w-notice">Оформление недоступно: {checkoutReason || 'причина не указана сервером'}</p>}
    {order.status === 'awaiting_payment' && order.consent === 'confirmed' && !order.attempt && !currentVersion && <p className="w-notice">Версия изменилась. Обновите текущую карту и подтвердите согласие заново.</p>}
    {paymentAllowed && <button disabled={busy} onClick={requestPayment}>Получить ссылку для оплаты</button>}
    {link && <a href={link} target="_blank" rel="noopener noreferrer">Оплатить в ЮKassa</a>}
    {order.refunds.map(r => <p key={r.id}>Возврат: {money(r.amount)} — {r.status === 'pending' ? 'в обработке' : r.status === 'succeeded' ? 'выполнен' : 'отменён'}</p>)}
  </article>;
}
