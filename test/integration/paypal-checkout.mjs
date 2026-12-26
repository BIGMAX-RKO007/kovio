#!/usr/bin/env node
/**
 * B2 integration gate: JSON checkout with { "method": "paypal" } reaches the
 * PayPal Orders v2 hosted URL, with shipping/tax priced in-app and a pending
 * payment snapshot persisted in D1. Runs against an isolated state dir + local
 * PayPal stub (OAuth + Orders create only); no real PayPal traffic.
 *
 * Requires `npm run build` (dist/server/wrangler.json).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
if (!existsSync(resolve(root, 'dist/server/wrangler.json'))) {
  console.error('PayPal checkout integration failed: missing dist/server/wrangler.json — run `npm run build` first.');
  process.exit(1);
}

const argv = process.argv.slice(2);
const keepState = argv.includes('--keep');
const KEK = 'paypal-checkout-fixture-kek-not-secret-0001';
const CID = 'stub-paypal-client-id';
const CSEC = 'stub-paypal-client-secret-1234567890';
const ORDER_ID = 'PAYPAL_ORDER_IT_1';
const APPROVE_URL = `https://www.sandbox.paypal.com/checkoutnow?token=${ORDER_ID}`;

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const port = String(await freePort());
const stubPort = await freePort();
const base = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'kovio-paypal-checkout-'));
const workerLog = resolve(stateDir, 'worker.log');
const capturedOrder = resolve(stateDir, 'paypal-order.json');
let worker = null;
let stub = null;
let workerTail = '';
let fatal = null;
const results = [];
const check = (id, cond, msg) => results.push({ id, ok: !!cond, message: cond ? '' : msg });

// Local PayPal stub in its own process (the test drives curl with spawnSync,
// which blocks this event loop).
const stubScript = `
const http = require('node:http');
const fs = require('node:fs');
const cid = ${JSON.stringify(CID)};
const csec = ${JSON.stringify(CSEC)};
const orderId = ${JSON.stringify(ORDER_ID)};
const approveUrl = ${JSON.stringify(APPROVE_URL)};
const captureFile = ${JSON.stringify(capturedOrder)};
http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200); res.end('ok'); return;
    }
    if (req.method === 'POST' && req.url === '/v1/oauth2/token') {
      const expected = 'Basic ' + Buffer.from(cid + ':' + csec).toString('base64');
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_client' })); return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'stub-access-token', expires_in: 32400 })); return;
    }
    if (req.method === 'POST' && req.url === '/v2/checkout/orders') {
      fs.writeFileSync(captureFile, body);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: orderId, status: 'CREATED',
        links: [
          { rel: 'self', href: 'https://api-m.sandbox.paypal.com/v2/checkout/orders/' + orderId },
          { rel: 'approve', href: approveUrl },
        ],
      })); return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
}).listen(${stubPort}, '127.0.0.1');
`;

function curlReq(path, { method = 'GET', headers = {}, body } = {}) {
  const hf = resolve(stateDir, 'resp.headers');
  const bf = resolve(stateDir, 'resp.body');
  const args = ['--silent', '--show-error', '--max-time', '30', '--dump-header', hf, '--output', bf, '--write-out', '%{http_code}'];
  if (method !== 'GET') args.push('-X', method);
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
  if (body != null) args.push('--data-binary', String(body));
  args.push(base + path);
  const r = spawnSync('curl', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`curl ${method} ${path} exited ${r.status}: ${(r.stderr ?? '').trim()}`);
  const headerText = existsSync(hf) ? readFileSync(hf, 'utf8') : '';
  const blocks = headerText.split(/\r?\n\r?\n/).filter((b) => b.trim() !== '');
  const respHeaders = new Map();
  for (const line of (blocks.at(-1) ?? '').split(/\r?\n/).slice(1)) {
    const c = line.indexOf(':');
    if (c < 0) continue;
    respHeaders.set(line.slice(0, c).trim().toLowerCase(), line.slice(c + 1).trim());
  }
  const text = existsSync(bf) ? readFileSync(bf, 'utf8') : '';
  return { status: Number.parseInt(String(r.stdout).trim(), 10), headers: respHeaders, text };
}
function tailLog(n) { try { return readFileSync(workerLog, 'utf8').split(/\r?\n/).slice(-n).join('\n'); } catch { return '(no worker log)'; } }
function spawnWorker() {
  const fd = openSync(workerLog, 'a');
  worker = spawn(process.execPath, [WRANGLER, 'dev', '--config', 'dist/server/wrangler.json', '--persist-to', stateDir,
    '--var', 'CANONICAL_ORIGIN:https://canonical.example',
    '--var', 'AUTH_SECRET:paypal-checkout-fixture-auth-secret',
    '--var', `SECRETS_KEK:${KEK}`,
    '--ip', '127.0.0.1', '--port', port],
  { cwd: root, env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false' }, stdio: ['ignore', fd, fd] });
}
function killWorker() {
  if (!worker) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(worker.pid), '/T', '/F'], { stdio: 'ignore' });
  else worker.kill('SIGKILL');
  worker = null; sleep(500);
}
function waitReady() {
  for (let i = 0; i < 60; i++) {
    if (worker?.exitCode !== null) throw new Error(`Worker exited early:\n${tailLog(80)}`);
    try { if (curlReq('/api/products?limit=1').status === 200) return; } catch {}
    sleep(1000);
  }
  throw new Error(`Worker not ready:\n${tailLog(80)}`);
}
function req(path, opts) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = curlReq(path, opts);
      const proxyFailure = res.status === 500 && /^Error: (internal error|Network connection lost)/m.test(res.text);
      if (!proxyFailure || attempt >= 3) return res;
      sleep(1000);
    } catch (e) {
      if (attempt >= 3) throw e;
      killWorker(); spawnWorker(); waitReady();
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
const d1 = (sql, opts = {}) =>
  wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', stateDir,
    ...(opts.file ? ['--file', opts.file] : ['--command', sql]),
    ...(opts.json ? ['--json'] : [])]);
function query(sql) {
  const out = d1(sql, { json: true });
  const s = out.indexOf('['), e = out.lastIndexOf(']');
  return JSON.parse(out.slice(s, e + 1)).at(-1)?.results ?? [];
}
const sqlStr = (v) => `'${String(v).replace(/'/g, "''")}'`;
function encrypt(plaintext) {
  const key = createHash('sha256').update(KEK).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `gcm$${iv.toString('base64')}$${ct.toString('base64')}`;
}

try {
  stub = spawn(process.execPath, ['-e', stubScript], { cwd: root, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { await fetch(`http://127.0.0.1:${stubPort}/healthz`, { signal: AbortSignal.timeout(500) }); break; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }

  for (let attempt = 1; ; attempt++) {
    try { wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', stateDir]); break; }
    catch (e) { if (attempt >= 3) throw e; sleep(1000); }
  }
  d1('', { file: './seed.sql' });
  d1(`INSERT INTO settings (key, value) VALUES
    ('setup_complete', '1'),
    ('paypal_mode', 'sandbox'),
    ('paypal_api_base_url', ${sqlStr(`http://127.0.0.1:${stubPort}`)}),
    ('enc:paypal_client_id', ${sqlStr(encrypt(CID))}),
    ('enc:paypal_client_secret', ${sqlStr(encrypt(CSEC))}),
    ('enc:paypal_webhook_id', ${sqlStr(encrypt('stub-webhook-id'))});`);

  const productId = query("SELECT public_id FROM products WHERE slug = 'sample-tee'")[0]?.public_id;
  if (!productId) throw new Error('seed product sample-tee has no public_id');

  spawnWorker();
  waitReady();

  const discovery = req('/api/checkout');
  let methods = [];
  try { methods = JSON.parse(discovery.text).available_methods ?? []; } catch {}
  check('B2 discovery includes paypal', discovery.status === 200 && methods.includes('paypal'), `methods=${JSON.stringify(methods)}`);

  const body = JSON.stringify({
    items: [{ product_id: productId, quantity: 1 }],
    method: 'paypal',
    ship_to: {
      email: 'buyer@example.com', name: 'Test Buyer', line1: '1 Test St',
      city: 'New York', postal: '10001', country: 'US',
    },
    shipping_label: 'Standard',
  });
  const res = req('/api/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
    body,
  });
  let json = null;
  try { json = JSON.parse(res.text); } catch {}
  check('B2 JSON PayPal checkout 200', res.status === 200, `status=${res.status}: ${res.text.slice(0, 300)}`);
  check('B2 JSON PayPal returns hosted URL', json?.method === 'paypal' && json?.flow === 'redirect' && json?.checkout_url === APPROVE_URL,
    `json=${JSON.stringify(json)}`);
  check('B2 JSON PayPal prices in-app shipping', json?.shipping_cents === 500 && json?.total_cents === 3000,
    `shipping=${json?.shipping_cents} total=${json?.total_cents}`);

  const orderBody = existsSync(capturedOrder) ? JSON.parse(readFileSync(capturedOrder, 'utf8')) : null;
  check('B2 Orders v2 body + breakdown',
    orderBody?.intent === 'CAPTURE' &&
    orderBody?.application_context?.shipping_preference === 'NO_SHIPPING' &&
    orderBody?.purchase_units?.[0]?.amount?.value === '30.00' &&
    orderBody?.purchase_units?.[0]?.amount?.breakdown?.item_total?.value === '25.00' &&
    orderBody?.purchase_units?.[0]?.amount?.breakdown?.shipping?.value === '5.00' &&
    orderBody?.purchase_units?.[0]?.items?.[0]?.quantity === '1',
    `order=${readFileSync(capturedOrder, 'utf8').slice(0, 600)}`);
  check('B2 Orders v2 carries public_id & hyphenated locale',
    typeof orderBody?.purchase_units?.[0]?.custom_id === 'string' &&
    orderBody.purchase_units[0].custom_id.startsWith('ord_') &&
    orderBody.purchase_units[0].invoice_id === orderBody.purchase_units[0].custom_id &&
    /^[a-z]{2}-[A-Z]{2}$/.test(orderBody?.application_context?.locale ?? ''),
    `custom_id=${orderBody?.purchase_units?.[0]?.custom_id} locale=${orderBody?.application_context?.locale}`);

  const pending = query("SELECT * FROM pending_payments WHERE backend = 'paypal'")[0];
  check('B2 pending payment snapshot',
    pending?.payment_hash === ORDER_ID &&
    pending?.amount_total_cents === 3000 &&
    pending?.shipping_cents === 500 &&
    pending?.email === 'buyer@example.com' &&
    pending?.status === 'pending' &&
    !!pending?.items,
    `pending=${JSON.stringify(pending)}`);
} catch (error) {
  fatal = error;
} finally {
  killWorker();
  try { stub?.kill(); } catch {}
  workerTail = tailLog(60);
  if (!keepState) { try { rmSync(stateDir, { recursive: true, force: true }); } catch {} }
  else console.log(`keeping state at ${stateDir}`);
}

const failed = results.filter((r) => !r.ok);
for (const r of results) if (!r.ok) console.log(`FAIL ${r.id} — ${r.message}`);
if (fatal) console.error(`\nPayPal checkout integration aborted: ${fatal.message}\n--- worker log ---\n${workerTail}`);
if (fatal || failed.length > 0) process.exit(1);
console.log(`PayPal B2 checkout integration: ${results.length}/${results.length} assertions passed.`);
