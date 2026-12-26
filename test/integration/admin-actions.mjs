#!/usr/bin/env node
/**
 * Admin write actions — S2 of docs/test-plan.md (batch 3).
 *
 * Real form POSTs against an isolated local fixture (temp state dir +
 * migrations + seed.sql + fixture orders), asserting the triple per action:
 * response code, D1 actual value, affected public page. Nothing outside the
 * temp directory is written; the directory is removed on exit (--keep to keep).
 *
 *   npm run build && npm run test:admin-actions
 *
 * W-07 also carries the two ledger invariants moved out of S3 (they need D1):
 * idempotent record_refund (same amount+note twice = one ledger row) and
 * over-amount refund rejection with a never-negative balance.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const PASSWORD = 'admin-actions-fixture';
const SENTINEL_SECRET = 'sk_test_S2SENTINELvalue1234567890';
const ORDER_REFUND = 'ord_0123456789';
const ORDER_FULFILL = 'ord_1123456789';
const PROBE_PRODUCT = 'prod_5a2b3c4d5e'; // alphabet-valid, inserted with weight below
const argv = process.argv.slice(2);
const keepState = argv.includes('--keep');

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}
const port = String(await freePort());
const base = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'kovio-admin-actions-'));
const workerLog = resolve(stateDir, 'worker.log');
let worker = null;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const results = [];
const check = (id, cond, msg) => results.push({ id, ok: !!cond, message: cond ? '' : msg });

// Local PayPal OAuth stub for the B1 probe-gated settings save. Runs in its own
// process: the test drives every request with spawnSync, which would block an
// in-process HTTP server. Only the token endpoint is implemented; everything
// else 404s.
const PAYPAL_CLIENT_ID = 'stub-paypal-client-id';
const PAYPAL_CLIENT_SECRET = 'stub-paypal-client-secret-1234567890';
const paypalStubPort = await freePort();
const paypalStubScript = `
const http = require('node:http');
const cid = ${JSON.stringify(PAYPAL_CLIENT_ID)};
const csec = ${JSON.stringify(PAYPAL_CLIENT_SECRET)};
http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/v1/oauth2/token') {
    const expected = 'Basic ' + Buffer.from(cid + ':' + csec).toString('base64');
    if (req.headers.authorization === expected) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'stub-access-token', expires_in: 32400 }));
    } else {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_client', error_description: 'Client Authentication failed' }));
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
}).listen(${paypalStubPort}, '127.0.0.1');
`;
const paypalStub = spawn(process.execPath, ['-e', paypalStubScript], { cwd: root, stdio: 'ignore' });
for (let i = 0; i < 50; i++) {
  try { await fetch(`http://127.0.0.1:${paypalStubPort}/healthz`); break; }
  catch { await new Promise((r) => setTimeout(r, 100)); }
}

// ─── transport (curl subprocess, same as S1) ─────────────────────────────────
let counter = 0;
function curlReq(path, { method = 'GET', headers = {}, body } = {}) {
  const id = ++counter;
  const hf = resolve(stateDir, `rq-${process.pid}-${id}.headers`);
  const bf = resolve(stateDir, `rq-${process.pid}-${id}.body`);
  const args = ['--silent', '--show-error', '--max-time', '30', '--dump-header', hf, '--output', bf, '--write-out', '%{http_code}'];
  if (method !== 'GET') args.push('-X', method);
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
  if (body != null) args.push('--data-binary', String(body));
  args.push(base + path);
  const r = spawnSync('curl', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`curl ${method} ${path} exited ${r.status}: ${(r.stderr ?? '').trim()}`);
  const headerText = existsSync(hf) ? readFileSync(hf, 'utf8') : '';
  const lastBlock = headerText.split(/\r?\n\r?\n/).filter((b) => b.trim() !== '').at(-1) ?? '';
  const respHeaders = new Map();
  const setCookies = [];
  for (const line of lastBlock.split(/\r?\n/).slice(1)) {
    const c = line.indexOf(':');
    if (c < 0) continue;
    const k = line.slice(0, c).trim().toLowerCase();
    const v = line.slice(c + 1).trim();
    if (k === 'set-cookie') setCookies.push(v); else respHeaders.set(k, v);
  }
  const text = existsSync(bf) ? readFileSync(bf, 'utf8') : '';
  rmSync(hf, { force: true }); rmSync(bf, { force: true });
  return { status: Number.parseInt(String(r.stdout).trim(), 10), headers: respHeaders, setCookies, text };
}
function spawnWorker() {
  const fd = openSync(workerLog, 'a');
  worker = spawn(process.execPath, [WRANGLER, 'dev', '--config', 'dist/server/wrangler.json', '--persist-to', stateDir,
    '--var', 'CANONICAL_ORIGIN:https://canonical.example',
    '--var', 'AUTH_SECRET:admin-actions-fixture-auth-secret',
    '--var', 'SECRETS_KEK:admin-actions-fixture-kek-not-secret-0001',
    '--ip', '127.0.0.1', '--port', port],
  { cwd: root, env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false' }, stdio: ['ignore', fd, fd] });
}
function tailLog(n) { try { return readFileSync(workerLog, 'utf8').split(/\r?\n/).slice(-n).join('\n'); } catch { return '(no worker log)'; } }
function waitReady() {
  for (let i = 0; i < 60; i++) {
    if (worker?.exitCode !== null) throw new Error(`Worker exited early:\n${tailLog(80)}`);
    try { if (curlReq('/api/products?limit=1').status === 200) return; } catch {}
    sleep(1000);
  }
  throw new Error(`Worker not ready:\n${tailLog(80)}`);
}
function killWorker() {
  if (!worker) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(worker.pid), '/T', '/F'], { stdio: 'ignore' });
  else worker.kill('SIGKILL');
  worker = null; sleep(500);
}
function restartWorker() { killWorker(); spawnWorker(); waitReady(); }
function req(path, opts) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = curlReq(path, opts);
      const proxyFailure = res.status === 500 && /^Error: (internal error|Network connection lost)/m.test(res.text);
      if (!proxyFailure || attempt >= 3) return res;
      sleep(1000);
    } catch (e) {
      if (attempt >= 3) throw e;
      restartWorker();
    }
  }
}
function wrangler(args) {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(process.execPath, [WRANGLER, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status === 0) return r.stdout ?? '';
    const combined = `${r.stderr ?? ''}\n${r.stdout ?? ''}`;
    if (!/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|bad port/i.test(combined) || attempt >= 3) {
      throw new Error(`wrangler ${args.join(' ')} exited ${r.status}:\n${combined.slice(-1500)}`);
    }
    sleep(1000);
  }
}
const d1 = (sql, opts = {}) => wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', stateDir, ...(opts.file ? ['--file', opts.file] : ['--command', sql]), ...(opts.json ? ['--json'] : [])]);
function query(sql) {
  const out = d1(sql, { json: true });
  const s = out.indexOf('['), e = out.lastIndexOf(']');
  return JSON.parse(out.slice(s, e + 1)).at(-1)?.results ?? [];
}
const scalar = (sql, col) => query(sql)[0]?.[col] ?? null;

const formHeaders = (cookie) => ({
  Origin: base,
  'Content-Type': 'application/x-www-form-urlencoded',
  ...(cookie ? { Cookie: cookie } : {}),
});
function postForm(path, fields, cookie) {
  const body = fields instanceof URLSearchParams ? fields.toString() : new URLSearchParams(fields).toString();
  return req(path, { method: 'POST', headers: { ...formHeaders(cookie), 'Content-Length': String(Buffer.byteLength(body)) }, body });
}
function sessionCookie(res) {
  const m = res.setCookies.join('\n').match(/admin_session=([^;]+)/);
  return m ? `admin_session=${m[1]}` : null;
}
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replay-all-inputs form parser (for fingerprint/revision-guarded pages). */
function parseFormFields(html) {
  const pairs = [];
  for (const m of html.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    const name = /name="([^"]+)"/.exec(tag)?.[1];
    if (!name || /disabled/.test(tag)) continue;
    const type = /type="([^"]+)"/.exec(tag)?.[1] ?? 'text';
    if (type === 'checkbox' || type === 'radio') {
      if (/checked/.test(tag)) pairs.push([name, /value="([^"]*)"/.exec(tag)?.[1] ?? 'on']);
      continue;
    }
    if (type === 'submit' || type === 'button') continue;
    pairs.push([name, /value="([^"]*)"/.exec(tag)?.[1] ?? '']);
  }
  for (const m of html.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const opts = [...m[2].matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>/g)];
    const marked = [...m[2].matchAll(/<option\b[^>]*>/g)].find((o) => /selected/.test(o[0]));
    if (marked) pairs.push([m[1], /value="([^"]*)"/.exec(marked[0])?.[1] ?? '']);
    else if (opts.length) pairs.push([m[1], opts[0][1]]);
  }
  for (const m of html.matchAll(/<textarea\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
    pairs.push([m[1], m[2]]);
  }
  return pairs;
}
function withOverrides(pairs, overrides) {
  const map = new Map();
  for (const [k, v] of pairs) map.set(k, v);
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null) map.delete(k); else map.set(k, String(v));
  }
  return new URLSearchParams([...map.entries()]);
}

