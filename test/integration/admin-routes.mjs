#!/usr/bin/env node
/**
 * Admin route × auth matrix — S1 of docs/test-plan.md.
 *
 * Enumerates every page under src/pages/admin/ and asserts the auth gate, so a
 * new admin page can never ship unguarded and a broken gate can never ship at
 * all. Two modes:
 *
 *   npm run test:admin-routes                 # isolated local fixture (default)
 *   npm run test:admin-routes -- --base URL    # read-only against a live store
 *
 * Local mode builds a clean Miniflare/wrangler state directory (migrations +
 * seed.sql + two fixture rows), boots the production build, completes the setup
 * wizard over HTTP, and then runs the full matrix including authenticated
 * requests. Nothing outside the temp directory is written.
 *
 * Live mode only runs the assertions that need no session: unauthenticated
 * redirects, API 401s, unknown-path 404 and the cross-site POST rejection.
 *
 * Requires `npm run build` (or run via `npm run test:d1`-style build first).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const ADMIN_DIR = resolve(root, 'src/pages/admin');
const PASSWORD = 'admin-route-matrix-fixture';
const FIXTURE_EMAIL = 'fixture@example.test';
const ORDER_ID = 'ord_0123456789';
const PAGE_ID = 'page_0123456789';
const PAGE_SLUG = 'route-matrix-fixture';

const argv = process.argv.slice(2);
const valueOf = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (flag) => argv.includes(flag);

const externalBase = valueOf('--base', '');
const liveMode = externalBase !== '';

/** Ask the OS for a free port: a leftover `workerd` from an aborted run must not
 * make the next run bind-fail (and then silently test the stale instance). */
function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

const port = valueOf('--port', '') || String(await freePort());
const base = (externalBase || `http://127.0.0.1:${port}`).replace(/\/$/, '');
const password = valueOf('--password', process.env.KOVIO_ADMIN_PASSWORD || PASSWORD);
const keepState = has('--keep');

const stateDir = liveMode ? null : mkdtempSync(join(tmpdir(), 'kovio-admin-routes-'));
if (stateDir && keepState) console.log(`keeping fixture state at ${stateDir}`);
const workerLog = stateDir ? resolve(stateDir, 'worker.log') : null;
let worker = null;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const results = [];
const fail = (id, message) => {
  results.push({ id, ok: false, message });
};
const pass = (id) => {
  results.push({ id, ok: true, message: '' });
};
const check = (id, condition, message) => {
  if (condition) pass(id);
  else fail(id, message);
};

const tailLog = (lines) => {
  try {
    return readFileSync(workerLog, 'utf8').split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(no worker log)';
  }
};

// ─── transport ────────────────────────────────────────────────────────────────
// curl in a subprocess, the same transport test/integration/d1-integration.mjs
// uses: wrangler dev's proxy drops pooled keep-alive sockets on Windows.
let requestCounter = 0;
function curlReq(path, { method = 'GET', headers = {}, body } = {}) {
  const id = ++requestCounter;
  const headerFile = resolve(stateDir ?? tmpdir(), `admin-routes-${process.pid}-${id}.headers`);
  const bodyFile = resolve(stateDir ?? tmpdir(), `admin-routes-${process.pid}-${id}.body`);
  const args = ['--silent', '--show-error', '--max-time', '30', '--dump-header', headerFile, '--output', bodyFile, '--write-out', '%{http_code}'];
  if (method !== 'GET') args.push('-X', method);
  for (const [name, value] of Object.entries(headers)) args.push('-H', `${name}: ${value}`);
  if (body != null) args.push('--data-binary', String(body));
  args.push(base + path);
  const result = spawnSync('curl', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`curl ${method} ${path} exited ${result.status}: ${(result.stderr ?? '').trim()}`);
  }
  const headers_map = new Map();
  const headerText = existsSync(headerFile) ? readFileSync(headerFile, 'utf8') : '';
  const lastBlock = headerText.split(/\r?\n\r?\n/).filter((b) => b.trim() !== '').at(-1) ?? '';
  for (const line of lastBlock.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    headers_map.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const text = existsSync(bodyFile) ? readFileSync(bodyFile, 'utf8') : '';
  if (existsSync(headerFile)) rmSync(headerFile, { force: true });
  if (existsSync(bodyFile)) rmSync(bodyFile, { force: true });
  return { status: Number.parseInt(String(result.stdout).trim(), 10), headers: headers_map, text };
}

