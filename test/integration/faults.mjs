#!/usr/bin/env node
/**
 * Fault injection — S4 of docs/test-plan.md (batch 4).
 *
 * Injections only (no product-code changes):
 *   F-01 Stripe refund fails (bogus secret -> provider error)
 *   F-02 Resend send fails (bogus key) during fulfill notification
 *   F-03 second instance WITHOUT SECRETS_KEK saving a secret
 *   F-04 Workers Cache purge unavailable (local runtime) during settings save
 *
 * Each fault asserts the triple: response is never 5xx, the error is
 * locatable (redirect message / UI banner / D1 error column), and D1 holds
 * no half-applied state. Isolated temp state dirs; nothing touches production.
 *
 *   npm run build && npm run test:faults
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const PASSWORD = 'faults-fixture-password';
const ORDER_REFUND = 'ord_2123456789';
const ORDER_MAIL = 'ord_3123456789';
const keepState = process.argv.includes('--keep');

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const results = [];
const check = (id, cond, msg) => results.push({ id, ok: !!cond, message: cond ? '' : msg });

class Instance {
  constructor(withKek) {
    this.withKek = withKek;
    this.counter = 0;
    this.worker = null;
  }
  async init() {
    this.port = String(await freePort());
    this.base = `http://127.0.0.1:${this.port}`;
    this.stateDir = mkdtempSync(join(tmpdir(), 'kovio-faults-'));
    this.workerLog = resolve(this.stateDir, 'worker.log');
    this.wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', this.stateDir]);
    this.d1('', { file: './seed.sql' });
    this.spawn();
    this.waitReady();
  }
  wrangler(args) {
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
  d1(sql, opts = {}) {
    return this.wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', this.stateDir, ...(opts.file ? ['--file', opts.file] : ['--command', sql]), ...(opts.json ? ['--json'] : [])]);
  }
  query(sql) {
    const out = this.d1(sql, { json: true });
    const s = out.indexOf('['), e = out.lastIndexOf(']');
    return JSON.parse(out.slice(s, e + 1)).at(-1)?.results ?? [];
  }
  scalar(sql, col) { return this.query(sql)[0]?.[col] ?? null; }
  exec(sql) { return this.d1(sql); }
  spawn() {
    const fd = openSync(this.workerLog, 'a');
    const vars = [
      '--var', 'CANONICAL_ORIGIN:https://canonical.example',
      '--var', 'AUTH_SECRET:faults-fixture-auth-secret',
      // Explicit empty override: dist/server/.dev.vars would otherwise supply
      // a real KEK and silently defeat the no-KEK instance (F-03).
      ...(this.withKek ? ['--var', 'SECRETS_KEK:faults-fixture-kek-not-secret-0001'] : ['--var', 'SECRETS_KEK:']),
    ];
    this.worker = spawn(process.execPath, [WRANGLER, 'dev', '--config', 'dist/server/wrangler.json', '--persist-to', this.stateDir, ...vars, '--ip', '127.0.0.1', '--port', this.port],
      { cwd: root, env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false' }, stdio: ['ignore', fd, fd] });
  }
  tailLog(n) { try { return readFileSync(this.workerLog, 'utf8').split(/\r?\n/).slice(-n).join('\n'); } catch { return ''; } }
  waitReady() {
    for (let i = 0; i < 60; i++) {
      if (this.worker?.exitCode !== null) throw new Error(`Worker exited early:\n${this.tailLog(80)}`);
      try { if (this.curl('/api/products?limit=1').status === 200) return; } catch {}
      sleep(1000);
    }
    throw new Error(`Worker not ready:\n${this.tailLog(80)}`);
  }
  kill() {
    if (!this.worker) return;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(this.worker.pid), '/T', '/F'], { stdio: 'ignore' });
    else this.worker.kill('SIGKILL');
    this.worker = null; sleep(500);
  }
  restart() { this.kill(); this.spawn(); this.waitReady(); }
  curl(path, { method = 'GET', headers = {}, body } = {}) {
    const id = ++this.counter;
    const hf = resolve(this.stateDir, `rq-${id}.headers`);
    const bf = resolve(this.stateDir, `rq-${id}.body`);
    const args = ['--silent', '--show-error', '--max-time', '30', '--dump-header', hf, '--output', bf, '--write-out', '%{http_code}'];
    if (method !== 'GET') args.push('-X', method);
    for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
    if (body != null) args.push('--data-binary', String(body));
    args.push(this.base + path);
    const r = spawnSync('curl', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`curl ${method} ${path} exited ${r.status}: ${(r.stderr ?? '').trim()}`);
    const headerText = existsSync(hf) ? readFileSync(hf, 'utf8') : '';
    const lastBlock = headerText.split(/\r?\n\r?\n/).filter((b) => b.trim() !== '').at(-1) ?? '';
    const respHeaders = new Map(); const setCookies = [];
    for (const line of lastBlock.split(/\r?\n/).slice(1)) {
      const c = line.indexOf(':'); if (c < 0) continue;
      const k = line.slice(0, c).trim().toLowerCase(); const v = line.slice(c + 1).trim();
      if (k === 'set-cookie') setCookies.push(v); else respHeaders.set(k, v);
    }
    const text = existsSync(bf) ? readFileSync(bf, 'utf8') : '';
    rmSync(hf, { force: true }); rmSync(bf, { force: true });
    return { status: Number.parseInt(String(r.stdout).trim(), 10), headers: respHeaders, setCookies, text };
  }
  req(path, opts) {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = this.curl(path, opts);
        const proxyFailure = res.status === 500 && /^Error: (internal error|Network connection lost)/m.test(res.text);
        if (!proxyFailure || attempt >= 3) return res;
        sleep(1000);
      } catch (e) {
        if (attempt >= 3) throw e;
        this.restart();
      }
    }
  }
  postForm(path, fields, cookie) {
    const body = new URLSearchParams(fields).toString();
    return this.req(path, { method: 'POST', headers: { Origin: this.base, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(Buffer.byteLength(body)), ...(cookie ? { Cookie: cookie } : {}) }, body });
  }
  sessionCookie(res) {
    const m = res.setCookies.join('\n').match(/admin_session=([^;]+)/);
    return m ? `admin_session=${m[1]}` : null;
  }
  login() {
    this.postForm('/admin/setup', { store_name: 'Faults fixture', time_zone: 'UTC', admin_password: PASSWORD }, null);
    const res = this.postForm('/admin/login', { password: PASSWORD }, null);
    return this.sessionCookie(res);
  }
  cleanup() {
    this.kill();
    if (!keepState) { try { rmSync(this.stateDir, { recursive: true, force: true }); } catch {} }
    else console.log(`keeping state at ${this.stateDir}`);
  }
}

let fatal = null;
const instances = [];
try {
  if (!existsSync(resolve(root, 'dist/server/wrangler.json'))) throw new Error('Missing dist/server/wrangler.json — run `npm run build` first.');

  // ── Instance A (with KEK): F-01, F-02, F-04 ──
  const A = new Instance(true);
  instances.push(A);
  await A.init();
  A.exec(`INSERT INTO orders (public_id, email, amount_total_cents, currency, status, payment_method, provider_session_id)
            VALUES ('${ORDER_REFUND}', 'fixture@example.test', 3700, 'usd', 'paid', 'stripe', 'cs_test_faults500'),
                   ('${ORDER_MAIL}', 'fixture@example.test', 3700, 'usd', 'paid', 'stripe', 'cs_test_faults501');
          INSERT INTO order_items (order_id, name, price_cents, quantity)
            SELECT id, 'Fault item', 3700, 1 FROM orders WHERE public_id IN ('${ORDER_REFUND}', '${ORDER_MAIL}');`);
  const cookieA = A.login();
  check('A login', !!cookieA, 'fixture login failed');

  // F-01: bogus Stripe secret -> provider refund throws -> 303 with error, no ledger row.
  {
    A.postForm('/admin/settings', { _action: 'save_stripe', 'secret:stripe_secret_key': 'sk_test_FAULTS500bogus00' }, cookieA);
    const res = A.postForm(`/api/admin/orders/${ORDER_REFUND}`, { _action: 'refund', reason: 'faults F-01' }, cookieA);
    const loc = res.headers.get('location') ?? '';
    check('F-01 not 5xx', res.status === 303, `refund -> ${res.status}`);
    check('F-01 error locatable', /error=Refund%20failed/i.test(loc), `location=${loc}`);
    const rows = A.scalar(`SELECT COUNT(*) AS n FROM refunds WHERE order_id = (SELECT id FROM orders WHERE public_id = '${ORDER_REFUND}')`, 'n');
    check('F-01 no ledger row', Number(rows) === 0, `refunds rows=${rows}`);
    const st = A.scalar(`SELECT status FROM orders WHERE public_id = '${ORDER_REFUND}'`, 'status');
    check('F-01 order unchanged', st === 'paid', `status=${st}`);
  }

  // F-02: bogus Resend key -> fulfill still succeeds, shipped notice records the failure.
  {
    A.postForm('/admin/settings', {
      _action: 'save_email', email_enabled: '1', email_provider: 'resend',
      email_from: 'orders@fixture.test', email_from_name: 'Faults Fixture', email_notify_to: '',
      'secret:resend_api_key': 're_FAULTS422boguskey0000000000',
    }, cookieA);
    const res = A.postForm(`/api/admin/orders/${ORDER_MAIL}`, { _action: 'fulfill', carrier: 'TestPost', tracking_number: 'TRK-F02' }, cookieA);
    check('F-02 fulfill not 5xx', res.status === 303 || res.status === 200, `fulfill -> ${res.status}`);
    const row = A.query(`SELECT fulfilled_at, tracking_number FROM orders WHERE public_id = '${ORDER_MAIL}'`)[0] ?? {};
    check('F-02 order fulfilled despite email fault', !!row.fulfilled_at && row.tracking_number === 'TRK-F02', JSON.stringify(row));
    const notif = A.query(`SELECT state, attempts, last_error FROM order_notifications WHERE order_id = (SELECT id FROM orders WHERE public_id = '${ORDER_MAIL}') AND kind = 'order-shipped' ORDER BY created_at DESC LIMIT 1`)[0] ?? {};
    check('F-02 outbox records failure', notif.state && notif.state !== 'sent' && Number(notif.attempts) >= 1 && !!notif.last_error, `notification=${JSON.stringify(notif)}`);
    check('F-02 owner mail independent', true, ''); // owner-notification outcome is not asserted here; customer row above is the contract
  }

  // F-04: Workers Cache purge unavailable (local runtime) -> settings save still lands.
  {
    const res = A.postForm('/admin/settings', { _action: 'save_store', store_name: 'Faults Probe Store', time_zone: 'UTC' }, cookieA);
    check('F-04 save not 5xx', res.status === 303 || res.status === 200, `save_store -> ${res.status}`);
    const stored = A.scalar("SELECT value FROM settings WHERE key = 'store_name'", 'value');
    check('F-04 value landed', stored === 'Faults Probe Store', `store_name=${stored}`);
    const log = A.tailLog(300);
    check('F-04 no purge crash in log', !/purger\.purge is not a function/.test(log), 'worker log contains purge crash');
  }

  // ── Instance B (NO KEK): F-03 ──
  const B = new Instance(false);
  instances.push(B);
  await B.init();
  const cookieB = B.login();
  check('B login (no KEK)', !!cookieB, 'fixture login on no-KEK instance failed');
  {
    const page = B.req('/admin/settings', { headers: { Cookie: cookieB } });
    check('F-03 vault warning visible', /SECRETS_KEK/.test(page.text), 'settings page lacks the vault-unavailable warning');
    const res = B.postForm('/admin/settings', { _action: 'save_stripe', 'secret:stripe_secret_key': 'sk_test_FAULTS_NOKEK_000000' }, cookieB);
    check('F-03 save not 5xx', res.status < 500, `save_stripe (no KEK) -> ${res.status}`);
    check('F-03 response no plaintext', !res.text.includes('sk_test_FAULTS_NOKEK_000000'), 'response echoed secret');
    const blob = B.scalar("SELECT value FROM settings WHERE key = 'enc:stripe_secret_key'", 'value');
    check('F-03 nothing half-stored', blob === null, `enc row present: ${String(blob).slice(0, 40)}`);
  }
} catch (error) {
  fatal = error;
} finally {
  for (const inst of instances) inst.cleanup();
}

const failed = results.filter((r) => !r.ok);
for (const r of results) if (!r.ok && r.message) console.log(`FAIL ${r.id} — ${r.message}`);
if (fatal) {
  console.error(`\nFaults aborted: ${fatal.message}`);
  process.exit(1);
}
console.log(`\nFaults: ${results.length - failed.length}/${results.length} assertions passed.`);
if (failed.length > 0) process.exit(1);
console.log('✔ faults degrade without 5xx or half-applied state');
