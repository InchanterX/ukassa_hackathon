import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isPaymentActionAllowed, Products, OrderCard, safeUrl, HistoryView } from './components';
import type { Product } from '../../../server/src/generated/store-tools';
import type { components } from '../../../server/src/generated/browser-api';
const product: Product = { product_id:'p', name:'<script>bad</script>', price:{minor:'12300',currency:'RUB'}, availability:'available', url:'javascript:alert(1)' };
type Order = components['schemas']['Order'];
const snapshot: Order['snapshot'] = {
 local_order_id:'o', logical_order_id:'o', version_id:'B', external_order_id:'external-B', integration_version_id:'integration',
 lines:[{product_id:'p-B',name:'Текущий товар B',quantity:2,unit_price:{minor:'200',currency:'RUB'},line_total:{minor:'400',currency:'RUB'}}],
 fulfillment:{method:'pickup'}, total:{minor:'400',currency:'RUB'},
 reservation:{reservation_id:'reserve-B',status:'active',expires_at:'2026-01-02T00:00:00Z'}, prepared_at:'2026-01-01T00:00:00Z'
};
const order: Order = { id:'o', logical_order_id:'o', version_id:'B', current_version_id:'B', snapshot, paid_version_id:null, status:'awaiting_confirmation', consent:'none', refunds:[] };
const renderOrder = (o: typeof order, checkoutAvailable?: boolean, checkoutReason?: string) => renderToStaticMarkup(<OrderCard order={o} busy={false} checkoutAvailable={checkoutAvailable} checkoutReason={checkoutReason} onConsent={() => {}} onPayment={() => {}} />);
describe('widget display contracts', () => {
 it('renders server-normalized HTTPS store links and CDN images across origins', () => {
  const html = renderToStaticMarkup(<Products products={[{...product,
   url:'https://shop.example/products/p?variant=1&size=2',
   image_url:'https://cdn.shop.example/images/p.png',
   description:'Описание товара', discount:{minor:'500',currency:'RUB'}
  }]} />);
  expect(html).toContain('href="https://shop.example/products/p?variant=1&amp;size=2"');
  expect(html).toContain('src="https://cdn.shop.example/images/p.png"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toMatch(/referrerpolicy="no-referrer"/i);
  expect(html).toContain('12 300 коп. RUB');
  expect(html).toContain('Скидка: 500 коп. RUB');
  expect(html).toContain('Описание товара');
  expect(html).not.toContain('Нет изображения');
 });
 it.each([
  'javascript:alert(1)', 'data:image/svg+xml,<svg onload="alert(1)"/>',
  'http://shop.example/product', '//shop.example/product', '/product',
  'https://user:password@shop.example/product', 'https://user@shop.example/product',
  'https://[invalid', 'https:\\shop.example/product', 'https://shop.example/\nproduct'
 ])('rejects unsafe product links and media: %s', value => {
  const html = renderToStaticMarkup(<Products products={[{...product,url:value,image_url:value}]} />);
  expect(html).not.toContain('<a ');
  expect(html).not.toContain('<img ');
  expect(html).toContain('Нет изображения');
  expect(safeUrl(value)).toBeUndefined();
 });
 it('accepts absolute HTTPS store and CDN records without a browser-side allowlist', () => {
  expect(safeUrl('https://shop.example/item')).toBe('https://shop.example/item');
  expect(safeUrl('https://cdn.shop.example/item.png')).toBe('https://cdn.shop.example/item.png');
  const html = renderToStaticMarkup(<Products products={[{...product, image_url:'https://cdn.shop.example/p.png'}]} />);
  expect(html).toContain('cdn.shop.example');
  expect(html).not.toContain('Нет изображения');
 });
 it('keeps payment destinations restricted independently of product URLs', () => {
  expect(safeUrl('https://shop.example/product')).toBe('https://shop.example/product');
  expect(safeUrl('https://yookassa.ru/checkout', true)).toBe('https://yookassa.ru/checkout');
  expect(safeUrl('https://yoomoney.ru/checkout', true)).toBe('https://yoomoney.ru/checkout');
  for (const value of ['https://shop.example/pay', 'https://yookassa.ru.evil.example/pay', 'https://yoomoney.ru@evil.example/pay', 'http://yookassa.ru/pay']) {
   expect(safeUrl(value, true)).toBeUndefined();
  }
 });
 it('escapes external content and rejects unsafe URLs and missing media', () => { const html = renderToStaticMarkup(<Products products={[product]} />); expect(html).toContain('&lt;script&gt;'); expect(html).not.toContain('javascript:'); expect(html).toContain('Нет изображения'); expect(safeUrl('https://evil.example/x', true)).toBeUndefined(); });
 it('compares only shared typed characteristics', () => { const p = {...product, characteristics:[{name:'Вес',value:1,value_type:'number' as const,unit:'г'}]}; expect(renderToStaticMarkup(<Products products={[p,p]} />)).toContain('Сравнение характеристик'); expect(renderToStaticMarkup(<Products products={[p,product]} />)).not.toContain('Сравнение характеристик'); });
 it('guards consent and never treats an acknowledgement alone as fulfillment', () => { expect(renderOrder(order)).toContain('Не подтверждать'); const html = renderOrder({...order,status:'paid_confirmed',paid_version_id:'A',paid_snapshot:{...snapshot,version_id:'A'}}); expect(html).toContain('Оплаченная версия'); expect(html).toContain('оформление заказа завершается'); expect(html).not.toContain('Заказ оформлен'); });
 it('requires server checkout availability and the current consented version before payment', () => {
  const payable: Order = { ...order, status: 'awaiting_payment', consent: 'confirmed' };
  expect(isPaymentActionAllowed(payable, true)).toBe(true);
  expect(isPaymentActionAllowed(payable, false)).toBe(false);
  expect(isPaymentActionAllowed(payable, undefined)).toBe(false);
  expect(isPaymentActionAllowed({ ...payable, current_version_id: 'C' }, true)).toBe(false);
  expect(isPaymentActionAllowed({ ...payable, consent: 'none' }, true)).toBe(false);
  expect(renderOrder(payable, false, 'Payment readiness unavailable')).toContain('Оформление недоступно: Payment readiness unavailable');
  expect(renderOrder(payable, false, 'Payment readiness unavailable')).not.toContain('Получить ссылку для оплаты');
  expect(renderOrder({ ...payable, current_version_id: 'C' }, true)).toContain('Версия изменилась. Обновите текущую карту и подтвердите согласие заново.');
  expect(renderOrder({ ...payable, current_version_id: 'C' }, true)).not.toContain('Получить ссылку для оплаты');
  expect(renderOrder(payable, true)).toContain('Получить ссылку для оплаты');
 });
 it('only displays a saved provider link for a current card with confirmed server consent', () => {
  const payable: Order = { ...order, status: 'awaiting_payment', consent: 'confirmed', attempt: {
   id: 'attempt-B', order_id: 'o', logical_order_id: 'o', version_id: 'B', order_version_id: 'B',
   status: 'pending', amount: snapshot.total, payment_url: 'https://yookassa.ru/checkout'
  } };
  expect(renderOrder(payable, true)).toContain('href="https://yookassa.ru/checkout"');
  expect(renderOrder(payable, true)).not.toContain('Получить ссылку для оплаты');
  for (const blocked of [
   { ...payable, snapshot: { ...snapshot, version_id: 'A' } },
   { ...payable, consent: 'none' as const },
   { ...payable, attempt: { ...payable.attempt!, version_id: 'A' } },
   { ...payable, attempt: { ...payable.attempt!, status: 'unknown' as const } },
   { ...payable, attempt: { ...payable.attempt!, payment_url: 'https://evil.example/checkout' } }
  ]) {
   expect(renderOrder(blocked, true)).not.toContain('Оплатить в ЮKassa');
   expect(renderOrder(blocked, true)).not.toContain('Получить ссылку для оплаты');
  }
 });
});

describe('history and paid business outcomes', () => {
 const history = {product_id:'p',points:[{date:'2026-01-01T00:00:00Z',price:{minor:'100',currency:'RUB'}}]};
 it('gates history data and graph through Products, including the flag-off case', () => {
  const available = renderToStaticMarkup(<Products products={[product]} resultId="result" historyEnabled historyByProduct={{p: history}} />);
  const unavailable = renderToStaticMarkup(<Products products={[product]} resultId="result" historyEnabled historyByProduct={{p: null}} />);
  const disabled = renderToStaticMarkup(<Products products={[product]} resultId="result" historyEnabled={false} historyByProduct={{p: history}} />);
  expect(available).toContain('График истории цены');
  expect(unavailable).not.toContain('График истории цены');
  expect(disabled).not.toContain('График истории цены');
  expect(disabled).not.toContain('История цены');
 });
 it('requires dated same-currency history for a graph', () => {
  expect(renderToStaticMarkup(<HistoryView history={history} currency="RUB" />)).toContain('График истории цены');
  expect(renderToStaticMarkup(<HistoryView history={history} currency="USD" />)).toBe('');
  expect(renderToStaticMarkup(<HistoryView history={{...history,points:[{...history.points[0],date:'bad'}]}} currency="RUB" />)).toBe('');
 });
 const paid: Order = {
  ...order, consent:'confirmed', paid_version_id:'A', status:'paid_pending_business', delivery_status:'needs_retry',
  paid_snapshot:{...snapshot,version_id:'A',external_order_id:'external-A',
   lines:[{product_id:'p-A',name:'Оплаченный товар A',quantity:1,unit_price:{minor:'100',currency:'RUB'},line_total:{minor:'100',currency:'RUB'}}],
   total:{minor:'100',currency:'RUB'},reservation:{...snapshot.reservation,reservation_id:'reserve-A'}},
  attempt:{id:'attempt-A',order_id:'o',logical_order_id:'o',version_id:'A',order_version_id:'A',status:'succeeded',amount:{minor:'100',currency:'RUB'}}
 };
 const ack = {event_id:'e-A',result:'processed' as const,fulfillment_outcome:'fulfilled' as const,reservation_status:'committed' as const};
 function expectSeparateVersions(html: string) {
  expect(html).toContain('Текущая версия — B');
  expect(html).toContain('Текущий товар B × 2 — 400 коп. RUB');
  expect(html).toContain('Оплаченная версия — A');
  expect(html).toContain('Оплаченный товар A × 1 — 100 коп. RUB');
  expect(html).not.toContain('Получить ссылку для оплаты');
  expect(html).not.toContain('Оплатить в ЮKassa');
 }
 it.each(['processed', 'already_processed'] as const)('shows order success only with fulfilled+committed (%s)', result => {
  const html = renderOrder({...paid,status:'paid_confirmed',delivery_status:'delivered',business_ack:{...ack,result}});
  expectSeparateVersions(html);
  expect(html).toContain('✓ Заказ оформлен');
  expect(html).not.toContain('Требуется сотрудник');
 });
 it.each(['released', 'expired'] as const)('keeps succeeded/delivered and requires review and staff after cannot_fulfill + %s', reservation_status => {
  const html = renderOrder({...paid,status:'requires_review',delivery_status:'delivered',business_ack:{...ack,fulfillment_outcome:'cannot_fulfill',reservation_status,reason:'Нет товара'}});
  expectSeparateVersions(html);
  expect(html).toContain('requires_review');
  expect(html).toContain('Оплата: succeeded; доставка уведомления: delivered');
  expect(html).toContain('Требуется сотрудник: Нет товара');
  expect(html).not.toContain('Заказ оформлен');
  expect(html).not.toContain('Возврат:');
 });
 it('shows authoritative paid_pending_business during outage after late success A with current B', () => {
  // No business ack has arrived; a financial success alone cannot fulfill A or B.
  const html = renderOrder(paid);
  expectSeparateVersions(html);
  expect(html).toContain('◷ Оплата получена, оформление заказа завершается');
  expect(html).not.toContain('Заказ оформлен');
  expect(html).not.toContain('delivered');
 });
 it.each([
  {name:'ack without terminal status',order:{...paid,business_ack:ack}},
  {name:'missing ack',order:{...paid,status:'paid_confirmed' as const}},
  {name:'uncommitted reserve',order:{...paid,status:'paid_confirmed' as const,business_ack:{...ack,reservation_status:'active' as const}}},
  {name:'refused fulfillment despite committed reserve',order:{...paid,status:'paid_confirmed' as const,business_ack:{...ack,fulfillment_outcome:'cannot_fulfill' as const,reason:'Нет товара'}}},
  {name:'non-refusal with a released reserve',order:{...paid,status:'requires_review' as const,business_ack:{...ack,reservation_status:'released' as const,reason:'Нет товара'}}},
  {name:'missing refusal reason',order:{...paid,status:'requires_review' as const,business_ack:{...ack,fulfillment_outcome:'cannot_fulfill' as const,reservation_status:'released' as const}}}
 ])('does not invent fulfillment for $name', ({order}) => {
  const html = renderOrder(order);
  expect(html).toContain('Оплата получена, оформление заказа завершается');
  expect(html).not.toContain('Заказ оформлен');
 });
 it('does not invent succeeded or delivered when the server omits those statuses', () => {
  const html = renderOrder({...paid,status:'requires_review',attempt:undefined,delivery_status:undefined,
   business_ack:{...ack,fulfillment_outcome:'cannot_fulfill',reservation_status:'expired',reason:'Нет товара'}});
  expect(html).toContain('requires_review');
  expect(html).toContain('Оплата: статус недоступен; доставка уведомления: статус недоступен');
  expect(html).toContain('Требуется сотрудник: Нет товара');
  expect(html).not.toContain('succeeded');
  expect(html).not.toContain('delivered');
  expect(html).not.toContain('Заказ оформлен');
 });
});
