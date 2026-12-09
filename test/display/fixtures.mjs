#!/usr/bin/env node
// Display-gate fixtures (D3) — reproducible local state for every matrix cell.
// SAFETY: this script ONLY ever talks to a LOCAL D1 (--local, isolated
// --persist-to directory). It refuses to run if --remote appears anywhere or
// the state directory looks remote. Fixture SQL must NEVER be run against the
// remote database. The state directory is shared with `npm run preview:display`.
//
// Usage:
//   node --experimental-strip-types test/display/fixtures.mjs init
//   node --experimental-strip-types test/display/fixtures.mjs tax <inclusive|exclusive|zero|unconfigured|off>
//   node --experimental-strip-types test/display/fixtures.mjs shipping <default|limited>
//   node --experimental-strip-types test/display/fixtures.mjs state <pay-expired|order-refunded|email-retry|corrupt-tax|corrupt-shipping|empty-catalog|restore-catalog>
//   node --experimental-strip-types test/display/fixtures.mjs customer-link [email]
//   node --experimental-strip-types test/display/fixtures.mjs admin-hash [--password=...]
//   node --experimental-strip-types test/display/fixtures.mjs vault-key [--name=lnbits_api_key --value=...]

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../../src/features/auth/password.ts';
import { encryptSecret } from '../../src/features/secrets/crypto.ts';
import { signToken } from '../../src/features/auth/token.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');

// --- Safety guard: local only, always. ---
if (process.argv.includes('--remote') || /remote/i.test(process.env.DISPLAY_STATE_DIR ?? '')) {
  console.error('Refusing to run: display fixtures are LOCAL-ONLY (no --remote, no remote state dir).');
  process.exit(2);
}

const STATE_DIR = process.env.DISPLAY_STATE_DIR ?? resolve(root, '.wrangler/display-state');
const PREVIEW_BASE = 'http://127.0.0.1:8792';
// Fixture-only secrets. These MUST match `preview:display` in package.json.
const FIXTURE_KEK = 'display-fixture-kek-not-secret-0001';
const AUTH_SECRET = 'display-fixture-auth-secret';
const ADMIN_PASSWORD = 'display-fixture-password';
const LNBITS_API_KEY = 'display-fixture-lnbits-key';
const STUB_URL = 'https://cloud.sandbox.v2.trae.cn:8793';

const sqlStr = (v) => `'${String(v).replaceAll("'", "''")}'`;

function wrangler(args, { file } = {}) {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(process.execPath, [WRANGLER, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status === 0) return r.stdout ?? '';
    const combined = `${r.stderr ?? ''}\n${r.stdout ?? ''}`;
    if (attempt < 3 && /fetch failed|ECONNREFUSED|ECONNRESET|bad port/i.test(combined)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
      continue;
    }
    throw new Error(`wrangler ${args.join(' ')} exited ${r.status}:\n${combined.slice(-2000)}`);
  }
}
const d1 = (sql) => wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', STATE_DIR, '--command', sql]);
const d1File = (file) => wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', STATE_DIR, '--file', file]);
const setSetting = (key, value) =>
  d1(`INSERT INTO settings (key, value) VALUES (${sqlStr(key)}, ${sqlStr(value)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value;`);

