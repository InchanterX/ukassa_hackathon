/* Browser component check with mocked HTTP seams, not server/E2E evidence.
 * Serve web/ with Vite, then run with an existing Playwright installation:
 * PLAYWRIGHT_MODULE=/path/to/playwright node web/src/operator/browser-check.cjs
 * Optional: OPERATOR_UI_ORIGIN and OPERATOR_UI_ARTIFACTS (screenshots).
 * Kept separate from Vitest so the app needs no new browser dependency.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.OPERATOR_UI_ORIGIN || 'http://127.0.0.1:4173';
const artifacts = process.env.OPERATOR_UI_ARTIFACTS;

async function check() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const requests = [];
  let authenticated = false;
  let loginFails = false;
  let activationFailure = 0;
  let nextCandidate = 'B';
  let versions = [];
  let active = 'A';
  const fixture = id => ({ version_id: id, state: 'candidate', openapi_hash: 'a'.repeat(64), plan_digest: 'b'.repeat(64), api_version: '2',
    plan: { schema_version: 1, openapi_sha256: 'a'.repeat(64), capabilities: { search_products: { enabled: true, depends_on: [] } },
      operations: { search_products: { steps: [{ id: 'search', operation_id: 'findProducts', request: {} }], output: { source: 'literal', value: {} } } } },
    capabilities: [{ name: 'search_products', status: 'healthy', depends_on: [] },
      { name: 'checkout', status: 'suspended', depends_on: ['prepare_order'], reason: 'response drift' },
      { name: 'price_history', status: 'unsupported', depends_on: [], reason: 'not documented' }],
    diagnostics: [{ severity: 'warning', code: 'mapping_warning', message: '<script>external()</script>', step_id: 'search', field: '/output' }],
  });
  versions.push({ ...fixture('A'), state: 'active' });
  const response = (route, value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const body = request.postData() ? request.postDataJSON() : undefined;
    requests.push({ path, method, body });
    const denied = status => response(route, { error: { message: 'credential=must-not-render' } }, status);
    if (path === '/api/operator/login') {
      if (loginFails) return denied(401);
      assert.deepEqual(body, { password: 'component-password' });
      authenticated = true;
      return response(route, { role: 'operator', expires_at: '2030-01-01T00:00:00Z' });
    }
    if (!authenticated) return denied(401);
    if (path === '/api/operator/logout') { authenticated = false; return route.fulfill({ status: 204 }); }
    if (path === '/api/operator/integration/versions') return response(route, { versions, active_version_id: active });
    if (path === '/api/operator/integration/sources') return response(route, body);
    if (path === '/api/operator/integration/candidates') {
      const candidate = fixture(body.action === 'edit' ? 'C' : nextCandidate);
      if (body.action === 'edit') { assert.equal(body.base_version_id, 'B'); candidate.plan = body.plan; candidate.plan_digest = 'c'.repeat(64); }
      versions.push(candidate);
      return response(route, candidate, 201);
    }
    if (path === '/api/operator/integration/activate') {
      const candidate = versions.find(v => v.version_id === body.version_id);
      assert.deepEqual(body, { version_id: candidate.version_id, openapi_hash: candidate.openapi_hash, plan_digest: candidate.plan_digest });
      if (activationFailure) return denied(activationFailure);
      active = candidate.version_id;
      versions = versions.map(v => ({ ...v, state: v.version_id === active ? 'active' : v.state === 'active' ? 'candidate' : v.state }));
      return response(route, versions.find(v => v.version_id === active));
    }
    if (path.endsWith('/reject')) {
      assert.equal(method, 'POST'); assert.equal(body, undefined);
      const id = decodeURIComponent(path.split('/').at(-2));
      versions = versions.map(v => v.version_id === id ? { ...v, state: 'rejected' } : v);
      return response(route, versions.find(v => v.version_id === id));
    }
    if (path.startsWith('/api/operator/integration/versions/')) return response(route, versions.find(v => v.version_id === decodeURIComponent(path.split('/').at(-1))));
    if (path === '/api/operator/review') return response(route, { cases: [{ order_id: 'order-1', logical_order_id: 'order-1', version_id: 'paid-A', paid_version_id: 'paid-A',
      status: 'requires_review', amount: { minor: '9007199254740993', currency: 'RUB' }, reason: '<img src=x onerror=external()> reserve expired' }] });
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const visible = async text => page.getByText(text, { exact: false }).first().waitFor({ state: 'visible' });
  const activeVersion = () => page.getByRole('heading', { name: 'Версии интеграции', exact: true }).locator('..').locator('strong');
  const mutationCount = () => requests.filter(r => r.method !== 'GET').length;
  const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  const screenshot = async name => { if (artifacts) { await fs.mkdir(artifacts, { recursive: true }); await page.screenshot({ path: `${artifacts}/${name}.png`, fullPage: true }); } };
  const login = async () => {
    await page.getByLabel('Пароль оператора').fill('component-password');
    await page.keyboard.press('Tab');
    assert.equal(await button('Войти').evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Enter');
    await visible('Сессия оператора активна');
  };
  try {
    await page.goto(origin);
    await visible('Отдельный вход');
    assert.equal(await page.getByRole('heading', { name: 'Источники интеграции' }).count(), 0);
    assert.deepEqual(requests.map(r => r.path), ['/api/operator/integration/versions']);
    await screenshot('login-desktop');
    loginFails = true;
    await page.getByLabel('Пароль оператора').fill('component-password');
    await button('Войти').click();
    await visible('Нет доступа');
    assert.equal(await page.getByLabel('Пароль оператора').inputValue(), '');
    assert.equal(await page.getByText('credential=must-not-render').count(), 0);
    loginFails = false;
    await login();
    console.log('PASS local login and guest controls');
    assert.equal(await activeVersion().innerText(), 'A');
    await page.getByLabel('URL API магазина', { exact: true }).fill('https://store.example');
    await page.getByLabel('URL OpenAPI', { exact: true }).fill('https://store.example/openapi.json');
    await page.getByLabel('URL документации', { exact: false }).fill('https://store.example/docs');
    await page.getByLabel('Разрешённые URL API', { exact: false }).fill('https://store.example\nhttps://other.example');
    await page.getByLabel('Разрешённые URL источников', { exact: false }).fill('https://store.example');
    await button('Сохранить источники').click();
    await visible('Источники сохранены');
    assert.deepEqual(requests.find(r => r.method === 'PUT').body, { store_api_url: 'https://store.example', openapi_url: 'https://store.example/openapi.json', docs_urls: ['https://store.example/docs'],
      allowed_api_urls: ['https://store.example', 'https://other.example'], allowed_source_urls: ['https://store.example'], allow_internal_addresses: false });
    await button('Создать кандидата').focus();
    await page.keyboard.press('Space');
    await visible('Отчёт версии B');
    console.log('PASS source allowlists and candidate generation');
    assert.equal(await activeVersion().innerText(), 'A');
    const editor = page.getByLabel('План сопоставлений (JSON)', { exact: true });
    const oldPlan = await editor.inputValue();
    const beforeEdit = mutationCount();
    await editor.fill('{');
    assert.equal(await button('Активировать эту версию').isDisabled(), true);
    await button('Создать исправленную версию').click();
    await visible('План должен быть корректным JSON');
    assert.equal(mutationCount(), beforeEdit);
    const changed = JSON.parse(oldPlan); changed.operations.search_products.steps[0].operation_id = 'findUpdatedProducts';
    await editor.fill(JSON.stringify(changed));
    await button('Создать исправленную версию').click();
    await visible('Отчёт версии C');
    assert.deepEqual(requests.filter(r => r.path.endsWith('/candidates')).at(-1).body, { action: 'edit', base_version_id: 'B', plan: changed });
    console.log('PASS edit and saved tuple guard');
    activationFailure = 409;
    await button('Активировать эту версию').click();
    await visible('Конфликт или устаревшая версия');
    assert.equal(await activeVersion().innerText(), 'A');
    assert.equal(await button('Активировать эту версию').isDisabled(), true);
    assert.equal(await page.getByText('credential=must-not-render').count(), 0);
    await button('Обновить отчёт').click();
    await button('Активировать эту версию').waitFor({ state: 'visible' });
    await page.waitForFunction(() => [...document.querySelectorAll('button')].find(el => el.textContent === 'Активировать эту версию')?.disabled === false);
    activationFailure = 504;
    const beforeUnknown = requests.filter(r => r.path.endsWith('/activate')).length;
    await button('Активировать эту версию').click();
    await visible('Результат неизвестен');
    assert.equal(requests.filter(r => r.path.endsWith('/activate')).length, beforeUnknown + 1);
    assert.equal(await activeVersion().innerText(), 'A');
    assert.equal(await button('Активировать эту версию').isDisabled(), true);
    await button('Обновить отчёт').click();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].find(el => el.textContent === 'Активировать эту версию')?.disabled === false);
    activationFailure = 0;
    await button('Активировать эту версию').click();
    await visible('Версия активирована');
    assert.equal(await activeVersion().innerText(), 'C');
    console.log('PASS conflict/unknown recovery and exact activation');
    nextCandidate = 'D';
    await button('Создать кандидата').click();
    await visible('Отчёт версии D');
    await button('Отклонить кандидата').click();
    await visible('Кандидат отклонён');
    assert.equal(await activeVersion().innerText(), 'C');
    assert.equal(await button('Активировать эту версию').isDisabled(), true);
    console.log('PASS rejection preserves active C');
    await button('Открыть C').click();
    await visible('search_products: healthy');
    await visible('checkout: suspended');
    await visible('price_history: unsupported');
    await button('Загрузить случаи').click();
    await visible('оплаченная версия paid-A');
    await visible('9007199254740993 RUB');
    await visible('requires_review');
    assert.equal(await page.locator('img, script[src="x"]').count(), 0);
    assert.equal(await page.getByRole('button', { name: /возврат|SSO|iframe/i }).count(), 0);
    assert.deepEqual(await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage)]), [[], []]);
    console.log('PASS capability health and paid review');
    await noOverflow();
    await screenshot('report-desktop');
    await page.setViewportSize({ width: 320, height: 740 });
    await noOverflow();
    await screenshot('report-narrow');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => { document.body.style.zoom = '2'; });
    await noOverflow();
    await screenshot('report-zoom');
    await page.evaluate(() => { document.body.style.zoom = ''; });
    // Expiration removes the entire protected cabinet, including paid cases.
    authenticated = false;
    await button('Обновить список').click();
    await visible('Отдельный вход');
    assert.equal(await page.getByRole('heading', { name: 'Источники интеграции' }).count(), 0);
    assert.equal(await page.getByText('оплаченная версия paid-A', { exact: false }).count(), 0);
    await login();
    assert.equal(await page.getByLabel('URL API магазина', { exact: true }).inputValue(), '');
    await button('Выйти').click();
    await visible('Отдельный вход');
    assert.equal(await page.getByRole('heading', { name: /Отчёт версии/ }).count(), 0);
    assert.deepEqual(pageErrors, []);
    console.log('PASS browser component flow: guest/login, allowlists, edit/tuple, conflict/unknown, reject/active, health, paid review, expiry/logout, keyboard, 1280/320/200% layout');
  } catch (error) {
    await screenshot('failure');
    console.error('Browser check stopped at:', await page.locator('h3').allTextContents());
    throw error;
  } finally { await browser.close(); }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
