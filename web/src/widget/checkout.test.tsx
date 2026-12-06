import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { components } from '../../../server/src/generated/browser-api';
import type { OrderCard } from './components';
import { TestDocument, type TestNode } from './test-dom';
import widget from './index';

type State = components['schemas']['State'];
type Order = components['schemas']['Order'];
type CardProps = Parameters<typeof OrderCard>[0];
// Observe the public card callbacks while still rendering the real card.
// Calling onPayment directly tests Widget's guard independently of button hiding.
const { observeOrderCard } = vi.hoisted(() => ({ observeOrderCard: vi.fn<(props: CardProps) => void>() }));
vi.mock('./components', async importOriginal => {
  const actual = await importOriginal<typeof import('./components')>();
  return { ...actual, OrderCard: (props: CardProps) => {
    observeOrderCard(props);
    return <actual.OrderCard {...props} />;
  } };
});

const order: Order = {
  id: 'order /1', logical_order_id: 'order /1', version_id: 'B', current_version_id: 'B', paid_version_id: null,
  status: 'awaiting_payment', consent: 'confirmed', refunds: [],
  snapshot: {
    local_order_id: 'order /1', logical_order_id: 'order /1', version_id: 'B', external_order_id: 'external-B', integration_version_id: 'integration',
    lines: [{ product_id: 'p', name: 'Товар B', quantity: 1, unit_price: { minor: '12300', currency: 'RUB' }, line_total: { minor: '12300', currency: 'RUB' } }],
    fulfillment: { method: 'pickup' }, total: { minor: '12300', currency: 'RUB' },
    reservation: { reservation_id: 'reserve-B', status: 'active', expires_at: '2026-01-02T00:00:00Z' }, prepared_at: '2026-01-01T00:00:00Z'
  }
};
const attempt: NonNullable<Order['attempt']> = {
  id: 'attempt-B', order_id: order.id, logical_order_id: order.id, version_id: 'B', order_version_id: 'B',
  status: 'pending', amount: { minor: '12300', currency: 'RUB' }, payment_url: 'https://yookassa.ru/checkout'
};
function stateFor(currentOrder: Order = order): State {
  return {
    session: { expires_at: '2026-01-02T00:00:00Z', dialogue_retention_days: 30 },
    conversation: { id: 'conversation', messages: [] }, cart: { id: 'cart', revision: 0, items: [] }, orders: [currentOrder],
    capabilities: { price_history: false, checkout_available: true, checkout_reason: '' }
  };
}

describe('mounted widget payment handler', () => {
  let root: Root;
  let container: TestNode;
  let serverState: State;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  const currentCard = () => observeOrderCard.mock.calls.at(-1)![0];
  const paymentPosts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

  beforeEach(() => {
    vi.useFakeTimers();
    observeOrderCard.mockClear();
    const document = new TestDocument();
    container = document.createElement('div');
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', document.defaultView);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('crypto', { randomUUID: () => '12345678-1234-4234-8234-123456789abc' });
    serverState = stateFor();
    fetchMock = vi.fn<typeof fetch>(async path => new Response(JSON.stringify(path === '/api/session/state' ? serverState : {})));
    vi.stubGlobal('fetch', fetchMock);
    root = createRoot(container as unknown as HTMLElement);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  async function mount() {
    const Widget = widget.component;
    await act(async () => root.render(<Widget />));
  }

  it.each([false, undefined])('does not POST when server checkout availability is %s', async available => {
    // Missing availability is deliberately malformed runtime data, not a new contract field.
    serverState.capabilities = { ...serverState.capabilities, checkout_available: available as boolean, checkout_reason: 'MCP не проверен' };
    await mount();
    expect(container.textContent).toContain('Оформление недоступно: MCP не проверен');
    expect(container.textContent).not.toContain('Получить ссылку для оплаты');
    expect(currentCard().checkoutAvailable).toBe(available);
    await act(async () => currentCard().onPayment(currentCard().order));
    expect(paymentPosts()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not POST for snapshot A when current is B, even with confirmed consent', async () => {
    serverState = stateFor({ ...order, snapshot: { ...order.snapshot, version_id: 'A' } });
    await mount();
    expect(container.textContent).toContain('Версия изменилась. Обновите текущую карту и подтвердите согласие заново.');
    expect(container.textContent).not.toContain('Получить ссылку для оплаты');
    await act(async () => currentCard().onPayment(currentCard().order));
    expect(paymentPosts()).toEqual([]);
  });

  it.each(['none', 'declined'] as const)('does not POST without confirmed server consent (%s)', async consent => {
    serverState = stateFor({ ...order, consent });
    await mount();
    expect(container.textContent).not.toContain('Получить ссылку для оплаты');
    await act(async () => currentCard().onPayment(currentCard().order));
    expect(paymentPosts()).toEqual([]);
  });

  it.each(['', undefined])('does not treat two missing version identifiers (%s) as a match', async version => {
    serverState = stateFor({ ...order, current_version_id: version as string, snapshot: { ...order.snapshot, version_id: version as string } });
    await mount();
    expect(container.textContent).not.toContain('Получить ссылку для оплаты');
    await act(async () => currentCard().onPayment(currentCard().order));
    expect(paymentPosts()).toEqual([]);
  });

  it.each([
    { name: 'checkout becomes unavailable', next: () => ({ ...stateFor(), capabilities: { ...stateFor().capabilities, checkout_available: false, checkout_reason: 'MCP не проверен' } }) },
    { name: 'current version changes', next: () => stateFor({ ...order, current_version_id: 'C', version_id: 'C', snapshot: { ...order.snapshot, version_id: 'C' } }) },
    { name: 'consent is revoked', next: () => stateFor({ ...order, consent: 'none' }) },
    { name: 'an attempt already exists', next: () => stateFor({ ...order, attempt }) },
    { name: 'order is absent', next: () => ({ ...stateFor(), orders: [] }) }
  ])('rechecks retained callbacks against authoritative polling when $name', async ({ next }) => {
    await mount();
    const oldCard = currentCard();
    expect(container.textContent).toContain('Получить ссылку для оплаты');
    serverState = next();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await act(async () => oldCard.onPayment(oldCard.order));
    expect(paymentPosts()).toEqual([]);
  });

  it('rejects a retained payment callback after the server expires the session', async () => {
    await mount();
    const oldCard = currentCard();
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(container.textContent).toContain('Начните новый диалог, чтобы продолжить.');
    await act(async () => oldCard.onPayment(oldCard.order));
    expect(paymentPosts()).toEqual([]);
  });

  it('posts the current confirmed version once, then restores the saved link by GET on remount', async () => {
    await mount();
    expect(container.textContent).toContain('Получить ссылку для оплаты');
    expect(container.textContent).not.toContain('Оплатить в ЮKassa');
    serverState = stateFor({ ...order, attempt });
    const card = currentCard();
    await act(async () => card.onPayment(card.order));
    expect(paymentPosts()).toEqual([[
      '/api/orders/order%20%2F1/payment', {
        credentials: 'same-origin', method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version_id: 'B', operation_key: '12345678-1234-4234-8234-123456789abc' })
      }
    ]]);
    expect(container.findByAttribute('href', 'https://yookassa.ru/checkout')).toBeDefined();
    expect(container.textContent).not.toContain('Получить ссылку для оплаты');
    await act(async () => root.unmount());
    root = createRoot(container as unknown as HTMLElement);
    await mount();
    expect(container.findByAttribute('href', 'https://yookassa.ru/checkout')).toBeDefined();
    expect(paymentPosts()).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([path]) => path === '/api/session/state')).toHaveLength(3);
  });
});