// ─── main ─────────────────────────────────────────────────────────────────────
let fatal = null;
let workerTail = '';
try {
  if (!existsSync(resolve(root, 'dist/server/wrangler.json'))) throw new Error('Missing dist/server/wrangler.json — run `npm run build` first.');
  wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', stateDir]);
  d1('', { file: './seed.sql' });
  d1(`INSERT INTO categories (name, slug, public_id) VALUES ('Fixture Category', 'fixture-category', 'cat_0123456789');
      INSERT INTO orders (public_id, email, amount_total_cents, currency, status, payment_method)
        VALUES ('${ORDER_REFUND}', 'fixture@example.test', 2500, 'usd', 'paid', 'demo'),
               ('${ORDER_FULFILL}', 'fixture@example.test', 3700, 'usd', 'paid', 'demo');
      INSERT INTO order_items (order_id, name, price_cents, quantity)
        SELECT id, 'Fixture item', 2500, 1 FROM orders WHERE public_id = '${ORDER_REFUND}';
      INSERT INTO order_items (order_id, name, price_cents, quantity)
        SELECT id, 'Fixture item 2', 3200, 1 FROM orders WHERE public_id = '${ORDER_FULFILL}';
      INSERT INTO products (public_id, name, slug, price_cents, stock, active, weight_grams, requires_shipping)
        VALUES ('${PROBE_PRODUCT}', 'S2 Probe Item', 's2-probe-item', 2400, 50, 1, 500, 1);`);
  const productId = PROBE_PRODUCT;
  const productPrice = Number(scalar(`SELECT price_cents FROM products WHERE public_id = '${PROBE_PRODUCT}'`, 'price_cents'));

  spawnWorker();
  waitReady();
  const setup = postForm('/admin/setup', { store_name: 'Actions fixture', time_zone: 'UTC', admin_password: PASSWORD }, null);
  check('setup', setup.status === 303, `setup returned ${setup.status}`);
  const { cookie } = { cookie: sessionCookie(setup) };
  const loginRes = postForm('/admin/login', { password: PASSWORD }, null);
  const adminCookie = sessionCookie(loginRes) ?? cookie;
  check('login', loginRes.status === 303 && !!adminCookie, `login ${loginRes.status} cookie=${!!adminCookie}`);

  // Enable the lightning rail through its real settings form so the public
  // checkout page (address/shipping stages) is reachable for W-04/W-05.
  // No mint happens in this suite — stages stop before provider handoff.
  {
    const res = postForm('/admin/settings', {
      _action: 'save_lightning', lightning_backend: 'lnbits',
      lnbits_url: 'https://cloud.sandbox.v2.trae.cn:8793',
      'secret:lnbits_api_key': 'admin-actions-fixture-lnbits-key',
    }, adminCookie);
    check('setup lightning rail', res.status === 303 || res.status === 200, `save_lightning -> ${res.status}: ${res.text.slice(0, 160)}`);
  }

  // ── W-01 store name/description ──
  {
    const res = postForm('/admin/settings', { _action: 'save_store', store_name: 'S2 Probe Store', time_zone: 'UTC' }, adminCookie);
    check('W-01 status', res.status === 303, `expected 303, got ${res.status}`);
    const stored = scalar("SELECT value FROM settings WHERE key = 'store_name'", 'value');
    check('W-01 d1', stored === 'S2 Probe Store', `store_name=${stored}`);
    const home = req('/ja/', { headers: { Cookie: adminCookie } });
    check('W-01 public title', home.text.includes('S2 Probe Store'), 'storefront HTML does not carry the new store name');
  }

  // ── W-02 payment secret ──
  {
    const res = postForm('/admin/settings', { _action: 'save_stripe', 'secret:stripe_secret_key': SENTINEL_SECRET }, adminCookie);
    check('W-02 status', res.status < 500, `expected non-5xx, got ${res.status}`);
    check('W-02 response no plaintext', !res.text.includes(SENTINEL_SECRET), 'POST response echoed the plaintext secret');
    const blob = scalar("SELECT value FROM settings WHERE key = 'enc:stripe_secret_key'", 'value');
    check('W-02 ciphertext stored', !!blob && blob !== SENTINEL_SECRET && !String(blob).includes(SENTINEL_SECRET), `enc row missing/plaintext: ${String(blob).slice(0, 40)}`);
    const page = req('/admin/settings', { headers: { Cookie: adminCookie } });
    check('W-02 settings page masked', !page.text.includes(SENTINEL_SECRET), 'settings page rendered the plaintext secret');
  }

  // ── B1 PayPal config: OAuth probe gates saving, no half-saved rail ──
  {
    const paypalKeys = ['paypal_client_id', 'paypal_client_secret', 'paypal_webhook_id'];
    const encPaypal = () => query("SELECT key FROM settings WHERE key LIKE 'enc:paypal_%' ORDER BY key");
    const modeRow = () => scalar("SELECT value FROM settings WHERE key = 'paypal_mode'", 'value');
    // Sandbox mode only: point the probe at the local stub instead of PayPal.
    d1(`INSERT INTO settings (key, value) VALUES ('paypal_api_base_url', 'http://127.0.0.1:${paypalStubPort}')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`);

    // Partial input is rejected before any write.
    const partial = postForm('/admin/settings', {
      _action: 'save_paypal', paypal_mode: 'sandbox',
      'secret:paypal_client_id': PAYPAL_CLIENT_ID,
    }, adminCookie);
    check('B1 paypal partial rejected', partial.status === 200 && /Add the PayPal Client ID/.test(partial.text), `partial save -> ${partial.status}`);
    check('B1 paypal partial not stored', encPaypal().length === 0 && modeRow() === null, `rows=${JSON.stringify(encPaypal())} mode=${modeRow()}`);

    // Bad credentials: the probe fails and nothing is persisted.
    const bad = postForm('/admin/settings', {
      _action: 'save_paypal', paypal_mode: 'sandbox',
      'secret:paypal_client_id': 'wrong-client-id',
      'secret:paypal_client_secret': 'wrong-secret',
      'secret:paypal_webhook_id': 'stub-webhook-id',
    }, adminCookie);
    check('B1 paypal probe failure shown', bad.status === 200 && /PayPal credentials check failed/.test(bad.text), `bad creds -> ${bad.status}`);
    check('B1 paypal probe failure not persisted', encPaypal().length === 0 && modeRow() === null, `rows=${JSON.stringify(encPaypal())} mode=${modeRow()}`);

    // Good credentials: probe passes and all three keys + mode persist.
    const good = postForm('/admin/settings', {
      _action: 'save_paypal', paypal_mode: 'sandbox',
      'secret:paypal_client_id': PAYPAL_CLIENT_ID,
      'secret:paypal_client_secret': PAYPAL_CLIENT_SECRET,
      'secret:paypal_webhook_id': 'stub-webhook-id',
    }, adminCookie);
    check('B1 paypal save status', good.status === 303, `good save -> ${good.status}: ${good.text.slice(0, 160)}`);
    const rows = encPaypal().map((r) => r.key);
    check('B1 paypal secrets stored', paypalKeys.every((k) => rows.includes(`enc:${k}`)) && modeRow() === 'sandbox', `rows=${JSON.stringify(rows)} mode=${modeRow()}`);
    const page = req('/admin/settings', { headers: { Cookie: adminCookie } });
    check('B1 paypal page masked', page.text.includes('PayPal') && !page.text.includes(PAYPAL_CLIENT_SECRET) && !page.text.includes(PAYPAL_CLIENT_ID), 'settings page leaked PayPal credentials or lacks card');

    // Clearing all three removes the stored keys again.
    const cleared = postForm('/admin/settings', {
      _action: 'save_paypal', paypal_mode: 'sandbox',
      'clear:paypal_client_id': '1', 'clear:paypal_client_secret': '1', 'clear:paypal_webhook_id': '1',
    }, adminCookie);
    check('B1 paypal clear status', cleared.status === 303, `clear -> ${cleared.status}`);
    check('B1 paypal cleared', encPaypal().length === 0, `rows=${JSON.stringify(encPaypal())}`);
  }

  // ── cart cookie helper (public flows) ──
  const addToCart = () => {
    const res = postForm('/api/cart', { product_id: productId, qty: '1' }, null);
    const cartSet = res.setCookies.filter((c) => c.startsWith('cart=') || c.startsWith('cart_n='));
    return cartSet.map((c) => c.split(';')[0]).join('; ');
  };
  const cartCookie = addToCart();

  // ── W-03 toggle payment rail (demo) ──
  {
    const before = req('/ja/cart', { headers: { Cookie: cartCookie } });
    check('W-03 baseline demo button', before.text.includes('デモチェックアウト'), 'demo checkout missing before toggle');
    const off = postForm('/admin/settings', { _action: 'toggle_payment', method: 'demo', disabled: '1' }, adminCookie);
    check('W-03 toggle off status', off.status === 303 || off.status === 200, `toggle off -> ${off.status}`);
    const afterOff = req('/ja/cart', { headers: { Cookie: cartCookie } });
    check('W-03 demo button gone', !afterOff.text.includes('デモチェックアウト'), 'demo button still present after disable');
    const on = postForm('/admin/settings', { _action: 'toggle_payment', method: 'demo', disabled: '0' }, adminCookie);
    check('W-03 toggle on status', on.status === 303 || on.status === 200, `toggle on -> ${on.status}`);
    const afterOn = req('/ja/cart', { headers: { Cookie: cartCookie } });
    check('W-03 demo button restored', afterOn.text.includes('デモチェックアウト'), 'demo button missing after re-enable');
  }

  // ── W-04 free-shipping threshold (shipping form replay) ──
  const checkoutAddressPost = (country) => {
    const body = new URLSearchParams({
      email: 'qa@example.com', name: 'Yamada Taro', line1: 'Chiyoda 1-1', line2: '', city: 'Chiyoda-ku',
      state: '', postal: '100-0001', country, method: 'lightning',
    });
    return req('/ja/checkout?method=lightning', {
      method: 'POST',
      headers: { ...formHeaders(cartCookie), 'Content-Length': String(Buffer.byteLength(body.toString())) },
      body: body.toString(),
    });
  };
  {
    // Public surface: shipping stage Free-shipping option appears only at/above threshold.
    const base = checkoutAddressPost('US'); // default config: US freeOver $50, cart is below
    check('W-04 baseline no free option', !/Free shipping/.test(base.text), `Free shipping present below default $50 threshold (status=${base.status} loc=${base.headers.get('location') ?? ''} cartCookie=${cartCookie.slice(0, 30)}…)`);
    const shipPage = req('/admin/shipping', { headers: { Cookie: adminCookie } });
    const pairs = parseFormFields(shipPage.text);
    // find US zone token via its name field
    const zoneNameEntry = pairs.find(([k, v]) => /\[name\]$/.test(k) && /United States/.test(v));
    const usToken = zoneNameEntry ? /zone\[([^\]]+)\]/.exec(zoneNameEntry[0])?.[1] : null;
    check('W-04 us zone found', !!usToken, `zone fields=${pairs.filter(([k]) => k.startsWith('zone')).slice(0, 6).map(([k]) => k).join(',')}`);
    if (usToken) {
      const fields = withOverrides(pairs, { [`zone[${usToken}][free_over]`]: '10' });
      const res = req('/admin/shipping', { method: 'POST', headers: { ...formHeaders(adminCookie), 'Content-Length': String(Buffer.byteLength(fields.toString())) }, body: fields.toString() });
      check('W-04 save status', res.status === 303 || res.status === 200, `shipping save -> ${res.status}: ${res.text.slice(0, 200)}`);
      const doc = scalar("SELECT value FROM settings WHERE key = 'shipping_config'", 'value');
      let parsed = null;
      try { parsed = JSON.parse(doc); } catch {}
      const usZone = parsed?.zones?.find((z) => (z.countries ?? []).includes('US'));
      check('W-04 d1 threshold', usZone?.freeOverCents === 1000, `US freeOverCents=${usZone?.freeOverCents} doc=${String(doc).slice(0, 160)}`);
      const after = checkoutAddressPost('US');
      check('W-04 public free option appears', /Free shipping/.test(after.text), 'Free shipping option missing after lowering threshold to $10');
    }
  }

  // ── W-05 tax rate + inclusive toggle (tax form replay) ──
  {
    const taxPage = req('/admin/tax', { headers: { Cookie: adminCookie } });
    const pairs = parseFormFields(taxPage.text);
    const fields = withOverrides(pairs, {
      row_count: '1',
      country_0: 'US',
      rate_0: '20',
      inclusive_0: 'added',
      enabled: '1',
      remove_0: null,
    });
    // _action is a submit-button field; parseFormFields skips buttons, set it explicitly.
    fields.set('_action', 'save');
    const body = fields.toString();
    const res = req('/admin/tax', { method: 'POST', headers: { ...formHeaders(adminCookie), 'Content-Length': String(Buffer.byteLength(body)) }, body });
    check('W-05 save status', res.status === 303 || res.status === 200, `tax save -> ${res.status}: ${res.text.slice(0, 200)}`);
    const doc = scalar("SELECT value FROM settings WHERE key = 'tax_config'", 'value');
    let parsed = null;
    try { parsed = JSON.parse(doc); } catch {}
    const us = parsed?.countries?.find((c) => c.country === 'US');
    check('W-05 d1 config', !!us && us.rateBps === 2000 && us.inclusive === false && parsed.enabled === true, `tax_config=${String(doc).slice(0, 200)}`);
    // Public: checkout address stage shows exclusive tax line = 20% of goods subtotal.
    const expectedTaxCents = Math.round((productPrice * 2000) / 10000);
    const expected = `$${(expectedTaxCents / 100).toFixed(2)}`;
    const co = checkoutAddressPost('US');
    check('W-05 public tax amount', co.text.includes(expected), `checkout html lacks ${expected} (goods ${productPrice}c; status=${co.status} loc=${co.headers.get('location') ?? ''} snippet=${co.text.slice(0, 160)})`);
    check('W-05 public tax label', /税/.test(co.text), 'checkout html lacks tax label');
  }

  // ── W-07 refund ledger idempotency + over-amount (before fulfill) ──
  {
    const post = (amount) => postForm(`/api/admin/orders/${ORDER_REFUND}`, { _action: 'record_refund', amount, note: 's2probe', reason: 's2 test' }, adminCookie);
    const ledger = () => query(`SELECT amount_cents, idempotency_key FROM refunds WHERE order_id = (SELECT id FROM orders WHERE public_id = '${ORDER_REFUND}') ORDER BY id`);
    const first = post('5.00');
    check('W-07 record status', first.status === 303 || first.status === 200, `record_refund -> ${first.status}`);
    let rows = ledger();
    check('W-07 one ledger row', rows.length === 1 && rows[0].amount_cents === 500, `rows=${JSON.stringify(rows)}`);
    const dup = post('5.00');
    rows = ledger();
    check('W-07 duplicate rejected', rows.length === 1, `duplicate created extra rows: ${JSON.stringify(rows)}`);
    check('W-07 duplicate 303', dup.status < 500, `duplicate -> ${dup.status}`);
    const over = post('99999.00');
    rows = ledger();
    const sum = rows.reduce((s, r) => s + r.amount_cents, 0);
    check('W-07 over-amount rejected', rows.length === 1 && sum === 500, `rows after over=${JSON.stringify(rows)}`);
    check('W-07 balance never negative', 2500 - sum >= 0 && sum <= 2500, `refunded sum=${sum} of 2500`);
  }

  // ── W-06 fulfill ──
  {
    const res = postForm(`/api/admin/orders/${ORDER_FULFILL}`, { _action: 'fulfill', carrier: 'TestPost', tracking_number: 'TRK-S2-1' }, adminCookie);
    check('W-06 status', res.status === 303 || res.status === 200, `fulfill -> ${res.status}`);
    const row = query(`SELECT status, tracking_carrier, tracking_number, fulfilled_at FROM orders WHERE public_id = '${ORDER_FULFILL}'`)[0] ?? {};
    // Fulfillment is stamped (fulfilled_at + tracking); order status stays
    // 'paid' by design — pin that so a state-machine change is deliberate.
    check('W-06 d1 fulfilled', row.status === 'paid' && row.tracking_number === 'TRK-S2-1' && row.tracking_carrier === 'TestPost' && !!row.fulfilled_at, JSON.stringify(row));
    const notif = scalar(`SELECT kind FROM order_notifications WHERE order_id = (SELECT id FROM orders WHERE public_id = '${ORDER_FULFILL}') AND kind = 'order-shipped' LIMIT 1`, 'kind');
    check('W-06 shipped notice queued', notif === 'order-shipped', `notification kind=${notif}`);
  }

  // ── W-08 api key revoke ──
  {
    const created = postForm('/api/admin/api-keys', { _action: 'create', name: 'S2 Probe Key' }, adminCookie);
    let createdJson = null;
    try { createdJson = JSON.parse(created.text); } catch {}
    check('W-08 create', created.status === 201 && !!createdJson?.secret && !!createdJson?.key?.id, `create -> ${created.status}: ${created.text.slice(0, 200)}`);
    const sign = (id, secret) => {
      const ts = String(Math.floor(Date.now() / 1000));
      const nonce = randomBytes(8).toString('hex');
      const bodyHash = createHash('sha256').update('').digest('hex');
      const canonical = ['KOVIO1', id, 'GET', '/api/service/products', 'limit=1', ts, nonce, bodyHash].join('\n');
      const sig = createHmac('sha256', secret).update(canonical).digest('hex');
      return { 'x-kovio-key-id': id, 'x-kovio-timestamp': ts, 'x-kovio-nonce': nonce, 'x-kovio-signature': `v1=${sig}` };
    };
    if (createdJson?.secret) {
      const before = req('/api/service/products?limit=1', { headers: sign(createdJson.key.id, createdJson.secret) });
      check('W-08 key works before revoke', before.status === 200, `signed request -> ${before.status}`);
      const revoked = postForm('/api/admin/api-keys', { _action: 'revoke', id: createdJson.key.id }, adminCookie);
      check('W-08 revoke status', revoked.status < 500, `revoke -> ${revoked.status}`);
      const after = req('/api/service/products?limit=1', { headers: sign(createdJson.key.id, createdJson.secret) });
      check('W-08 key dead after revoke', after.status === 401, `signed request after revoke -> ${after.status}`);
    }
  }
} catch (error) {
  fatal = error;
} finally {
  killWorker();
  try { paypalStub.kill(); } catch {}
  if (workerLog) workerTail = tailLog(60);
  if (!keepState) { try { rmSync(stateDir, { recursive: true, force: true }); } catch {} }
  else console.log(`keeping state at ${stateDir}`);
}

const failed = results.filter((r) => !r.ok);
for (const r of results) if (!r.ok) console.log(`FAIL ${r.id} — ${r.message}`);
if (fatal) {
  console.error(`\nAdmin actions aborted: ${fatal.message}`);
  if (workerTail) console.error(workerTail);
  process.exit(1);
}
console.log(`\nAdmin actions: ${results.length - failed.length}/${results.length} assertions passed.`);
if (failed.length > 0) process.exit(1);
console.log('✔ admin writes land in D1 and reach the storefront');