const SHIPPING_DEFAULT = JSON.stringify({
  schema: 2, revision: 1, enabled: true, packageWeightGrams: 0,
  zones: [
    { name: 'Japan', countries: ['JP'], freeOverCents: 2501, rates: [
      { label: 'Standard', pricing: { type: 'flat', amountCents: 500 } },
      { label: 'Pickup in store', pricing: { type: 'pickup', amountCents: 0 } },
    ] },
    { name: 'United States', countries: ['US'], freeOverCents: null, rates: [
      { label: 'By weight', pricing: { type: 'weight', bands: [{ upToGrams: 1000, amountCents: 500 }] } },
    ] },
    { name: 'Rest of world', countries: ['*'], freeOverCents: null, rates: [
      { label: 'International', pricing: { type: 'flat', amountCents: 3000 } },
    ] },
  ],
});
const SHIPPING_LIMITED = JSON.stringify({
  schema: 2, revision: 2, enabled: true, packageWeightGrams: 0,
  zones: [
    { name: 'Japan', countries: ['JP'], freeOverCents: 2501, rates: [
      { label: 'Standard', pricing: { type: 'flat', amountCents: 500 } },
      { label: 'Pickup in store', pricing: { type: 'pickup', amountCents: 0 } },
    ] },
    { name: 'United States', countries: ['US'], freeOverCents: null, rates: [
      { label: 'By weight', pricing: { type: 'weight', bands: [{ upToGrams: 1000, amountCents: 500 }] } },
    ] },
  ],
});

const TAX_MODES = {
  inclusive: { schema: 1, revision: 1, enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] },
  exclusive: { schema: 1, revision: 2, enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: false }] },
  zero: { schema: 1, revision: 3, enabled: true, countries: [{ country: 'JP', rateBps: 0, inclusive: false }] },
  unconfigured: { schema: 1, revision: 4, enabled: true, countries: [{ country: 'US', rateBps: 825, inclusive: false }] },
};

