#!/usr/bin/env node
// Display-gate D5 screenshot runner: boots the LNbits stub + the built Worker
// against the shared fixture state (.wrangler/display-state, same --persist-to
// as preview:display), captures the D2 matrix (150 planned shots), runs the
// non-screenshot checks, and writes artifacts/display/runs/report.{json,md}.
// Group A key-page baselines also land in test/display/baseline/ as PNG (≤10MB total);
// failed cells are diverted to artifacts/display/failures/ and never enter the baseline.
// LOCAL ONLY: fixed 127.0.0.1:8792/8793; refuses --remote.
// Usage: npm run build && npm run display:shoot

import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

if (process.argv.includes('--remote')) {
  console.error('Refusing to run: display screenshots are LOCAL-ONLY.');
  process.exit(2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const STATE_DIR = process.env.DISPLAY_STATE_DIR ?? resolve(root, '.wrangler/display-state');
const BASE = 'http://127.0.0.1:8792';
const runsDir = resolve(root, 'artifacts/display/runs');
const shotsDir = resolve(runsDir, 'shots');
const baselineDir = resolve(root, 'test/display/baseline');
const failuresDir = resolve(root, 'artifacts/display/failures');
mkdirSync(shotsDir, { recursive: true });
mkdirSync(baselineDir, { recursive: true });
mkdirSync(failuresDir, { recursive: true });

const VIEWPORTS = { 360: { width: 360, height: 740 }, 768: { width: 768, height: 1024 }, 1280: { width: 1280, height: 800 } };
const results = [];
const checks = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => { throw new Error(msg); };

function fixtures(...args) {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', resolve(root, 'test/display/fixtures.mjs'), ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, DISPLAY_STATE_DIR: STATE_DIR },
  });
  if (r.status !== 0) fail(`fixtures ${args.join(' ')} failed:\n${r.stderr ?? ''}${r.stdout ?? ''}`);
  return (r.stdout ?? '').trim();
}
function runSql(sql) {
  const r = spawnSync(process.execPath, [WRANGLER, 'd1', 'execute', 'DB', '--local', '--persist-to', STATE_DIR, '--command', sql], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) fail(`sql failed: ${sql}\n${(r.stderr ?? '').slice(-800)}`);
}
function d1Scalar(sql, column) {
  const r = spawnSync(process.execPath, [WRANGLER, 'd1', 'execute', 'DB', '--local', '--persist-to', STATE_DIR, '--command', sql, '--json'], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) fail(`d1 query failed: ${sql}`);
  return JSON.parse(r.stdout)[0].results[0]?.[column];
}
function curlJson(path, { method = 'GET', headers = [], data } = {}) {
  const bodyFile = resolve(runsDir, 'api.body');
  const args = ['--silent', '--show-error', '--max-time', '30', '-o', bodyFile, '-w', '%{http_code}'];
  if (method !== 'GET') args.push('-X', method);
  for (const h of headers) args.push('-H', h);
  if (data != null) args.push('--data-binary', data);
  args.push(BASE + path);
  const r = spawnSync('curl', args, { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`curl ${method} ${path} exited ${r.status}`);
  const body = existsSync(bodyFile) ? readFileSync(bodyFile, 'utf8') : '';
  let json = null;
  try { json = JSON.parse(body); } catch { /* html */ }
  return { status: Number(r.stdout), body, json };
}

let worker = null;
let stub = null;
let browser;
function spawnWorker() {
  const fd = openSync(resolve(runsDir, 'preview-shoot.log'), 'a');
  worker = spawn(process.execPath, [WRANGLER, 'dev', '-c', 'dist/server/wrangler.json', '--persist-to', STATE_DIR,
    '--port', '8792', '--ip', '127.0.0.1',
    '--var', 'CANONICAL_ORIGIN:https://canonical.example',
    '--var', 'AUTH_SECRET:display-fixture-auth-secret',
    '--var', 'SECRETS_KEK:display-fixture-kek-not-secret-0001'],
  { cwd: root, env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false' }, stdio: ['ignore', fd, fd] });
}
function spawnStub() {
  stub = spawn(process.execPath, [resolve(root, 'test/display/lnbits-stub.mjs')], { cwd: root, stdio: 'ignore' });
}
async function waitReady() {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (worker.exitCode !== null) fail('worker exited during startup');
    const r = spawnSync('curl', ['-s', '--max-time', '15', `${BASE}/api/health`], { encoding: 'utf8' });
    if ((r.stdout ?? '').includes('"ok"')) return;
    await sleep(1_000);
  }
  fail('worker not ready after 60s');
}
async function restartWorker() {
  if (worker) worker.kill('SIGKILL');
  await sleep(500);
  spawnWorker();
  await waitReady();
}
function stopAll() {
  for (const p of [worker, stub]) if (p && p.exitCode === null) p.kill('SIGKILL');
}

async function shot(spec) {
  const { id, group, url, viewport = 1280, js = true, baseline = false, expectText = [], setup, navigated = false, fileUrl } = spec;
  const failures = [];
  let status = 0;
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], javaScriptEnabled: js });
  const page = await context.newPage();
  console.log(`SHOT ${id} (${group}) ${url ?? fileUrl ?? '(navigated)'}`);
  try {
    if (setup) await setup(page, context);
    if (!navigated) {
      let resp = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          resp = await page.goto(fileUrl ?? BASE + url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
          break;
        } catch (e) {
          failures.push(`goto(attempt${attempt}): ${e.message}`);
          if (attempt === 1 && !fileUrl) await restartWorker().catch(() => {});
        }
      }
      status = resp ? resp.status() : 0;
      if (!resp) {
        results.push({ id, group, ok: false, status, failures, file: null });
        return;
      }
    } else {
      status = page.url().includes('127.0.0.1') ? 200 : 0;
    }
    await page.waitForTimeout(350);
    if (js) {
      const bodyText = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      for (const t of expectText) if (!bodyText.toLowerCase().includes(t.toLowerCase())) failures.push(`missing text: ${t}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth).catch(() => 0);
      if (overflow > 1) failures.push(`horizontal overflow ${overflow}px`);
      const broken = await page.evaluate(() => [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length).catch(() => 0);
      if (broken > 0) failures.push(`broken images: ${broken}`);
    } else {
      const html = await page.content().catch(() => '');
      for (const t of expectText) if (!html.includes(t)) failures.push(`missing html: ${t}`);
    }
    const failedBaseline = baseline && failures.length > 0;
    const file = failedBaseline
      ? resolve(failuresDir, `${id}.png`)
      : baseline
        ? resolve(baselineDir, `${id}.png`)
        : resolve(shotsDir, `${id}.png`);
    await page.screenshot({ path: file, type: 'png' });
    results.push({ id, group, ok: failures.length === 0, status, failures, file: failedBaseline ? `artifacts/display/failures/${id}.png` : baseline ? `test/display/baseline/${id}.png` : `artifacts/display/runs/shots/${id}.png` });
  } catch (error) {
    results.push({ id, group, ok: false, status, failures: [...failures, String(error?.message ?? error)], file: null });
    if (worker && worker.exitCode !== null) await restartWorker().catch(() => {});
  } finally {
    await context.close().catch(() => {});
  }
}

const fullLocales = (make, id, group, opts = {}) => [
  ...[360, 768, 1280].map((vp) => ({ id: `${id}-ja-${vp}`, group, url: make('ja'), viewport: vp, ...opts })),
  ...['en', 'de', 'pt-BR'].flatMap((loc) => [360, 1280].map((vp) => ({ id: `${id}-${loc}-${vp}`, group, url: make(loc), viewport: vp, ...opts }))),
];

async function adminLogin(page) {
  await page.goto(`${BASE}/admin/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="password"]', 'display-fixture-password');
  await Promise.all([
    page.waitForURL(/\/admin(\?.*)?$/, { timeout: 15_000 }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);
  await page.waitForTimeout(300);
}
async function firstEditHref(page, listUrl, pattern) {
  await page.goto(BASE + listUrl, { waitUntil: 'domcontentloaded' });
  const hrefs = await page.locator(`a[href*="${pattern}"]`).evaluateAll((els) => els.map((e) => e.getAttribute('href')));
  const hit = hrefs.find((h) => h && pattern.test(h));
  return hit ? (hit.startsWith('http') ? new URL(hit).pathname : hit) : null;
}
async function fillAddress(page, country = 'JP') {
  await page.fill('input[name="email"]', 'buyer@example.com');
  await page.fill('input[name="name"]', 'Display Fixture');
  await page.fill('input[name="line1"]', '1 Test St');
  await page.fill('input[name="city"]', 'Testville');
  await page.fill('input[name="postal"]', '12345');
  await page.selectOption('select[name="country"]', country).catch(async () => {
    await page.evaluate((c) => {
      const sel = document.querySelector('select[name="country"]');
      if (sel && !sel.querySelector(`option[value="${c}"]`)) {
        const o = document.createElement('option'); o.value = c; o.textContent = c; sel.appendChild(o);
      }
      if (sel) { sel.value = c; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    }, country);
  });
  await page.click('button[type="submit"]');
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForTimeout(400);
}
const addVariantToCart = async (page, context) => {
  await context.request.post(`${BASE}/api/cart`, {
    headers: { 'x-partial': '1', origin: BASE },
    form: { _action: 'add', product_id: 'prod_00000000d4', variant_id: 'var_00000000d1', qty: '1' },
    failOnStatusCode: false,
  });
};

async function main() {
  rmSync(resolve(runsDir, 'report.md'), { force: true });
  rmSync(resolve(runsDir, 'report.json'), { force: true });
  rmSync(shotsDir, { recursive: true, force: true });
  mkdirSync(shotsDir, { recursive: true });
  rmSync(baselineDir, { recursive: true, force: true });
  mkdirSync(baselineDir, { recursive: true });
  fixtures('init');
  spawnStub();
  spawnWorker();
  await waitReady();
  browser = await chromium.launch();
  const sampleTeeId = d1Scalar("SELECT public_id FROM products WHERE slug='sample-tee'", 'public_id');

  // Email artifacts rendered by the vitest render test (H/C7 source files).
  spawnSync('npx', ['vitest', 'run', 'test/display/email-render.test.mjs'], { cwd: root, encoding: 'utf8' });

  const demoCheckout = (items, country = 'US') => {
    // Fixture state persists across runs: settled orders permanently consume
    // variant stock, so restock before every demo checkout (409 otherwise).
    runSql(`UPDATE product_variants SET stock=100 WHERE public_id='var_00000000d1'; UPDATE products SET stock=100 WHERE slug='disp-variant-tee';`);
    const res = curlJson('/api/checkout', {
      method: 'POST',
      headers: ['content-type: application/json', `origin: ${BASE}`],
      data: JSON.stringify({ items, method: 'demo', ship_to: { email: 'buyer@example.com', name: 'Display Fixture', line1: '1 Test St', city: 'Testville', postal: '12345', country } }),
    });
    if (!(res.status >= 200 && res.status < 300)) fail(`demo checkout HTTP ${res.status}: ${res.body.slice(0, 200)}`);
    return res;
  };
  const variantItem = [{ slug: 'disp-variant-tee', quantity: 1, variant_id: 'var_00000000d1' }];
  const settleToken = (token) => curlJson(`/ja/pay/${token}`, {
    method: 'POST',
    headers: ['content-type: application/x-www-form-urlencoded', `origin: ${BASE}`],
    data: new URLSearchParams({ outcome: 'approve', email: 'buyer@example.com' }).toString(),
  });
  const tokenOf = (checkout) => new URL(checkout.json.checkout_url).pathname.split('/pay/')[1];

  // G4 empty-orders first (before any demo order exists in this run's later groups;
  // init on a reused state dir may already contain orders, so clear explicitly).
  fixtures('state', 'clear-orders');
  await shot({ id: 'G4-orders-empty', group: 'G', url: '/admin/orders', viewport: 1280, setup: adminLogin });

  // Orders for A6/A7/E2/B11 flows.
  const settled = demoCheckout(variantItem);
  const orderToken = tokenOf(settled);
  settleToken(orderToken);
  const pending = demoCheckout(variantItem);
  const payToken = tokenOf(pending);

  // ---- A: key-page baselines (63) ----
  for (const s of fullLocales((l) => `/${l}/`, 'A1-home', 'A', { baseline: true })) await shot(s);
  for (const s of fullLocales((l) => `/${l}/products`, 'A2-plp', 'A', { baseline: true })) await shot(s);
  for (const s of fullLocales((l) => `/${l}/products/disp-variant-tee`, 'A3-pdp', 'A', { baseline: true })) await shot(s);
  for (const s of fullLocales((l) => `/${l}/cart`, 'A4-cart', 'A', { baseline: true, setup: addVariantToCart })) await shot(s);
  for (const s of fullLocales((l) => `/${l}/checkout?method=lightning&product_id=prod_00000000d4`, 'A5-checkout', 'A', { baseline: true })) await shot(s);
  for (const s of fullLocales((l) => `/${l}/order/${orderToken}`, 'A6-order', 'A', { baseline: true })) await shot(s);
  for (const s of fullLocales((l) => `/${l}/pay/${payToken}`, 'A7-pay', 'A', { baseline: true })) await shot(s);

  // ---- B: states ----
  await shot({ id: 'B1-pdp-digital', group: 'B', url: '/ja/products/disp-digital-guide', viewport: 1280, expectText: ['Digital Guide'] });
  await shot({ id: 'B1-pdp-digital-m', group: 'B', url: '/ja/products/disp-digital-guide', viewport: 360, expectText: ['Digital Guide'] });
  await shot({ id: 'B2-pdp-missing-weight', group: 'B', url: '/ja/products/sample-tee', viewport: 1280, expectText: ['Sample Tee'] });
  await shot({ id: 'B3-pdp-soldout', group: 'B', url: '/ja/products/disp-sold-out-tee', viewport: 1280, expectText: ['Sold Out'] });
  await shot({ id: 'B4-pdp-long-ja', group: 'B', url: '/ja/products/disp-long-name-item', viewport: 1280 });
  await shot({ id: 'B4-pdp-long-de', group: 'B', url: '/de/products/disp-long-name-item', viewport: 1280 });
  await shot({ id: 'B5-pdp-no-image', group: 'B', url: '/ja/products/disp-no-image-item', viewport: 1280 });
  await shot({ id: 'B6-plp-long-name', group: 'B', url: '/ja/products', viewport: 1280, expectText: ['Very Long Product Name'] });
  await shot({ id: 'B7-plp-soldout', group: 'B', url: '/ja/products', viewport: 1280, expectText: ['Sold Out Tee'] });
  fixtures('state', 'empty-catalog');
  await shot({ id: 'B8-home-empty', group: 'B', url: '/ja/', viewport: 1280 });
  await shot({ id: 'B8-plp-empty', group: 'B', url: '/ja/products', viewport: 1280 });
  fixtures('state', 'restore-catalog');
  await shot({ id: 'B9-cart-empty', group: 'B', url: '/ja/cart', viewport: 1280 });
  await shot({ id: 'B10-cart-multi', group: 'B', url: '/ja/cart', viewport: 1280, setup: async (page, context) => {
    await context.request.post(`${BASE}/api/cart`, { headers: { 'x-partial': '1', origin: BASE }, form: { _action: 'add', product_id: 'prod_00000000d4', variant_id: 'var_00000000d1', extra: 'xtra_00000000e1', qty: '2' }, failOnStatusCode: false });
  }, expectText: ['Variant Tee'] });
  const discounted = fixtures('state', 'order-discounted');
  const discountedPath = discounted.split(BASE)[1]?.trim().split(/\s/)[0];
  await shot({ id: 'B11-alt-admin-discount', group: 'B', url: discountedPath, viewport: 1280, setup: adminLogin, expectText: ['Discount'] });

  // ---- C: tax modes ----
  fixtures('tax', 'exclusive');
  await shot({ id: 'C1-pdp-exclusive', group: 'C', url: '/ja/products/disp-variant-tee', viewport: 1280 });
  await shot({ id: 'C4-cart-exclusive', group: 'C', url: '/ja/cart', viewport: 1280, setup: addVariantToCart });
  await shot({
    id: 'C5-checkout-exclusive', group: 'C', url: '/ja/checkout?method=lightning&product_id=prod_00000000d4', viewport: 1280, navigated: true, expectText: ['税'],
    setup: async (page) => { await page.goto(`${BASE}/ja/checkout?method=lightning&product_id=prod_00000000d4`, { waitUntil: 'domcontentloaded' }); await fillAddress(page, 'JP'); },
  });
  const excl = demoCheckout(variantItem, 'JP');
  const exclToken = tokenOf(excl);
  settleToken(exclToken);
  await shot({ id: 'C6-order-exclusive', group: 'C', url: `/ja/order/${exclToken}`, viewport: 1280, expectText: ['税'] });
  fixtures('tax', 'zero');
  await shot({ id: 'C2-pdp-zero', group: 'C', url: '/ja/products/disp-variant-tee', viewport: 1280 });
  fixtures('tax', 'unconfigured');
  await shot({ id: 'C3-pdp-unconfigured', group: 'C', url: '/ja/products/disp-variant-tee', viewport: 1280 });
  fixtures('tax', 'inclusive');
  await shot({ id: 'C7-email-exclusive', group: 'C', fileUrl: `file://${resolve(runsDir, 'email/order-confirmation.html').replaceAll('\\', '/')}`, viewport: 1280 });

  // ---- D: checkout flows ----
  await shot({ id: 'D1-digital-form', group: 'D', url: '/ja/checkout?method=lightning&product_id=prod_00000000d1', viewport: 1280 });
  await shot({ id: 'D1-digital-form-m', group: 'D', url: '/ja/checkout?method=lightning&product_id=prod_00000000d1', viewport: 360 });
  const flowShot = (id, productId, country, expectText = []) => ({
    id, group: 'D', url: `/ja/checkout?method=lightning&product_id=${productId}`, viewport: 1280, navigated: true, expectText,
    setup: async (page) => { await page.goto(`${BASE}/ja/checkout?method=lightning&product_id=${productId}`, { waitUntil: 'domcontentloaded' }); await fillAddress(page, country); },
  });
  await shot(flowShot('D2-threshold-minus1', sampleTeeId, 'JP'));
  await shot(flowShot('D3-threshold-met', 'prod_00000000d5', 'JP'));
  fixtures('shipping', 'limited');
  await shot(flowShot('D4-not-shippable', 'prod_00000000d4', 'BR'));
  fixtures('shipping', 'default');
  await shot(flowShot('D5-overweight', 'prod_00000000d3', 'US'));
  await shot(flowShot('D6-missing-weight', sampleTeeId, 'US'));
  await shot(flowShot('D7-pickup', 'prod_00000000d4', 'JP', ['Pickup']));
  if (stub) stub.kill('SIGKILL');
  await sleep(500);
  await shot({
    id: 'D8-payment-failure', group: 'D', url: '/ja/checkout?method=lightning&product_id=prod_00000000d4', viewport: 1280, navigated: true,
    setup: async (page) => {
      await page.goto(`${BASE}/ja/checkout?method=lightning&product_id=prod_00000000d4`, { waitUntil: 'domcontentloaded' });
      await fillAddress(page, 'JP');
      await page.locator('input[name="shipping_label"]').first().click().catch(() => {});
      await page.click('button[type="submit"]').catch(() => {});
      await page.waitForTimeout(800);
    },
  });
  spawnStub();
  await sleep(800);
  await shot({ id: 'D9-js-off-1280', group: 'D', url: '/ja/checkout?method=lightning&product_id=prod_00000000d4', viewport: 1280, js: false, expectText: ['name="line1"'] });
  await shot({ id: 'D9-js-off-360', group: 'D', url: '/ja/checkout?method=lightning&product_id=prod_00000000d4', viewport: 360, js: false, expectText: ['name="line1"'] });

  // ---- E: terminal states ----
  const expired = fixtures('state', 'pay-expired');
  await shot({ id: 'E1-pay-expired', group: 'E', url: expired.split(BASE)[1]?.trim().split(/\s/)[0], viewport: 1280 });
  const refunded = fixtures('state', 'order-refunded');
  await shot({ id: 'E2-order-refunded', group: 'E', url: refunded.split(BASE)[1]?.trim().split(/\s/)[0], viewport: 1280, expectText: ['返金'] });

  // ---- F: account / CMS / 404 ----
  await shot({ id: 'F1-login-ja', group: 'F', url: '/ja/account/login', viewport: 1280 });
  await shot({ id: 'F1-login-en', group: 'F', url: '/en/account/login', viewport: 1280 });
  const custLink = fixtures('customer-link', 'buyer@example.com');
  const verifyPath = custLink.split(BASE)[1]?.trim().split(/\s/)[0];
  const custSetup = async (page) => { await page.goto(BASE + verifyPath, { waitUntil: 'domcontentloaded' }); };
  await shot({ id: 'F2-account-home', group: 'F', url: '/ja/account', viewport: 1280, setup: custSetup, expectText: ['buyer@example.com'] });
  await shot({ id: 'F3-addresses', group: 'F', url: '/ja/account/addresses', viewport: 1280, setup: custSetup });
  await shot({ id: 'F4-verify-expired', group: 'F', url: '/ja/account/verify', viewport: 1280 });
  await shot({ id: 'F5-cms-ja', group: 'F', url: '/ja/pages/shipping', viewport: 1280, expectText: ['We ship worldwide'] });
  await shot({ id: 'F5-cms-de', group: 'F', url: '/de/pages/shipping', viewport: 1280 });
  await shot({ id: 'F6-cms-draft-404', group: 'F', url: '/ja/pages/secret-draft', viewport: 1280 });
  await shot({ id: 'F7-404-1280', group: 'F', url: '/ja/no-such-page', viewport: 1280 });
  await shot({ id: 'F7-404-360', group: 'F', url: '/ja/no-such-page', viewport: 360 });

  // ---- G: admin ----
  const adminShot = (id, url, opts = {}) => ({ id, group: 'G', url, viewport: opts.viewport ?? 1280, expectText: opts.expectText ?? [], setup: opts.setup ?? adminLogin, navigated: opts.navigated ?? false });
  for (const [id, url] of [
    ['G1-dashboard', '/admin'], ['G1-products', '/admin/products'], ['G1-categories', '/admin/categories'],
    ['G1-customers', '/admin/customers'], ['G1-orders', '/admin/orders'], ['G1-media', '/admin/media'],
    ['G1-pages', '/admin/pages'], ['G1-navigation', '/admin/navigation'], ['G1-shipping', '/admin/shipping'],
    ['G1-tax', '/admin/tax'], ['G1-settings', '/admin/settings'], ['G1-api-keys', '/admin/api-keys'],
  ]) await shot(adminShot(id, url));
  const editPath = async (listUrl, pattern) => {
    let out = null;
    const ctx = await browser.newContext({ viewport: VIEWPORTS[1280] });
    const page = await ctx.newPage();
    await adminLogin(page);
    out = await firstEditHref(page, listUrl, pattern).catch(() => null);
    await ctx.close();
    return out;
  };
  const prodEdit = `/admin/products/${d1Scalar("SELECT id FROM products WHERE slug='disp-variant-tee'", 'id')}/edit`;
  const catEdit = `/admin/categories/${d1Scalar("SELECT id FROM categories WHERE slug='apparel'", 'id')}/edit`;
  const pageEdit = `/admin/pages/${d1Scalar("SELECT id FROM pages WHERE slug='shipping'", 'id')}/edit`;
  await shot(adminShot('G2-product-edit', prodEdit));
  await shot(adminShot('G2-category-edit', catEdit));
  await shot(adminShot('G2-page-edit', pageEdit));
  const orderDetailSetup = async (page) => {
    await adminLogin(page);
    await page.goto(`${BASE}/admin/orders`, { waitUntil: 'domcontentloaded' });
    const href = await page.evaluate(() => [...document.querySelectorAll('a[href*="/admin/orders/"]')].map((a) => a.getAttribute('href')).find((h) => h && /\/admin\/orders\/(?!export)[^/]+$/.test(h)) ?? null);
    if (href) await page.goto(BASE + (href.startsWith('http') ? new URL(href).pathname : href), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);
  };
  await shot({ id: 'G3-order-detail', group: 'G', url: '/admin/orders', viewport: 1280, navigated: true, setup: orderDetailSetup });
  // A8 key-page baseline (admin order detail) is auto-copied so a full rerun
  // never silently drops the 8th key page from the baseline set.
  const g3Shot = resolve(shotsDir, 'G3-order-detail.png');
  if (existsSync(g3Shot)) copyFileSync(g3Shot, resolve(baselineDir, 'A8-admin-order-detail-ja-1280.png'));
  await shot({
    id: 'G4-tax-preview', group: 'G', url: '/admin/tax', viewport: 1280, navigated: true, expectText: ['Preview'],
    setup: async (page) => {
      await adminLogin(page);
      await page.goto(`${BASE}/admin/tax`, { waitUntil: 'domcontentloaded' });
      await page.selectOption('select[name="country_0"]', 'JP').catch(() => {});
      await page.fill('input[name="rate_0"]', '10').catch(() => {});
      await page.click('button[name="_action"][value="preview"]').catch(() => {});
      await page.waitForTimeout(500);
    },
  });
  await shot({
    id: 'G4-tax-validation', group: 'G', url: '/admin/tax', viewport: 1280, navigated: true,
    setup: async (page) => {
      await adminLogin(page);
      await page.goto(`${BASE}/admin/tax`, { waitUntil: 'domcontentloaded' });
      await page.selectOption('select[name="country_0"]', 'JP').catch(() => {});
      await page.fill('input[name="rate_0"]', 'abc').catch(() => {});
      await page.click('button[name="_action"][value="save"]').catch(() => {});
      await page.waitForTimeout(500);
    },
  });
  await shot({
    id: 'G4-product-validation', group: 'G', url: '/admin/products/new', viewport: 1280, navigated: true,
    setup: async (page) => {
      await adminLogin(page);
      await page.goto(`${BASE}/admin/products/new`, { waitUntil: 'domcontentloaded' });
      await page.evaluate(() => document.querySelector('form')?.submit());
      await page.waitForTimeout(500);
    },
  });
  await shot({
    id: 'G4-api-key-once', group: 'G', url: '/admin/api-keys', viewport: 1280, navigated: true,
    setup: async (page) => {
      await adminLogin(page);
      await page.goto(`${BASE}/admin/api-keys`, { waitUntil: 'domcontentloaded' });
      await page.fill('input[name="label"]', 'Display fixture key').catch(() => {});
      await page.click('button[type="submit"]').catch(() => {});
      await page.waitForTimeout(600);
    },
  });
  fixtures('state', 'corrupt-tax');
  await shot({ id: 'G4-corrupt-banner', group: 'G', url: '/admin', viewport: 1280, setup: adminLogin, expectText: ['Fixed tax rates are inactive'] });
  fixtures('tax', 'inclusive');
  let retryOut = null;
  try {
    retryOut = fixtures('state', 'email-retry');
  } catch (error) {
    results.push({ id: 'G4-email-retry', group: 'G', ok: false, status: 0, failures: [String(error?.message ?? error).slice(0, 200)], file: null });
  }
  if (retryOut) await shot(adminShot('G4-email-retry', retryOut.split(BASE)[1]?.trim().split(/\s/)[0]));
  await shot({ id: 'G5-order-detail-768', group: 'G', url: '/admin/orders', viewport: 768, navigated: true, setup: orderDetailSetup });
  if (prodEdit) await shot(adminShot('G5-product-edit-768', prodEdit, { viewport: 768 }));
  else results.push({ id: 'G5-product-edit-768', group: 'G', ok: false, status: 0, failures: ['skipped: no product edit path'], file: null });

  // ---- H: email templates (rendered files opened in browser) ----
  for (const name of ['order-confirmation-inclusive', 'order-notification', 'order-shipped', 'order-refunded', 'digital-delivery', 'guest-link-reissue', 'login-link']) {
    await shot({ id: `H-${name}`, group: 'H', fileUrl: `file://${resolve(runsDir, 'email', `${name}.html`).replaceAll('\\', '/')}`, viewport: 1280 });
  }

  // ---- I/J: spot locales ----
  for (const loc of ['fr', 'it', 'es']) {
    await shot({ id: `I-home-${loc}`, group: 'I', url: `/${loc}/`, viewport: 1280 });
    await shot({ id: `I-pdp-${loc}`, group: 'I', url: `/${loc}/products/disp-variant-tee`, viewport: 1280 });
    await shot({ id: `I-checkout-${loc}`, group: 'I', url: `/${loc}/checkout?method=lightning&product_id=prod_00000000d4`, viewport: 1280 });
  }
  await shot({ id: 'J-pdp-de-768', group: 'J', url: '/de/products/disp-variant-tee', viewport: 768 });
  await shot({ id: 'J-checkout-de-768', group: 'J', url: '/de/checkout?method=lightning&product_id=prod_00000000d4', viewport: 768 });

  // ---- Non-screenshot checks ----
  const check = (name, ok, detail) => checks.push({ name, ok, detail });
  {
    const robots = curlJson('/robots.txt');
    check('robots.txt', robots.status === 200 && robots.body.includes('Sitemap:'), `HTTP ${robots.status}`);
    const sitemap = curlJson('/sitemap.xml');
    check('sitemap.xml', sitemap.status === 200 && sitemap.body.includes('/pages/shipping') && !sitemap.body.includes('secret-draft'), `HTTP ${sitemap.status}`);
    const llms = curlJson('/llms.txt');
    check('llms.txt', llms.status === 200 && llms.body.includes('/pages/shipping') && !llms.body.includes('secret-draft'), `HTTP ${llms.status}`);
    const img = curlJson('/images/display/heavy-cover.svg');
    check('/images/* multi-segment', img.status === 200, `HTTP ${img.status}`);
    const img404 = curlJson('/images/display/nope.svg');
    check('/images/* missing -> 404', img404.status === 404, `HTTP ${img404.status}`);
    const cc = curlJson('/partials/cart-count');
    check('/partials/cart-count JSON', cc.status === 200 && typeof cc.json?.count === 'number', `HTTP ${cc.status} ${cc.body.slice(0, 60)}`);
  }
  {
    const digi = curlJson('/api/checkout', { method: 'POST', headers: ['content-type: application/json', `origin: ${BASE}`], data: JSON.stringify({ items: [{ slug: 'disp-digital-guide', quantity: 1 }], method: 'demo' }) });
    if (digi.json?.checkout_url) {
      const p = new URL(digi.json.checkout_url).pathname;
      const pFull = p.startsWith('/ja/') ? p : `/ja${p}`;
      curlJson(pFull, { method: 'POST', headers: ['content-type: application/x-www-form-urlencoded', `origin: ${BASE}`], data: new URLSearchParams({ outcome: 'approve', email: 'buyer@example.com' }).toString() });
      const token = p.split('/pay/')[1];
      const statusRaw = curlJson(`/ja/order/${token}/status`);
      const dl = statusRaw.json?.items?.[0]?.download_url;
      if (dl) {
        const dlPath = new URL(dl).pathname;
        const got = curlJson(dlPath.startsWith('/ja/') ? dlPath : `/ja${dlPath}`);
        check('download settled -> 200', got.status === 200, `HTTP ${got.status}`);
      } else check('download settled -> 200', false, `no download_url: ${statusRaw.body.slice(0, 120)}`);
      check('order status JSON (settled)', statusRaw.status === 200 && statusRaw.json?.status === 'paid', `HTTP ${statusRaw.status} status=${statusRaw.json?.status}`);
    } else check('download settled -> 200', false, `checkout failed: ${digi.body.slice(0, 160)}`);
    const invalid = curlJson('/ja/order/not-a-token/status');
    check('order status invalid token -> 404', invalid.status === 404, `HTTP ${invalid.status}`);
  }
  {
    const fb = spawnSync('npx', ['vitest', 'run', 'test/display/i18n-fallback.test.mjs'], { cwd: root, encoding: 'utf8' });
    check('missing-translation runtime fallback (vitest)', fb.status === 0, (fb.stdout ?? '').split(/\r?\n/).filter((l) => /Tests|passed|failed/.test(l)).join(' ').trim());
  }
  // D6 supplementary probes: fr/it/es 360 overflow (P0 confirmation in the
  // remaining locales), 44px touch targets, text contrast, keyboard focus.
  {
    const overflowOf = async (url) => {
      const ctx = await browser.newContext({ viewport: VIEWPORTS[360] });
      const page = await ctx.newPage();
      await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      const px = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth).catch(() => -1);
      await ctx.close();
      return px;
    };
    for (const loc of ['fr', 'it', 'es']) {
      const px = await overflowOf(`/${loc}/`);
      check(`360 overflow ${loc} home`, px <= 1, `overflow=${px}px`);
    }
    const targets = async (url) => {
      const ctx = await browser.newContext({ viewport: VIEWPORTS[360] });
      const page = await ctx.newPage();
      await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      const small = await page.evaluate(() => {
        const els = [...document.querySelectorAll('header a, header button, header select, main button[type="submit"], main input[type="submit"]')];
        return els.filter((e) => e.offsetParent !== null).map((e) => ({ t: (e.textContent || e.getAttribute('aria-label') || e.tagName).trim().slice(0, 24), h: Math.round(e.getBoundingClientRect().height) })).filter((x) => x.h > 0 && x.h < 44);
      }).catch(() => []);
      await ctx.close();
      return small;
    };
    const homeSmall = await targets('/ja/');
    check('44px touch targets (home header+CTA)', homeSmall.length === 0, homeSmall.length ? JSON.stringify(homeSmall.slice(0, 4)) : 'all scoped targets >=44px');
    const contrast = async (url) => {
      const ctx = await browser.newContext({ viewport: VIEWPORTS[1280] });
      const page = await ctx.newPage();
      await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      const out = await page.evaluate(() => {
        // Canvas-normalize any CSS color format (Tailwind v4 emits oklab(),
        // which naive rgb-number parsing misreads as near-black).
        const rgbOf = (color) => {
          const c = document.createElement('canvas'); c.width = c.height = 1;
          const g = c.getContext('2d');
          g.fillStyle = color; g.fillRect(0, 0, 1, 1);
          const d = g.getImageData(0, 0, 1, 1).data;
          return [d[0], d[1], d[2]];
        };
        const lum = (rgb) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]); };
        const bgOf = (el) => { let n = el; while (n) { const bg = getComputedStyle(n).backgroundColor; if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg; n = n.parentElement; } return 'rgb(255, 255, 255)'; };
        const worst = [];
        for (const el of document.querySelectorAll('main p, main li, main td, main h1, main h2, main a, main button, header a')) {
          const txt = (el.textContent || '').trim();
          if (!txt) continue;
          const fg = rgbOf(getComputedStyle(el).color);
          const bg = rgbOf(bgOf(el));
          const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
          worst.push({ txt: txt.slice(0, 26), ratio: Math.round(ratio * 100) / 100 });
        }
        return worst.sort((a, b) => a.ratio - b.ratio).slice(0, 3);
      }).catch(() => []);
      await ctx.close();
      return out;
    };
    const worst = await contrast('/ja/');
    check('text contrast >=4.5 (home sample)', Array.isArray(worst) && (worst.length === 0 || worst[0].ratio >= 4.5), JSON.stringify(worst));
    const focusProbe = async (url) => {
      const ctx = await browser.newContext({ viewport: VIEWPORTS[1280] });
      const page = await ctx.newPage();
      await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      let visible = 0; let total = 0;
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press('Tab');
        total++;
        const seen = await page.evaluate(() => {
          const el = document.activeElement;
          if (!el || el === document.body) return false;
          const cs = getComputedStyle(el);
          return cs.outlineStyle !== 'none' || cs.boxShadow !== 'none' || cs.outlineWidth !== '0px';
        }).catch(() => false);
        if (seen) visible++;
      }
      await ctx.close();
      return { visible, total };
    };
    const focusHome = await focusProbe('/ja/');
    check('keyboard focus visible (home)', focusHome.visible > 0, `${focusHome.visible}/${focusHome.total} tab stops show an indicator`);
  }

  // ---- Report ----
  if (browser) await browser.close().catch(() => {});
  stopAll();
  const okCount = results.filter((r) => r.ok).length;
  const byGroup = {};
  for (const r of results) {
    byGroup[r.group] ??= { total: 0, ok: 0 };
    byGroup[r.group].total++;
    if (r.ok) byGroup[r.group].ok++;
  }
  function walk(dir) {
    const out = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = resolve(dir, e.name);
      if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
    }
    return out;
  }
  const baselineBytes = existsSync(baselineDir) ? walk(baselineDir).reduce((s, f) => s + statSync(f).size, 0) : 0;
  const reportMd = [
    '# Display-gate D5 run report',
    '',
    `Captured: ${okCount}/${results.length} ok (planned 150)`,
    `Baseline: test/display/baseline/ ${(baselineBytes / 1024 / 1024).toFixed(2)} MB (limit 10 MB)`,
    '',
    '## By group',
    ...Object.entries(byGroup).map(([g, v]) => `- ${g}: ${v.ok}/${v.total}`),
    '',
    '## Failures',
    ...results.filter((r) => !r.ok).map((r) => `- ${r.id} (HTTP ${r.status}): ${r.failures.join('; ')}`),
    '',
    '## Non-screenshot checks',
    ...checks.map((c) => `- ${c.ok ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`),
    '',
  ].join('\n');
  writeFileSync(resolve(runsDir, 'report.json'), JSON.stringify({ results, checks, byGroup, baselineBytes, planned: 150 }, null, 2));
  writeFileSync(resolve(root, 'test/display/failures.json'), JSON.stringify({
    note: 'D5 failures manifest (regenerated by display:shoot). Baseline dir must contain only passing cells; failed shots live in artifacts/display/failures/.',
    generatedAt: new Date().toISOString(),
    failures: results.filter((r) => !r.ok).map((r) => ({ id: r.id, group: r.group, status: r.status, failures: r.failures })),
  }, null, 2));
  writeFileSync(resolve(runsDir, 'report.md'), reportMd);
  console.log(reportMd);
  if (results.some((r) => !r.ok) || checks.some((c) => !c.ok)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  stopAll();
  process.exitCode = 1;
});
