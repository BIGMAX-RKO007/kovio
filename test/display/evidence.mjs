#!/usr/bin/env node
// Display-gate D3 reachability evidence runner: boots the built Worker
// against the SAME --persist-to dir as `npm run preview:display`
// (.wrangler/display-state) with the same fixture vars, then probes live
// states with curl and prints `STATE <id>: HTTP <code> :: <key text>` lines.
// The LNbits stub must already be running (`npm run display:stub`).
// LOCAL ONLY: fixed 127.0.0.1:8792, fixtures state only; refuses --remote args.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.includes('--remote')) {
  console.error('Refusing to run: evidence is LOCAL-ONLY.');
  process.exit(2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const STATE_DIR = process.env.DISPLAY_STATE_DIR ?? resolve(root, '.wrangler/display-state');
const BASE = 'http://127.0.0.1:8792';
const runDir = resolve(root, 'artifacts/display/runs');
mkdirSync(runDir, { recursive: true });
const logPath = resolve(runDir, 'preview-evidence.log');
let worker = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function curl(path, { method = 'GET', headers = [], data, jar } = {}) {
  const headerFile = resolve(runDir, 'ev.headers');
  const bodyFile = resolve(runDir, 'ev.body');
  const args = ['--silent', '--show-error', '--max-time', '30', '--dump-header', headerFile, '--output', bodyFile, '--write-out', '%{http_code}:%{redirect_url}'];
  if (method !== 'GET') args.push('-X', method);
  for (const h of headers) args.push('-H', h);
  if (jar) args.push('-b', jar, '-c', jar);
  if (data != null) args.push('--data-binary', data);
  args.push(BASE + path);
  const r = spawnSync('curl', args, { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`curl ${method} ${path} exited ${r.status}: ${(r.stderr ?? '').trim()}`);
  const sep = (r.stdout ?? '').indexOf(':');
  const code = sep >= 0 ? r.stdout.slice(0, sep) : r.stdout;
  const location = sep >= 0 ? r.stdout.slice(sep + 1) : '';
  const body = existsSync(bodyFile) ? readFileSync(bodyFile, 'utf8') : '';
  return { status: Number(code), location, body };
}

function spawnWorker() {
  const fd = openSync(logPath, 'a');
  worker = spawn(
    process.execPath,
    [WRANGLER, 'dev', '-c', 'dist/server/wrangler.json', '--persist-to', STATE_DIR,
      '--port', '8792', '--ip', '127.0.0.1',
      '--var', 'CANONICAL_ORIGIN:https://canonical.example',
      '--var', 'AUTH_SECRET:display-fixture-auth-secret',
      '--var', 'SECRETS_KEK:display-fixture-kek-not-secret-0001'],
    { cwd: root, env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false' }, stdio: ['ignore', fd, fd] },
  );
}

async function waitReady() {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (worker.exitCode !== null) throw new Error(`worker exited early:\n${readFileSync(logPath, 'utf8').split(/\r?\n/).slice(-30).join('\n')}`);
    try {
      const out = spawnSync('curl', ['-s', '--max-time', '15', `${BASE}/api/health`], { encoding: 'utf8' });
      if ((out.stdout ?? '').includes('"ok"')) return;
    } catch { /* not ready */ }
    await sleep(1_000);
  }
  throw new Error('worker not ready after 60s');
}

async function req(path, opts) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = curl(path, opts);
      // Wrangler dev proxy surfaces dropped connections as a 500 with its own
      // error text (not the Worker's) — restart the worker and retry.
      if (res.status === 500 && /^Error: (internal error|Network connection lost)/m.test(res.body) && attempt < 3) {
        if (worker) worker.kill('SIGKILL');
        await sleep(500);
        spawnWorker();
        await waitReady();
        continue;
      }
      return res;
    } catch (error) {
      if (worker && worker.exitCode !== null && attempt < 3) {
        spawnWorker();
        await waitReady();
        continue;
      }
      throw error;
    }
  }
}

const snippet = (body, re) => {
  const m = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').match(re);
  return m ? m[0].slice(0, 120) : '(no match)';
};
const line = (id, res, re) => console.log(`STATE ${id}: HTTP ${res.status} :: ${snippet(res.body, re)}`);

function fixtures(...args) {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', resolve(root, 'test/display/fixtures.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`fixtures ${args.join(' ')} failed:\n${r.stderr ?? ''}${r.stdout ?? ''}`);
  return (r.stdout ?? '').trim();
}

