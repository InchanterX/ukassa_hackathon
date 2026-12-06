import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '../../../server/src/generated/store-tools';
import type { components } from '../../../server/src/generated/browser-api';
import { Products } from './components';
import { TestDocument, type TestNode } from './test-dom';
import widget from './index';

const product: Product = { product_id: 'p /1', name: 'Товар', price: { minor: '12300', currency: 'RUB' }, availability: 'available', url: 'https://shop.example/p' };
const history = { product_id: product.product_id, points: [{ date: '2026-01-01T00:00:00Z', price: { minor: '12000', currency: 'RUB' } }] };

describe('mounted widget product contracts', () => {
  let root: Root;
  let container: TestNode;
  let fetchHistory: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    const document = new TestDocument();
    container = document.createElement('div');
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', document.defaultView);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fetchHistory = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchHistory);
    root = createRoot(container as unknown as HTMLElement);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('displays Q21 cross-origin product records from the actual State contract without host fields', async () => {
    const state: components['schemas']['State'] = {
      session: { expires_at: '2026-01-02T00:00:00Z', dialogue_retention_days: 30 },
      conversation: { id: 'conversation', messages: [{ id: 'message', role: 'assistant', text: 'Товар из магазина', created_at: '2026-01-01T00:00:00Z',
        product_view: { result_id: 'result', expires_at: '2026-01-02T00:00:00Z', products: [{ ...product, image_url: 'https://cdn.shop.example/p.png' }] } }] },
      cart: { id: 'cart', revision: 0, items: [] }, orders: [],
      capabilities: { price_history: false, checkout_available: false, checkout_reason: 'MCP не проверен' }
    };
    fetchHistory.mockResolvedValue(new Response(JSON.stringify(state)));
    const Widget = widget.component;
    await act(async () => root.render(<Widget />));
    expect(container.findByAttribute('href', 'https://shop.example/p')).toBeDefined();
    expect(container.findByAttribute('src', 'https://cdn.shop.example/p.png')).toBeDefined();
    expect(container.textContent).toContain('Оформление недоступно: MCP не проверен');
    expect(container.textContent).not.toContain('Нет изображения');
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    expect(fetchHistory).toHaveBeenCalledWith('/api/session/state', { credentials: 'same-origin' });
  });

  it.each([
    { name: 'URL changes', next: { ...product, image_url: 'https://cdn.shop.example/second.png' } },
    { name: 'product changes with the same URL', next: { ...product, product_id: 'p-2', image_url: 'https://cdn.shop.example/first.png' } }
  ])('replaces a failed safe image with a placeholder and resets when $name', async ({ next }) => {
    await act(async () => root.render(<Products products={[{ ...product, image_url: 'https://cdn.shop.example/first.png' }]} />));
    const firstImage = container.findByAttribute('src', 'https://cdn.shop.example/first.png');
    expect(firstImage).toBeDefined();
    await act(async () => { firstImage?.dispatchEvent(new Event('error')); });
    expect(container.findByLabel('Нет изображения')).toBeDefined();
    expect(container.findByAttribute('src', 'https://cdn.shop.example/first.png')).toBeUndefined();
    await act(async () => root.render(<Products products={[next]} />));
    expect(container.findByAttribute('src', next.image_url)).toBeDefined();
    expect(container.findByLabel('Нет изображения')).toBeUndefined();
    // Returning to the original record must also retry its image, rather than
    // retain an error from a previously unmounted product/URL.
    await act(async () => root.render(<Products products={[{ ...product, image_url: 'https://cdn.shop.example/first.png' }]} />));
    expect(container.findByAttribute('src', 'https://cdn.shop.example/first.png')).toBeDefined();
    expect(container.findByLabel('Нет изображения')).toBeUndefined();
  });

  it('fetches owner-bound history and displays the dated Money and chart when enabled', async () => {
    fetchHistory.mockResolvedValue(new Response(JSON.stringify(history)));
    await act(async () => root.render(<Products products={[product]} resultId="result /1" historyEnabled />));
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    expect(fetchHistory).toHaveBeenCalledWith('/api/results/result%20%2F1/products/p%20%2F1/price-history', expect.objectContaining({ credentials: 'same-origin', signal: expect.any(AbortSignal) }));
    expect(container.findByLabel('График истории цены')).toBeDefined();
    expect(container.textContent).toContain('2026-01-01T00:00:00Z: 12 000 коп. RUB');
  });

  it.each([false, true])('never fetches or renders history with flag off (cached data: %s)', async cached => {
    fetchHistory.mockResolvedValue(new Response(JSON.stringify(history)));
    await act(async () => root.render(<Products products={[product]} resultId="result" historyEnabled={false} historyByProduct={cached ? { [product.product_id]: history } : undefined} />));
    expect(fetchHistory).not.toHaveBeenCalled();
    expect(container.findByLabel('График истории цены')).toBeUndefined();
    expect(container.textContent).not.toContain('История цены');
  });

  it.each([
    { name: 'unavailable capability', response: () => new Response('{}', { status: 409 }) },
    { name: 'expired result', response: () => new Response('{}', { status: 410 }) },
    { name: 'empty points', response: () => new Response(JSON.stringify({ ...history, points: [] })) },
    { name: 'wrong product', response: () => new Response(JSON.stringify({ ...history, product_id: 'other' })) },
    { name: 'wrong currency', response: () => new Response(JSON.stringify({ ...history, points: [{ ...history.points[0], price: { minor: '100', currency: 'USD' } }] })) },
    { name: 'invalid date', response: () => new Response(JSON.stringify({ ...history, points: [{ ...history.points[0], date: 'bad' }] })) }
  ])('hides the graph when enabled but history has $name', async ({ response }) => {
    fetchHistory.mockResolvedValue(response());
    await act(async () => root.render(<Products products={[product]} resultId="result" historyEnabled />));
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    expect(container.findByLabel('График истории цены')).toBeUndefined();
    expect(container.textContent).not.toContain('История цены');
    expect(container.textContent).toContain('12 300 коп. RUB');
  });

  it('removes a visible graph when the flag is turned off, without another request', async () => {
    fetchHistory.mockResolvedValue(new Response(JSON.stringify(history)));
    await act(async () => root.render(<Products products={[product]} resultId="result" historyEnabled />));
    expect(container.findByLabel('График истории цены')).toBeDefined();
    const signal = fetchHistory.mock.calls[0][1]?.signal;
    await act(async () => root.render(<Products products={[product]} resultId="result" historyEnabled={false} />));
    expect(signal?.aborted).toBe(true);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    expect(container.findByLabel('График истории цены')).toBeUndefined();
  });
});