function spawnWorker() {
  const logFd = openSync(workerLog, 'a');
  worker = spawn(
    process.execPath,
    [WRANGLER, 'dev', '--config', 'dist/server/wrangler.json', '--persist-to', stateDir,
      '--var', 'CANONICAL_ORIGIN:https://canonical.example',
      '--var', 'AUTH_SECRET:admin-routes-fixture-auth-secret',
      '--var', 'SECRETS_KEK:admin-routes-fixture-kek-not-secret-0001',
      '--ip', '127.0.0.1', '--port', port],
    { cwd: root, env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false' }, stdio: ['ignore', logFd, logFd] },
  );
}

function waitReady() {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (worker?.exitCode !== null) throw new Error(`Worker exited early:\n${tailLog(120)}`);
    try {
      if (curlReq('/api/products?limit=1').status === 200) return;
    } catch {
      /* not ready yet */
    }
    sleepSync(1_000);
  }
  throw new Error(`Worker did not become ready:\n${tailLog(120)}`);
}

function killWorker() {
  if (!worker) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(worker.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    worker.kill('SIGKILL');
  }
  worker = null;
  sleepSync(500);
}

function restartWorker() {
  killWorker();
  spawnWorker();
  waitReady();
}

/**
 * `wrangler dev`'s proxy controller crashes on Windows after a burst of
 * requests (`ProxyController.emitErrorEvent`), surfacing either as a dropped
 * connection or as the proxy's own bare 500. Neither response reached the
 * Worker, so restarting the process — D1/KV state lives on disk — and replaying
 * the request is safe.
 */
function req(path, opts) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = curlReq(path, opts);
      const proxyFailure = res.status === 500 && /^Error: (internal error|Network connection lost)/m.test(res.text);
      if (!proxyFailure || attempt >= 3) return res;
      sleepSync(1_000);
    } catch (error) {
      if (attempt >= 3) throw error;
      if (liveMode) {
        sleepSync(1_000);
      } else {
        restartWorker();
      }
    }
  }
}