async function init() {
  wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', STATE_DIR]);
  d1File('./seed.sql');
  d1("INSERT INTO settings (key, value) VALUES ('setup_complete', '1') ON CONFLICT(key) DO UPDATE SET value='1';");
  setSetting('accounts_enabled', '1');
  d1("UPDATE products SET public_id = 'prod_' || lower(substr(hex(randomblob(10)),1,10)) WHERE public_id IS NULL; UPDATE categories SET public_id = 'cat_' || lower(substr(hex(randomblob(10)),1,10)) WHERE public_id IS NULL;");

  // KV fixtures: digital deliverable file + one product image.
  wrangler(['kv', 'key', 'put', 'dl/deliverables/display/guide.txt', '--binding', 'STORAGE', '--local', '--persist-to', STATE_DIR, '--path', 'README.md', '--metadata', '{"contentType":"text/plain"}']);
  wrangler(['kv', 'key', 'put', 'img/display/heavy-cover.svg', '--binding', 'STORAGE', '--local', '--persist-to', STATE_DIR, '--path', 'public/favicon.svg', '--metadata', '{"contentType":"image/svg+xml"}']);

  // Admin password (fixture credential, generated PBKDF2 hash) + LNbits vault key.
  setSetting('admin_password_hash', await hashPassword(ADMIN_PASSWORD));
  setSetting('lightning_backend', 'lnbits');
  setSetting('lnbits_url', STUB_URL);
  setSetting('enc:lnbits_api_key', await encryptSecret(FIXTURE_KEK, LNBITS_API_KEY));
  // Fake-but-format-valid Resend key: makes getEmailProvider() non-null so
  // customer accounts unlock (accountsEnabled requires a configured provider).
  // Sends will fail at the real Resend API — fixture only, never used to send.
  setSetting('enc:resend_api_key', await encryptSecret(FIXTURE_KEK, 're_displayfixturekey123456'));

  setSetting('shipping_config', SHIPPING_DEFAULT);
  setSetting('tax_config', JSON.stringify(TAX_MODES.inclusive));

  // Display products (deterministic public IDs so documentation URLs are stable).
  try {
    d1(`DELETE FROM product_variants WHERE product_id IN (SELECT id FROM products WHERE slug LIKE 'disp-%');
        DELETE FROM product_extras WHERE product_id IN (SELECT id FROM products WHERE slug LIKE 'disp-%');
        DELETE FROM products WHERE slug LIKE 'disp-%';`);
  } catch {
    console.log('disp product cleanup skipped (referenced by existing fixture orders); keeping existing rows');
  }
  const product = (id, slug, name, description, price, stock, extra = {}) => {
    const cols = Object.keys(extra);
    const colList = cols.length ? `, ${cols.join(', ')}` : '';
    const valList = cols.length ? `, ${cols.map((c) => extra[c]).join(', ')}` : '';
    d1(`INSERT INTO products (public_id, name, slug, description, price_cents, stock${colList})
        SELECT ${sqlStr(id)}, ${sqlStr(name)}, ${sqlStr(slug)}, ${sqlStr(description)}, ${price}, ${stock}${valList}
        WHERE NOT EXISTS (SELECT 1 FROM products WHERE slug = ${sqlStr(slug)});`);
  };
  await product('prod_00000000d1', 'disp-digital-guide', 'Digital Guide', 'A downloadable guide (display fixture).', 1500, 10, { requires_shipping: '0', file_key: sqlStr('deliverables/display/guide.txt'), file_name: sqlStr('display-guide.txt'), file_size_bytes: '1' });
  await product('prod_00000000d2', 'disp-sold-out-tee', 'Sold Out Tee', 'Stock-zero fixture (B3/B7).', 2000, 0, { weight_grams: '500' });
  await product('prod_00000000d3', 'disp-heavy-crate', 'Heavy Crate', 'Overweight fixture for US weight bands (D5).', 3000, 5, { weight_grams: '2000', image_key: sqlStr('display/heavy-cover.svg') });
  await product('prod_00000000d4', 'disp-variant-tee', 'Variant Tee', 'Multi-variant fixture (PDP/cart B-group).', 2000, 20, { weight_grams: '800' });
  await product('prod_00000000d5', 'disp-threshold-mug', 'Threshold Mug', 'Price equals JP free-shipping threshold (D3).', 2501, 5, { weight_grams: '300' });
  await product('prod_00000000d6', 'disp-long-name-item', 'Very Long Product Name For Display Overflow Checking In Lists And Detail Pages 1234567890', 'Short.', 1000, 5, { weight_grams: '400' });
  await product('prod_00000000d7', 'disp-no-image-item', 'No Image Item', 'Missing-image fixture (B5).', 1100, 5, { weight_grams: '400' });
  d1(`UPDATE products SET variant_label='Size' WHERE slug='disp-variant-tee';
      INSERT INTO product_variants (product_id, public_id, label, price_cents, stock, position, weight_grams)
        SELECT id, 'var_00000000d1', 'Size L', 2200, 15, 0, 800 FROM products WHERE slug='disp-variant-tee'
        AND NOT EXISTS (SELECT 1 FROM product_variants WHERE public_id='var_00000000d1');
      INSERT INTO product_extras (product_id, public_id, label, price_delta_cents, position)
        SELECT id, 'xtra_00000000e1', 'Gift wrap', 150, 0 FROM products WHERE slug='disp-variant-tee'
        AND NOT EXISTS (SELECT 1 FROM product_extras WHERE public_id='xtra_00000000e1');`);

  // CMS fixtures for F5/F6 + sitemap checks (published vs draft).
  d1(`DELETE FROM menu_items WHERE location='footer' AND target_type='page' AND target_id IN (SELECT id FROM pages WHERE slug IN ('shipping','secret-draft'));
      DELETE FROM pages WHERE slug IN ('shipping','secret-draft');
      INSERT INTO pages (title, slug, body_markdown, published) VALUES ('Shipping Info', 'shipping', '## Shipping\n\nWe ship worldwide.', 1), ('Secret Draft', 'secret-draft', 'Not ready.', 0);
      INSERT INTO menu_items (location, target_type, target_id, position) SELECT 'footer', 'page', id, 0 FROM pages WHERE slug='shipping';
      INSERT INTO categories (name, slug) SELECT 'Apparel', 'apparel' WHERE NOT EXISTS (SELECT 1 FROM categories WHERE slug='apparel');
      INSERT INTO product_categories (product_id, category_id) SELECT p.id, c.id FROM products p, categories c WHERE p.slug='sample-tee' AND c.slug='apparel'
        AND NOT EXISTS (SELECT 1 FROM product_categories pc JOIN products p2 ON p2.id=pc.product_id JOIN categories c2 ON c2.id=pc.category_id WHERE p2.slug='sample-tee' AND c2.slug='apparel');`);

  console.log(`Display fixtures initialized (LOCAL state: ${STATE_DIR})`);
  console.log(`Admin fixture login: POST /admin/login password=${ADMIN_PASSWORD}`);
  console.log('Start the preview with: npm run preview:display');
  console.log('Start the LNbits stub with: npm run display:stub');
  console.log('Key URLs: /ja/products/disp-digital-guide /ja/products/disp-sold-out-tee /ja/products/disp-variant-tee /ja/checkout?method=lightning&product_id=prod_00000000d4');
}