try {
  spawnWorker();
  await waitReady();

  // B3: sold-out PDP
  line('B3 sold-out PDP', await req('/ja/products/disp-sold-out-tee'), /売り切れ|在庫なし|Sold out/i);
  // B1: digital PDP
  line('B1 digital PDP', await req('/ja/products/disp-digital-guide'), /Digital Guide/);
  // D-rail: two-step form renders for lightning (physical buy-now, LNbits stub configured)
  const twoStep = await req('/ja/checkout?method=lightning&product_id=prod_00000000d4');
  console.log(`STATE D-rail two-step form: HTTP ${twoStep.status} :: line1Field=${/name="line1"/.test(twoStep.body)} countryField=${/name="country"/.test(twoStep.body)}`);
  // D1: digital-only checkout renders email-only form (no street address)
  const digitalForm = await req('/ja/checkout?method=lightning&product_id=prod_00000000d1');
  console.log(`STATE D1 digital form: HTTP ${digitalForm.status} :: emailField=${/name="email"/.test(digitalForm.body)} line1Field=${/name="line1"/.test(digitalForm.body)}`);
  // C5: exclusive tax — apply fixture, POST address step, expect tax line in shipping stage
  fixtures('tax', 'exclusive');
  const addrBody = new URLSearchParams({
    method: 'lightning', product_id: 'prod_00000000d4', email: 'buyer@example.com', name: 'Display Fixture',
    line1: '1 Test St', line2: '', city: 'Testville', state: '', postal: '12345', country: 'JP', shipping_label: '',
  }).toString();
  const checkoutTax = await req('/ja/checkout', { method: 'POST', headers: ['content-type: application/x-www-form-urlencoded', `origin: ${BASE}`], data: addrBody });
  line('C5 exclusive tax checkout', checkoutTax, /税|Tax|税込|税別/);
  fixtures('tax', 'inclusive');
  // G4: corrupt tax config banner on admin tax page (fixture password login)
  fixtures('state', 'corrupt-tax');
  const jar = resolve(runDir, 'admin-cookies.txt');
  await req('/admin/login', { method: 'POST', headers: ['content-type: application/x-www-form-urlencoded', `origin: ${BASE}`], data: new URLSearchParams({ password: 'display-fixture-password' }).toString(), jar });
  const banner = await req('/admin/tax', { jar });
  line('G4 corrupt-tax banner', banner, /could not be read|読み取|設定.*確認/);
  fixtures('tax', 'inclusive');
  // B11-alt: discounted order renders discount line on admin order detail
  const b11 = fixtures('state', 'order-discounted');
  const b11Path = b11.split(BASE)[1]?.trim().split(/\s/)[0];
  if (b11Path) {
    const detail = await req(b11Path, { jar });
    line('B11-alt admin discount row', detail, /Discount|割引|値引/);
  }
  // E2: refunded order page (SQL-seeded via fixtures state command)
  const e2 = fixtures('state', 'order-refunded');
  const e2Path = e2.split(BASE)[1]?.trim();
  if (e2Path) {
    const refunded = await req(e2Path);
    line('E2 refunded order page', refunded, /返金|Refund|refunded/i);
  }
  // F2/F3: customer magic-link login (fixture-minted token, accounts unlocked
  // by the fake Resend vault key) -> account home + addresses render logged-in.
  const custJar = resolve(runDir, 'customer-cookies.txt');
  const link = fixtures('customer-link', 'buyer@example.com');
  const verifyPath = link.split(BASE)[1]?.trim().split(/\s/)[0];
  if (verifyPath) {
    await req(verifyPath, { jar: custJar });
    line('F2 account home (logged in)', await req('/ja/account', { jar: custJar }), /buyer@example\.com|アカウント|Account/);
    line('F3 addresses (logged in)', await req('/ja/account/addresses', { jar: custJar }), /住所|アドレス|Addresses/);
  }
  // F4: expired verify link (no cookie) -> login?error=expired
  const verify = await req('/ja/account/verify');
  console.log(`STATE F4 verify-expired: HTTP ${verify.status} :: location=${verify.location}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (worker && worker.exitCode === null) {
    worker.kill('SIGTERM');
    await sleep(300);
    if (worker.exitCode === null) worker.kill('SIGKILL');
  }
  writeFileSync(resolve(runDir, 'evidence-done.txt'), new Date().toISOString());
}