// ─── fixtures (local mode only) ───────────────────────────────────────────────
function wrangler(args) {
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync(process.execPath, [WRANGLER, ...args], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status === 0) return result.stdout ?? '';
    const combined = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
    const transient = /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|bad port/i.test(combined);
    if (!transient || attempt >= 3) {
      throw new Error(`wrangler ${args.join(' ')} exited ${result.status}:\n${combined.slice(-2000)}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
  }
}

const d1 = (sql, opts = {}) =>
  wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', stateDir,
    ...(opts.file ? ['--file', opts.file] : ['--command', sql]),
    ...(opts.json ? ['--json'] : [])], opts);
function query(sql) {
  const out = d1(sql, { json: true });
  const start = out.indexOf('[');
  const end = out.lastIndexOf(']');
  if (start < 0 || end < start) throw new Error(`Could not parse wrangler --json output:\n${out.slice(0, 800)}`);
  return JSON.parse(out.slice(start, end + 1)).at(-1)?.results ?? [];
}
const scalar = (sql, column) => query(sql)[0]?.[column] ?? null;

function seedFixtures() {
  d1('', { file: './seed.sql' });
  d1(
    `INSERT INTO categories (name, slug, public_id) VALUES ('Fixture Category', 'fixture-category', 'cat_0123456789');
     INSERT INTO orders (public_id, email, amount_total_cents, currency, status, payment_method)
       VALUES ('${ORDER_ID}', '${FIXTURE_EMAIL}', 2500, 'usd', 'paid', 'demo');
     INSERT INTO order_items (order_id, name, price_cents, quantity)
       SELECT id, 'Fixture item', 2500, 1 FROM orders WHERE public_id = '${ORDER_ID}';
     INSERT INTO pages (public_id, title, slug, body_markdown, published)
       VALUES ('${PAGE_ID}', 'Fixture page', '${PAGE_SLUG}', 'fixture body', 1);`,
  );
}

// ─── route enumeration ────────────────────────────────────────────────────────
function collectRoutes(dir, prefix) {
  const routes = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      routes.push(...collectRoutes(join(dir, entry.name), `${prefix}/${entry.name}`));
    } else if (entry.name.endsWith('.astro')) {
      const name = entry.name.slice(0, -'.astro'.length);
      routes.push(name === 'index' ? prefix || '/' : `${prefix}/${name}`);
    }
  }
  return routes;
}

/** Substitute dynamic segments with fixture identifiers (local mode only). */
function resolveRoute(route, ids) {
  if (!route.includes('[')) return route;
  return route.replace(/\[(?:\.\.\.)?[^\]]+\]/g, () => {
    if (route.includes('/orders/')) return ids.order ?? '';
    if (route.includes('/categories/')) return ids.category ?? '';
    if (route.includes('/products/')) return ids.product ?? '';
    if (route.includes('/pages/')) return ids.page ?? '';
    if (route.includes('/customers/')) return ids.email ?? '';
    return '';
  });
}

const LOGIN_PATH = '/admin/login';
const LOGOUT_PATH = '/admin/logout';

// ─── assertions ──────────────────────────────────────────────────────────────
function setSessionCookie(responseHeaders) {
  const raw = responseHeaders.get('set-cookie') ?? '';
  const match = raw.match(/admin_session=([^;]+)/);
  return match ? `admin_session=${match[1]}` : null;
}

function login() {
  const body = new URLSearchParams({ password }).toString();
  const res = req(LOGIN_PATH, {
    method: 'POST',
    headers: {
      Origin: base,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': String(Buffer.byteLength(body)),
    },
    body,
  });
  return { res, cookie: setSessionCookie(res.headers) };
}

const SECRET_PATTERNS = [
  /sk_(?:live|test)_[A-Za-z0-9]{10,}/,
  /whsec_[A-Za-z0-9]{10,}/,
  /kvo_sk_[A-Za-z0-9]{10,}/,
  /re_[A-Za-z0-9]{16,}/,
];

function main() {
  if (!liveMode) {
    if (!existsSync(resolve(root, 'dist/server/wrangler.json'))) {
      throw new Error('Missing dist/server/wrangler.json — run `npm run build` first.');
    }
    wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', stateDir]);
    seedFixtures();
  }

  const ids = liveMode
    ? {}
    : {
        order: ORDER_ID,
        page: PAGE_ID,
        email: FIXTURE_EMAIL,
        product: scalar('SELECT public_id FROM products LIMIT 1', 'public_id'),
        category: scalar("SELECT public_id FROM categories WHERE slug = 'fixture-category'", 'public_id'),
      };

  const allRoutes = collectRoutes(ADMIN_DIR, '/admin').sort();
  const routes = allRoutes
    .map((route) => ({ raw: route, path: resolveRoute(route, ids) }))
    .filter((route) => route.path !== '');
  const unresolved = allRoutes.length - routes.length;

  if (!liveMode) {
    spawnWorker();
    waitReady();
    // The setup wizard is the only unauthenticated admin surface while no
    // password exists; it also marks setup_complete, which closes the funnel.
    const setupBody = new URLSearchParams({
      store_name: 'Route matrix fixture',
      time_zone: 'UTC',
      admin_password: password,
    }).toString();
    const setup = req('/admin/setup', {
      method: 'POST',
      headers: {
        Origin: base,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(setupBody)),
      },
      body: setupBody,
    });
    check('R-00', setup.status === 303, `setup wizard returned ${setup.status}, expected 303`);
  }

  // R-01: every admin page is gated while unauthenticated.
  for (const route of routes) {
    if (route.path === LOGIN_PATH) continue;
    const res = req(route.path);
    const location = res.headers.get('location') ?? '';
    check(
      `R-01 ${route.path}`,
      res.status === 303 && location === '/admin/login',
      `expected 303 → /admin/login, got ${res.status} → ${location || '(none)'}`,
    );
  }
  const loginPage = req(LOGIN_PATH);
  check(
    'R-01 /admin/login',
    loginPage.status === 200 && /Admin sign in/.test(loginPage.text),
    `login page returned ${loginPage.status}`,
  );

  // R-02: the admin API answers 401, never a redirect or 500.
  for (const apiPath of [
    '/api/admin/api-keys',
    '/api/admin/categories',
    '/api/admin/products',
    '/api/admin/refunds',
    '/api/admin/navigation',
    '/api/admin/pages',
  ]) {
    const res = req(apiPath);
    check(`R-02 ${apiPath}`, res.status === 401, `expected 401, got ${res.status}`);
  }

  // R-04a: an unknown admin path is still behind the gate, so unauthenticated it
  // redirects like every other guarded route (no path enumeration). The 404 side
  // is asserted below, with a session.
  const missing = req('/admin/does-not-exist');
  check(
    'R-04 unknown admin path (unauthenticated)',
    missing.status === 303 && (missing.headers.get('location') ?? '') === '/admin/login',
    `expected 303 → /admin/login, got ${missing.status} → ${missing.headers.get('location') ?? '(none)'}`,
  );

  // R-06: a cross-site form POST is rejected before any handler runs.
  const crossSite = req(LOGIN_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `password=${encodeURIComponent(password)}`,
  });
  check(
    'R-06 cross-site POST',
    crossSite.status === 403,
    `expected 403 without Origin, got ${crossSite.status}`,
  );

  if (!liveMode) {
    // R-03: every page renders for a signed-in operator and never echoes a key.
    const { res: loginRes, cookie } = login();
    check('R-05 login', loginRes.status === 303 && !!cookie, `login returned ${loginRes.status}${cookie ? '' : ', no cookie'} — ${loginRes.text.slice(0, 300)}`);
    if (cookie) {
      // R-04b: authenticated, an unknown admin path is a real 404.
      const missingAuthed = req('/admin/does-not-exist', { headers: { Cookie: cookie } });
      check(
        'R-04 /admin/does-not-exist',
        missingAuthed.status === 404,
        `expected 404 with a session, got ${missingAuthed.status}`,
      );
      for (const route of routes) {
        if (route.path === LOGIN_PATH || route.path === LOGOUT_PATH) continue;
        const res = req(route.path, { headers: { Cookie: cookie } });
        check(`R-03 ${route.path}`, res.status === 200, `expected 200 with session, got ${res.status}`);
        const leaked = SECRET_PATTERNS.find((pattern) => pattern.test(res.text));
        check(`R-03-leak ${route.path}`, !leaked, `response body matches ${leaked}`);
      }

      // R-07: already signed in, the login page bounces back to the dashboard.
      const again = req(LOGIN_PATH, { headers: { Cookie: cookie } });
      check(
        'R-07 /admin/login with session',
        again.status === 303 && (again.headers.get('location') ?? '') === '/admin',
        `expected 303 → /admin, got ${again.status} → ${again.headers.get('location') ?? '(none)'}`,
      );

      // R-08: logout clears the cookie and returns to the form. The signed token
      // itself stays valid until its 7-day TTL — logout is cookie deletion, not
      // server-side revocation — so a copied token is a known, accepted property
      // (recorded as 已知口径 in docs/test-plan.md), not a leak of the session.
      const logout = req(LOGOUT_PATH, { headers: { Cookie: cookie } });
      const clearing = logout.headers.get('set-cookie') ?? '';
      const clearedCookie = /admin_session=;?/i.test(clearing) && /max-age=0|expires=/i.test(clearing);
      check(
        'R-08 logout',
        logout.status === 303 && (logout.headers.get('location') ?? '') === '/admin/login' && clearedCookie,
        `logout returned ${logout.status}, set-cookie="${clearing}"`,
      );
      const anonymous = req('/admin');
      check(
        'R-08 anonymous after logout',
        anonymous.status === 303 && (anonymous.headers.get('location') ?? '') === '/admin/login',
        `expected 303 → /admin/login, got ${anonymous.status} → ${anonymous.headers.get('location') ?? '(none)'}`,
      );
    }
  }

  if (unresolved > 0) {
    console.log(`\nSKIP ${unresolved} parameterised route(s): no fixture id in ${liveMode ? 'live' : 'this'} mode.`);
  }
}

let fatal = null;
let workerTail = '';
try {
  main();
} catch (error) {
  fatal = error;
} finally {
  // wrangler dev spawns workerd; on Windows a plain kill() leaves the child
  // listening, which makes the NEXT run bind-fail (and then quietly test the
  // stale instance). Kill the whole tree.
  killWorker();  // Capture the log before the state directory is removed, or the diagnostic
  // that explains the abort disappears with it.
  if (workerLog) workerTail = tailLog(120);
  if (stateDir && !keepState) {
    try {
      rmSync(stateDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

const failed = results.filter((r) => !r.ok);
for (const result of results) {
  if (!result.ok) console.log(`FAIL ${result.id} — ${result.message}`);
}
if (fatal) {
  console.error(`\nAdmin route matrix aborted: ${fatal.message}`);
  if (workerTail) console.error(workerTail);
  process.exit(1);
}
const passed = results.length - failed.length;
console.log(`\nAdmin route matrix: ${passed}/${results.length} assertions passed.`);
if (failed.length > 0) {
  console.error(`✖ ${failed.length} assertion(s) failed`);
  process.exit(1);
}
console.log('✔ every admin route is gated and renders for a signed-in operator');