// Demo checkout against the running preview (used by pay-expired / order-refunded / email-retry).
async function demoOrder({ settle = false } = {}) {
  // Fixture orders accumulate reservations across a shoot run; restock the
  // demo product so later states stay reachable.
  d1(`UPDATE product_variants SET stock=100 WHERE public_id='var_00000000d1';
      UPDATE products SET stock=100 WHERE slug='disp-variant-tee';`);
  const payload = {
    items: [{ slug: 'disp-variant-tee', quantity: 1, variant_id: 'var_00000000d1' }],
    method: 'demo',
    ship_to: { email: 'buyer@example.com', name: 'Display Fixture', line1: '1 Test St', city: 'Testville', postal: '12345', country: 'US' },
  };
  let checkout;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${PREVIEW_BASE}/api/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PREVIEW_BASE },
        body: JSON.stringify(payload),
      });
      checkout = await res.json();
      if (!res.ok) throw new Error(`checkout HTTP ${res.status}: ${JSON.stringify(checkout)}`);
      break;
    } catch (error) {
      if (attempt >= 3) throw new Error(`demo checkout failed (is preview:display running on ${PREVIEW_BASE}?): ${error.message}`);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  const payPathRaw = new URL(checkout.checkout_url).pathname;
  const payPath = payPathRaw.startsWith('/ja/') ? payPathRaw : `/ja${payPathRaw}`;
  const token = payPath.split('/pay/')[1];
  if (settle) {
    const res = await fetch(`${PREVIEW_BASE}${payPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PREVIEW_BASE },
      body: new URLSearchParams({ outcome: 'approve', email: 'buyer@example.com' }),
      redirect: 'manual',
    });
    if (res.status !== 303) throw new Error(`demo settle HTTP ${res.status}`);
    await res.text().catch(() => {});
  }
  return { publicId: checkout.order_public_id, token, payPath };
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case 'init':
      await init();
      return;
    case 'tax': {
      if (arg === 'off') {
        d1("DELETE FROM settings WHERE key='tax_config';");
        console.log('tax_config removed (fixed tax off)');
        return;
      }
      const mode = TAX_MODES[arg];
      if (!mode) throw new Error(`unknown tax mode: ${arg} (inclusive|exclusive|zero|unconfigured|off)`);
      setSetting('tax_config', JSON.stringify(mode));
      console.log(`tax_config = ${arg}: ${JSON.stringify(mode)}`);
      return;
    }
    case 'shipping': {
      if (arg === 'default') { setSetting('shipping_config', SHIPPING_DEFAULT); console.log('shipping_config = default (JP/US/*)'); return; }
      if (arg === 'limited') { setSetting('shipping_config', SHIPPING_LIMITED); console.log('shipping_config = limited (JP/US only, for D4 not-shippable)'); return; }
      throw new Error(`unknown shipping variant: ${arg} (default|limited)`);
    }
    case 'state': {
      if (arg === 'corrupt-tax') { setSetting('tax_config', '{bad json'); console.log('tax_config corrupted (G4 banner state)'); return; }
      if (arg === 'corrupt-shipping') { setSetting('shipping_config', '{bad json'); console.log('shipping_config corrupted (G4 banner state)'); return; }
      if (arg === 'empty-catalog') { d1('UPDATE products SET active=0;'); console.log('All products inactive (B8 empty catalog)'); return; }
      if (arg === 'restore-catalog') { d1('UPDATE products SET active=1;'); console.log('All products active again'); return; }
      if (arg === 'pay-expired') {
        const o = await demoOrder();
        d1(`UPDATE pending_payments SET status='expired', expires_at='2000-01-01T00:00:00.000Z' WHERE public_id=${sqlStr(o.publicId)};`);
        console.log(`E1 pay-expired: ${PREVIEW_BASE}${o.payPath}`);
        return;
      }
      if (arg === 'order-refunded') {
        const o = await demoOrder({ settle: true });
        d1(`UPDATE orders SET status='refunded', external_refunded_cents=amount_total_cents WHERE public_id=${sqlStr(o.publicId)};`);
        console.log(`E2 order-refunded: ${PREVIEW_BASE}/ja/order/${o.token}`);
        return;
      }
      if (arg === 'clear-orders') {
        d1(`DELETE FROM order_notifications;
            DELETE FROM refunds;
            DELETE FROM order_items;
            DELETE FROM order_item_ids;
            DELETE FROM order_inventory_exceptions;
            DELETE FROM orders;
            DELETE FROM pending_payments;
            DELETE FROM checkout_reservations;
            DELETE FROM order_guest_access;`);
        console.log('Orders cleared (G4 empty-list state)');
        return;
      }
      if (arg === 'order-discounted') {
        const o = await demoOrder({ settle: true });
        d1(`UPDATE orders SET discount_cents=500 WHERE public_id=${sqlStr(o.publicId)};`);
        console.log(`B11-alt order-discounted (admin detail): ${PREVIEW_BASE}/admin/orders/${o.publicId}`);
        return;
      }
      if (arg === 'email-retry') {
        const o = await demoOrder({ settle: true });
        d1(`UPDATE order_notifications SET state='pending', attempts=3, last_error=${sqlStr('fixture: simulated SMTP timeout')} WHERE order_id=(SELECT id FROM orders WHERE public_id=${sqlStr(o.publicId)});`);
        console.log(`G4 email-retry: ${PREVIEW_BASE}/admin/orders/${o.publicId}`);
        return;
      }
      throw new Error(`unknown state: ${arg}`);
    }
    case 'customer-link': {
      const email = arg ?? 'buyer@example.com';
      const token = await signToken(email, AUTH_SECRET, 15 * 60, Math.floor(Date.now() / 1000));
      console.log(`${PREVIEW_BASE}/ja/account/verify?token=${token}`);
      console.log(`(F2/F3: open it with a cookie jar, then visit /ja/account and /ja/account/addresses)`);
      return;
    }
    case 'admin-hash': {
      const pwArg = process.argv.find((a) => a.startsWith('--password='));
      const password = pwArg ? pwArg.split('=')[1] : ADMIN_PASSWORD;
      console.log(await hashPassword(password));
      return;
    }
    case 'vault-key': {
      const nameArg = process.argv.find((a) => a.startsWith('--name='));
      const valueArg = process.argv.find((a) => a.startsWith('--value='));
      const name = nameArg ? nameArg.split('=')[1] : 'lnbits_api_key';
      console.log(await encryptSecret(FIXTURE_KEK, valueArg ? valueArg.split('=')[1] : LNBITS_API_KEY));
      console.error(`(settings key: enc:${name})`);
      return;
    }
    default:
      console.error('Usage: fixtures.mjs <init|tax|shipping|state|customer-link|admin-hash|vault-key> [arg]');
      process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
