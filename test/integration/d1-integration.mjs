#!/usr/bin/env node
// Clean-room D1 integration gate — cross-platform Node port of the former
// d1-integration.sh, so `npm run verify` works on Windows without bash/WSL.
// Uses an isolated Miniflare state directory so neither a developer's normal
// local database nor production can be touched. Requires a production build
// (`npm run build`, or `npm run test:d1` which builds first).

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
if (!existsSync(resolve(root, 'dist/server/wrangler.json'))) {
  console.error('D1 integration failed: missing dist/server/wrangler.json — run `npm run build` first.');
  process.exit(1);
}

const stateDir = mkdtempSync(resolve(tmpdir(), 'minshop-d1-integration-'));
const workerLog = resolve(stateDir, 'worker.log');
const port = process.env.D1_TEST_PORT ?? '8791';
const base = `http://127.0.0.1:${port}`;
let worker = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  throw new Error(`D1 integration failed: ${message}`);
};
const tailLog = (lines) => {
  try {
    return readFileSync(workerLog, 'utf8').split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(no worker log)';
  }
};

function wrangler(args, { json = false } = {}) {
  // Wrangler's local runtime intermittently fails with "fetch failed" /
  // ECONNREFUSED before executing anything (same proxy flake as `dev`).
  // These fixture commands are re-runnable, so retry transient failures.
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync(process.execPath, [WRANGLER, ...args], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status === 0) {
      return json ? JSON.parse(result.stdout ?? '') : (result.stdout ?? '');
    }
    const combined = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
    const transient = /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|bad port/i.test(combined);
    if (!transient || attempt >= 3) {
      const detail = `--- stderr ---\n${(result.stderr ?? '').slice(-2000)}\n--- stdout (tail) ---\n${(result.stdout ?? '').slice(-2000)}`;
      fail(`wrangler ${args.join(' ')} exited ${result.status}:\n${detail}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
  }
}
const d1 = (sql, opts = {}) =>
  wrangler(
    ['d1', 'execute', 'DB', '--local', '--persist-to', stateDir,
      ...(opts.file ? ['--file', opts.file] : ['--command', sql]),
      ...(opts.json ? ['--json'] : [])],
    opts,
  );
const query = (sql) => d1(sql, { json: true })[0].results;
const scalar = (sql, column) => query(sql)[0]?.[column];

// curl subprocess per request — the same transport (and the same failure
// semantics: non-zero exit = no response) as the original bash script.
// Node's fetch/http pooling interacts badly with wrangler dev's proxy on
// Windows (dropped pooled sockets, proxy-controller crashes mid-run).
let requestCounter = 0;
function curlReq(path, { method = 'GET', headers = {}, body } = {}) {
  const id = ++requestCounter;
  const headerFile = resolve(stateDir, `resp-${id}.headers`);
  const bodyFile = resolve(stateDir, `resp-${id}.body`);
  const args = ['--silent', '--show-error', '--max-time', '30', '--dump-header', headerFile, '--output', bodyFile, '--write-out', '%{http_code}'];
  if (method === 'HEAD') args.push('--head');
  else if (method !== 'GET') args.push('-X', method);
  for (const [name, value] of Object.entries(headers)) args.push('-H', `${name}: ${value}`);
  if (body != null && method !== 'HEAD') args.push('--data-binary', String(body));
  args.push(base + path);
  const result = spawnSync('curl', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`curl ${method} ${path} exited ${result.status}: ${(result.stderr ?? '').trim()}`);
  }
  const status = Number.parseInt((result.stdout ?? '').trim(), 10);
  const headerText = existsSync(headerFile) ? readFileSync(headerFile, 'utf8') : '';
  const blocks = headerText.split(/\r?\n\r?\n/).filter((b) => b.trim() !== '');
  const lastBlock = blocks.at(-1) ?? '';
  const headerMap = new Map();
  for (const line of lastBlock.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!headerMap.has(name)) headerMap.set(name, []);
    headerMap.get(name).push(value);
  }
  const buffer = existsSync(bodyFile) ? readFileSync(bodyFile) : Buffer.alloc(0);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => {
        const values = headerMap.get(name.toLowerCase());
        return values ? values.join(', ') : null;
      },
      getSetCookie: () => headerMap.get('set-cookie') ?? [],
    },
    text: async () => buffer.toString('utf8'),
    json: async () => JSON.parse(buffer.toString('utf8')),
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  };
}

// wrangler dev's proxy intermittently crashes mid-run on Windows (its
// proxy-controller dies after a burst of requests, most reliably right after
// the cache-purge POST below). State lives in stateDir on disk, so a restart
// resumes the same D1/KV fixtures; a request that met a dead listener
// (ECONNREFUSED) never reached the Worker, so retrying it once after the
// restart is safe.
function spawnWorker() {
  const logFd = openSync(workerLog, 'a');
  worker = spawn(
    process.execPath,
    [WRANGLER, 'dev', '--config', 'dist/server/wrangler.json', '--persist-to', stateDir,
      '--var', 'CANONICAL_ORIGIN:https://canonical.example',
      '--var', 'AUTH_SECRET:integration-auth-secret',
      '--ip', '127.0.0.1', '--port', port],
    { cwd: root, env: { ...process.env, X_LOCAL_OBSERVABILITY: 'false' }, stdio: ['ignore', logFd, logFd] },
  );
}

async function waitReady() {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (worker.exitCode !== null) fail(`Worker exited early:\n${tailLog(160)}`);
    try {
      if (curlReq('/api/products?limit=1').ok) return;
    } catch { /* not ready yet */ }
    await sleep(1_000);
  }
  fail(`Worker did not become ready:\n${tailLog(160)}`);
}

async function req(path, opts) {
  try {
    return curlReq(path, opts);
  } catch (error) {
    if (worker && worker.exitCode !== null) {
      spawnWorker();
      await waitReady();
      return curlReq(path, opts);
    }
    throw error;
  }
}

async function assertCacheControl(path, expected, method = 'GET') {
  // `wrangler dev` occasionally drops a connection under load, which fetch
  // reports as a transport failure — no response at all. Retry only that. A
  // completed exchange is never retried, however bad its status.
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await req(path, { method });
      const bodyText = await res.text().catch(() => '');
      // The dev proxy surfaces a dropped connection as a 500 whose body is
      // the proxy's own error, not the Worker's — same transport failure the
      // curl version detected via exit code. Retry it like one.
      if (res.status === 500 && /^Error: (internal error|Network connection lost)/m.test(bodyText)) {
        throw new Error(`dev proxy dropped the connection for ${method} ${path}`);
      }
      const actual = res.headers.get('cache-control') ?? '';
      if (actual !== expected) {
        fail(
          `${method} ${path} cache-control was '${actual}' (expected '${expected}'; HTTP ${res.status})\n` +
            `--- response body (first 500 bytes) ---\n${bodyText.slice(0, 500)}\n--- wrangler log ---\n${tailLog(80)}`,
        );
      }
      return;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('D1 integration failed')) throw error;
      lastError = error;
      if (attempt < 3) await sleep(1_000);
    }
  }
  fail(`${method} ${path} — no response after 3 attempts (${lastError}). See the wrangler log below.\n${tailLog(80)}`);
}

// Idempotent status polls: retry transport-level junk (empty/non-JSON proxy
// responses) a few times before declaring failure.
async function fetchJson(path) {
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await req(path);
    const txt = await res.text();
    try {
      return JSON.parse(txt);
    } catch {
      last = new Error(`GET ${path} returned HTTP ${res.status} non-JSON: ${txt.slice(0, 200)}`);
      await sleep(1_000);
    }
  }
  throw last;
}

async function assertCacheTag(path, expected) {
  const res = await req(path);
  await res.text().catch(() => {});
  const actual = res.headers.get('cache-tag') ?? '';
  if (expected instanceof RegExp) {
    if (!expected.test(actual)) fail(`GET ${path} cache-tag was '${actual}' (expected pattern '${expected}')`);
  } else if (actual !== expected) {
    fail(`GET ${path} cache-tag was '${actual}' (expected '${expected}')`);
  }
}

try {
  // --- Fixtures: migrations + seed + integration rows, isolated state only ---
  // Wrangler's local runtime binds ephemeral ports; on Windows a pick inside
  // a Hyper-V-reserved range fails the whole apply with "bad port". Apply is
  // resumable (applied migrations are recorded), so retry it a few times.
  for (let attempt = 1; ; attempt++) {
    try {
      wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', stateDir]);
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(1_000);
    }
  }
  d1('', { file: './seed.sql' });
  d1("INSERT INTO settings (key, value) VALUES ('setup_complete', '1');");
  d1("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 30) INSERT INTO products (name, slug, description, price_cents, stock) SELECT 'Pagination Item ' || n, 'pagination-item-' || n, 'pagination fixture', 1000 + n, 10 FROM seq;");
  d1("INSERT INTO categories (name, slug) VALUES ('Apparel', 'apparel'); INSERT INTO product_categories (product_id, category_id) SELECT p.id, c.id FROM products p, categories c WHERE p.slug = 'sample-tee' AND c.slug = 'apparel';");
  // Storage fixtures live in the shared KV namespace under the adapter's own
  // prefixes (`img/` for public images, `dl/` for private deliverables).
  wrangler(['kv', 'key', 'put', 'img/media/cache-header-fixture.svg', '--binding', 'STORAGE', '--local', '--persist-to', stateDir, '--path', 'public/favicon.svg', '--metadata', '{"contentType":"image/svg+xml"}']);
  wrangler(['kv', 'key', 'put', 'dl/deliverables/integration/guide.txt', '--binding', 'STORAGE', '--local', '--persist-to', stateDir, '--path', 'README.md', '--metadata', '{"contentType":"text/plain"}']);
  d1("UPDATE products SET file_key = 'deliverables/integration/guide.txt', file_name = 'integration-guide.txt', file_mime = 'text/plain', file_size_bytes = 1 WHERE slug = 'sample-tee';");
  // Fixture rows need valid public_ids (hex ⊂ the Crockford alphabet).
  d1("UPDATE products SET public_id = 'prod_' || lower(substr(hex(randomblob(10)),1,10)) WHERE public_id IS NULL; UPDATE categories SET public_id = 'cat_' || lower(substr(hex(randomblob(10)),1,10)) WHERE public_id IS NULL;");

  const indexNames = new Set(
    query("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_orders_created', 'idx_orders_email_created', 'idx_products_active_created')").map((r) => r.name),
  );
  for (const indexName of ['idx_orders_created', 'idx_orders_email_created', 'idx_products_active_created']) {
    if (!indexNames.has(indexName)) fail(`missing query index ${indexName}`);
  }

  // --- Boot the production build's Worker against the isolated state ---
  // Observability capture (on by default since wrangler 4.118) adds collector
  // services to the dev proxy; with it on, the proxy intermittently answered a
  // request with its own bare 500 without ever invoking the Worker.
  spawnWorker();
  await waitReady();
  const catalog = await (await req('/api/products?limit=1')).json();
  if (!Number.isInteger(catalog.total) || catalog.total < 1) fail('seeded product total missing');
  if (!Array.isArray(catalog.products) || catalog.products.length !== 1) fail('catalog did not read D1');
  if (!catalog.products[0].slug || !Number.isInteger(catalog.products[0].price?.cents)) fail('catalog product shape is invalid');
  if (!catalog.products[0].url?.startsWith('https://canonical.example/products/')) fail('catalog product URL did not use CANONICAL_ORIGIN');
  if (!catalog.products[0].image?.startsWith('https://canonical.example/')) fail('catalog image URL did not use CANONICAL_ORIGIN');

  const searchPage = await (await req('/api/products?q=pagination&limit=10&offset=10')).json();
  if (searchPage.total !== 30) fail(`expected 30 search matches, got ${searchPage.total}`);
  if (searchPage.limit !== 10 || searchPage.offset !== 10) fail('search page metadata is wrong');
  if (!Array.isArray(searchPage.products) || searchPage.products.length !== 10) fail('search page did not return the requested window');

  const samplePage = await (await req('/api/products?q=sample&limit=2')).json();
  const tee = samplePage.products.find((p) => p.slug === 'sample-tee');
  if (!tee || !tee.categories?.includes('Apparel')) fail('catalog list did not include the product category');
  if (!tee?.id) fail('sample product has no id');
  const sampleId = String(tee.id);

  const mediaTables = new Set(
    query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('media','pages','page_media')").map((r) => r.name),
  );
  for (const table of ['media', 'page_media', 'pages']) {
    if (!mediaTables.has(table)) fail(`missing table ${table}`);
  }
  const missingImages = scalar("SELECT COUNT(*) AS missing FROM (SELECT image_key FROM product_images UNION SELECT image_key FROM products WHERE image_key IS NOT NULL AND image_key != '') refs LEFT JOIN media m ON m.image_key = refs.image_key WHERE m.id IS NULL", 'missing');
  if (missingImages !== 0) fail(`product image keys missing from media (count ${missingImages})`);

  // Plural public routes; retired singular URLs permanently redirect. The
  // locale middleware may first 302 to the localized path, so follow the
  // chain and assert the FINAL hop is the permanent redirect with query kept.
  for (const [oldPath, expected] of [['product/sample-tee', '/products/sample-tee'], ['category/apparel', '/categories/apparel']]) {
    let current = `/${oldPath}?sort=price`;
    let finalStatus = null;
    let finalLocation = '';
    for (let hop = 0; hop < 4; hop++) {
      const res = await req(current);
      await res.text().catch(() => {});
      finalLocation = res.headers.get('location') ?? '';
      finalStatus = res.status;
      if (res.status !== 301 && res.status !== 302) break;
      const next = new URL(finalLocation, base);
      if (hop === 3) break;
      current = next.pathname + next.search;
      if (res.status === 301) break;
    }
    const final = finalLocation ? new URL(finalLocation, base) : null;
    const pathnameOk = final && (final.pathname === expected || final.pathname === `/ja${expected}`);
    if (finalStatus !== 301 || !pathnameOk || final.search !== '?sort=price') {
      fail(`/${oldPath} did not permanently redirect to ${expected} (got ${finalStatus} ${finalLocation})`);
    }
  }
  for (const path of ['/ja/products/sample-tee', '/ja/categories/apparel']) {
    const res = await req(path);
    await res.text().catch(() => {});
    if (res.status !== 200) fail(`${path} returned ${res.status}`);
  }

  // Merchant-authored pages: published is public, drafts are neither.
  d1("INSERT INTO pages (title, slug, body_markdown, published) VALUES ('Shipping Info', 'shipping', '## Shipping\n\nWe ship worldwide.', 1), ('Secret Draft', 'secret-draft', 'Not ready.', 0);");
  d1("INSERT INTO menu_items (location, target_type, target_id, position) SELECT 'footer', 'page', id, 0 FROM pages WHERE slug = 'shipping';");
  const pageRes = await req('/ja/pages/shipping');
  const pageBody = await pageRes.text();
  if (pageRes.status !== 200) fail(`published page returned ${pageRes.status}`);
  if (!pageBody.includes('We ship worldwide.')) fail('published page did not render its Markdown');

  // Cache-Control: crawl every GET/HEAD route class.
  const publicCache = 'public, max-age=0, s-maxage=600';
  const privateCache = 'private, no-store';
  for (const path of ['/ja', '/ja/products', '/ja/products/sample-tee', '/ja/categories/apparel', '/ja/search?q=sample', '/ja/pages/shipping', '/robots.txt', '/sitemap.xml', '/llms.txt', '/api/products', '/api/products/sample-tee']) {
    await assertCacheControl(path, publicCache);
  }
  await assertCacheControl('/ja', publicCache, 'HEAD');
  for (const path of ['/ja/cart', '/ja/checkout', '/ja/express', '/payment-setup', '/partials/cart-count', '/ja/account', '/ja/account/login', '/ja/order/not-a-token', '/ja/order/not-a-token/status', '/ja/order/not-a-token/download/itm_k7m2qx8vn6', '/ja/pay/not-an-id', '/admin', '/api/admin/products', '/api/internal/cache-purge', '/api/cart', '/api/checkout']) {
    await assertCacheControl(path, privateCache);
  }
  const purgeRes = await req('/api/internal/cache-purge', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'MinshopDeploy invalid' },
    body: '{}',
  });
  await purgeRes.text().catch(() => {});
  if (purgeRes.status !== 401) fail(`unsigned deploy purge returned ${purgeRes.status}`);
  if ((purgeRes.headers.get('cache-control') ?? '') !== privateCache) fail('deploy purge response was cacheable');
  await assertCacheControl('/ja/product/sample-tee', publicCache);
  await assertCacheControl('/ja/category/apparel', publicCache);
  await assertCacheControl('/images/media/cache-header-fixture.svg', 'public, max-age=31536000, immutable');
  await assertCacheControl('/ja/pages/no-such-page', 'no-store');
  await assertCacheControl('/ja/not-a-route', privateCache);

  await assertCacheTag('/ja/pages/shipping', 'catalog,shell');
  await assertCacheTag('/robots.txt', 'catalog,shell');
  await assertCacheTag('/api/products/sample-tee', /^catalog,product:prod_[0-9a-z]+$/);
  await assertCacheTag('/ja/products/sample-tee', /^catalog,product:prod_[0-9a-z]+,shell$/);
  await assertCacheTag('/ja/cart', '');
  await assertCacheTag('/ja/not-a-route', '');

  const draftRes = await req('/ja/pages/secret-draft');
  await draftRes.text().catch(() => {});
  if (draftRes.status !== 404) fail(`draft page did not 404 (got ${draftRes.status})`);
  if (!(draftRes.headers.get('cache-control') ?? '').includes('no-store')) fail('draft 404 is missing cache-control: no-store');
  const missingRes = await req('/ja/pages/no-such-page');
  await missingRes.text().catch(() => {});
  if (missingRes.status !== 404) fail(`unknown page returned ${missingRes.status}`);

  d1("INSERT INTO menu_items (location, target_type, target_id, position) SELECT 'footer', 'page', id, 1 FROM pages WHERE slug = 'secret-draft';");
  const home = await (await req('/ja')).text();
  if (!home.includes('/pages/shipping')) fail('menu-linked page missing from the footer');
  if (home.includes('/pages/secret-draft')) fail('draft page leaked into the footer via a menu item');

  for (const surface of ['sitemap.xml', 'llms.txt']) {
    const body = await (await req(`/${surface}`)).text();
    if (!body.includes('/pages/shipping')) fail(`published page missing from ${surface}`);
    if (body.includes('secret-draft')) fail(`draft page leaked into ${surface}`);
    if (!body.includes('https://canonical.example/')) fail(`${surface} did not use CANONICAL_ORIGIN`);
  }
  const robots = await (await req('/robots.txt')).text();
  if (!robots.includes('Sitemap: https://canonical.example/sitemap.xml')) fail('robots.txt did not use CANONICAL_ORIGIN');

  // Cart cookie flow.
  const cartRes = await req('/api/cart', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, 'x-partial': '1' },
    body: new URLSearchParams({ _action: 'add', product_id: sampleId }),
  });
  await cartRes.text().catch(() => {});
  if (cartRes.status !== 204) fail(`add-to-cart returned HTTP ${cartRes.status}`);
  const cookie = (cartRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const cartCount = await (await req('/partials/cart-count', { headers: { cookie } })).json();
  if (cartCount.count !== 1) fail(`expected cart count 1, got ${cartCount.count}`);
  const cartFragment = await (await req('/partials/cart', { headers: { cookie } })).text();
  if (!cartFragment.includes('Sample Tee')) fail('private cart fragment did not resolve its product');

  const storefrontRes = await req('/ja?utm_source=integration', { headers: { cookie } });
  const storefrontBody = await storefrontRes.text();
  if ((storefrontRes.headers.get('cache-control') ?? '') !== publicCache) fail('cookied storefront shell was not cacheable');
  if (!storefrontBody.includes('<link rel="canonical" href="https://canonical.example/')) fail('storefront canonical did not use CANONICAL_ORIGIN');
  if (storefrontBody.includes('Cart (1)')) fail('shared storefront leaked a personalized cart count');

  // Demo checkout through the API: reserve → pending → settle → paid order.
  const stockOf = () => scalar("SELECT stock FROM products WHERE slug = 'sample-tee'", 'stock');
  const stockBeforeDemo = stockOf();
  const checkoutJson = JSON.stringify({ items: [{ slug: 'sample-tee', quantity: 1 }], method: 'demo', ship_to: { email: 'integration@example.com', name: 'Integration Test', line1: '1 Test St', city: 'Testville', postal: '12345', country: 'US' } });
  const checkoutRes = await req('/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: checkoutJson });
  const checkout = await checkoutRes.json();
  if (!checkoutRes.ok || !checkout.order_status_url) fail(`demo checkout failed (HTTP ${checkoutRes.status}): ${JSON.stringify(checkout)}`);
  const statusPath = (() => { const p = new URL(checkout.order_status_url).pathname; return p.startsWith('/ja/') ? p : `/ja${p}`; })();
  const confirming = await fetchJson(statusPath);
  if (confirming.status !== 'confirming') fail(`expected confirming, got ${confirming.status}`);
  const confirmingItemId = confirming.items?.[0]?.item_public_id;
  if (!confirmingItemId?.startsWith('itm_')) fail('confirming item has no itm_ identity');
  if (stockOf() !== stockBeforeDemo - 1) fail('demo checkout did not reserve one unit of stock');

  // In-app rails must be judged on the submitted destination, not the first zone.
  const twoZoneConfig = JSON.stringify({ schema: 2, revision: 1, enabled: true, packageWeightGrams: 0, zones: [{ name: 'United States', countries: ['US'], rates: [{ label: 'By weight', pricing: { type: 'weight', bands: [{ upToGrams: 1000, amountCents: 500 }] } }] , freeOverCents: null }, { name: 'Rest of world', countries: ['*'], rates: [{ label: 'International', pricing: { type: 'flat', amountCents: 3000 } }], freeOverCents: null }] });
  d1(`INSERT INTO settings (key, value) VALUES ('shipping_config', '${twoZoneConfig.replaceAll("'", "''")}')`);
  const demoPost = (country) => req('/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ items: [{ slug: 'sample-tee', quantity: 1 }], method: 'demo', ship_to: { email: 'integration@example.com', name: 'Integration Test', line1: '1 Test St', city: 'Testville', postal: '12345', country } }) });
  const caRes = await demoPost('CA');
  const caBody = await caRes.text();
  if (caRes.status !== 200) fail(`catch-all destination refused (HTTP ${caRes.status}): ${caBody}`);
  const usRes = await demoPost('US');
  const usBody = await usRes.json();
  if (usRes.status !== 422) fail(`weight-only zone with weightless products returned HTTP ${usRes.status} (expected 422)`);
  if (usBody.reason !== 'missing_weight') fail(`expected reason missing_weight, got ${usBody.reason}`);
  if (!Array.isArray(usBody.items) || !usBody.items.some((i) => i.name === 'Sample Tee')) fail('missing_weight response did not name the product');
  d1("DELETE FROM settings WHERE key = 'shipping_config'");

  const noShipRes = await req('/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ items: [{ slug: 'sample-tee', quantity: 1 }], method: 'demo' }) });
  await noShipRes.text().catch(() => {});
  if (noShipRes.status !== 400) fail(`shipped demo checkout without ship_to returned HTTP ${noShipRes.status} (expected 400)`);

  const payPath = (() => { const p = new URL(checkout.checkout_url).pathname; return p.startsWith('/ja/') ? p : `/ja${p}`; })();
  const orderId = checkout.order_public_id;
  if (!orderId) fail('demo checkout returned no order_public_id');

  // Originless decline on the capability URL (token is the credential).
  const declineRes = await req(payPath, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ outcome: 'decline', email: 'integration@example.com' }) });
  const declineBody = await declineRes.text();
  if (declineRes.status !== 200 || !declineBody.includes('Payment declined')) fail(`originless capability payment returned HTTP ${declineRes.status}`);

  const stockBeforeSettle = stockOf();
  const settleRes = await req(payPath, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ outcome: 'approve', email: 'integration@example.com' }) });
  await settleRes.text().catch(() => {});
  if (settleRes.status !== 303) fail(`demo settlement returned HTTP ${settleRes.status}`);
  if (stockOf() !== stockBeforeSettle) fail('demo settlement decremented reserved stock twice');
  if (scalar(`SELECT status FROM checkout_reservations WHERE public_id = '${orderId}'`, 'status') !== 'settled') fail('demo reservation did not end settled');

  let paidRes = null;
  let paid = null;
  for (let attempt = 0; attempt < 3 && !paid; attempt++) {
    paidRes = await req(statusPath);
    const paidBody = await paidRes.text();
    try {
      paid = JSON.parse(paidBody);
    } catch {
      await sleep(1_000);
    }
  }
  if (!paid) fail('paid status poll returned non-JSON after retries');
  if (paid.status !== 'paid') fail(`expected paid, got ${paid.status}`);
  if (paid.items?.[0]?.item_public_id !== confirmingItemId) fail('item identity changed at settlement');
  if (!paid.items?.[0]?.download_url) fail('paid deliverable has no download URL');
  if ((paidRes.headers.get('cache-control') ?? '') !== privateCache) fail('status response was cacheable');
  const downloadPath = (() => { const p = new URL(paid.items[0].download_url).pathname; return p.startsWith('/ja/') ? p : `/ja${p}`; })();
  const downloadRes = await req(downloadPath);
  const downloaded = Buffer.from(await downloadRes.arrayBuffer());
  const readme = readFileSync(resolve(root, 'README.md'));
  if (!downloaded.equals(readme)) fail('downloaded guide bytes differ from README.md');
  if (!(downloadRes.headers.get('content-disposition') ?? '').includes('attachment; filename="integration-guide.txt"')) fail('download did not use its snapshotted filename');
  if (scalar(`SELECT downloads FROM order_items WHERE public_id = '${confirmingItemId}'`, 'downloads') !== 1) fail('download counter was not 1');

  const guestToken = payPath.split('/pay/')[1];
  const confirmation = await (await req(`/ja/order/${guestToken}`)).text();
  if (!confirmation.includes('Sample Tee')) fail('committed order was not readable via its guest token');
  const bareRes = await req(`/ja/order/${orderId}`);
  await bareRes.text().catch(() => {});
  if (bareRes.status !== 404) fail(`bare order public id granted access (HTTP ${bareRes.status})`);

  // --- Digital-only cart via the in-app checkout PAGE (direct URL) ---
  // Regression: the page used to ignore `shippingRequired`, so a digital cart
  // was taxed by the geo/selector-guessed country and charged shipping like a
  // parcel. With a JP inclusive rule saved, a digital order must still settle
  // at exactly the goods price with shipping 0 / tax 0, and the Lightning page
  // must render an email-only form (no address/shipping fields).
  const digitalId = `prod_${randomBytes(5).toString('hex')}`;
  d1(`INSERT INTO products (public_id, name, slug, description, price_cents, stock, requires_shipping) VALUES ('${digitalId}', 'Digital Guide', 'digital-guide', 'A downloadable guide.', 1500, 10, 0);`);
  d1(`INSERT INTO settings (key, value) VALUES ('tax_config', '${JSON.stringify({ schema: 1, revision: 1, enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] })}');`);
  const getFollowingCheckoutRedirects = async (path) => {
    let current = path;
    for (let hop = 0; hop < 4; hop++) {
      const res = await req(current);
      const location = res.headers.get('location') ?? '';
      await res.text().catch(() => {});
      if ((res.status === 301 || res.status === 302 || res.status === 303) && location && new URL(location, base).pathname.includes('/checkout')) {
        const next = new URL(location, base);
        current = next.pathname + next.search;
        continue;
      }
      return { res, location };
    }
    fail(`too many redirects from ${path}`);
  };
  const demoDigital = await getFollowingCheckoutRedirects(`/checkout?method=demo&product_id=${digitalId}`);
  if (demoDigital.res.status !== 303 || !demoDigital.location.includes('/pay/')) {
    fail(`digital demo page did not finalize to /pay (HTTP ${demoDigital.res.status} ${demoDigital.location})`);
  }
  const digitalPending = query("SELECT shipping_cents, tax_cents, amount_total_cents FROM pending_payments WHERE items LIKE '%Digital Guide%' ORDER BY created_at DESC LIMIT 1")[0];
  if (!digitalPending) fail('digital demo checkout created no pending payment');
  if (digitalPending.shipping_cents !== 0) fail(`digital order charged shipping (${digitalPending.shipping_cents})`);
  if (digitalPending.tax_cents !== 0) fail(`digital order was taxed by a guessed country (tax ${digitalPending.tax_cents})`);
  if (digitalPending.amount_total_cents !== 1500) fail(`digital order total was ${digitalPending.amount_total_cents}, expected goods price 1500`);
  // (The email-only form branch for non-demo rails shares this same
  // finalize path; rendering it needs a configured Lightning backend —
  // vault secrets — which is outside this fixture's scope.)
  d1("DELETE FROM settings WHERE key = 'tax_config'");

  // The built artifact must really expose the scheduled (cron) handler.
  const scheduledRes = await req('/cdn-cgi/handler/scheduled');
  await scheduledRes.text().catch(() => {});
  if (scheduledRes.status !== 200) fail(`built worker exposes no scheduled handler (got ${scheduledRes.status})`);

  console.log('D1 integration passed: migrations + seed + bound reads + paid-order write/read + digital page boundary + cron handler');
} catch (error) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
} finally {
  if (worker && worker.exitCode === null) {
    if (process.platform === 'win32') {
      // kill() only terminates the wrangler node process on Windows; workerd is
      // a child and keeps temp-state handles open, which made cleanup fail with
      // ENOTEMPTY. taskkill /T takes the whole tree down.
      spawnSync('taskkill', ['/pid', String(worker.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      worker.kill('SIGTERM');
    }
    const deadline = Date.now() + 5_000;
    while (worker.exitCode === null && Date.now() < deadline) {
      await sleep(100).catch(() => {});
    }
    if (worker.exitCode === null) worker.kill('SIGKILL');
  }
  try {
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    // Cleanup must not turn a passing gate red; a stray temp dir is recoverable.
    console.warn(`D1 integration: could not remove ${stateDir} (${error?.code ?? error})`);
  }
}
