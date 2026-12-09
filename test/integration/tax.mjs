import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { taxFor } from '../../src/features/tax/calculator.ts';
import {
  fingerprintTaxConfig,
  parseTaxConfig,
  replaceInvalidTaxConfig,
  saveTaxConfig,
} from '../../src/features/tax/settings.ts';
import { recordPaidOrder } from '../../src/features/orders/db.ts';
import { createPendingPayment, pendingToPaidOrder } from '../../src/features/payments/lightning/pending.ts';
import { effectiveTax } from '../../src/features/tax/effective.ts';
import { checkoutTaxIntent } from '../../src/features/tax/checkoutIntent.ts';

// Pure rules + the real D1 document guards. A mocked database cannot show that
// the revision guard and the fingerprint-bound replacement actually serialize.

const mf = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("ok") } }',
  compatibilityDate: '2026-07-20',
  d1Databases: ['DB'],
});

let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`  ✗ ${name}\n    ${err.message}`);
  }
};

try {
  const db = await mf.getD1Database('DB');
  for (const sql of [
    'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)',
    'CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT UNIQUE, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, description TEXT NOT NULL, price_cents INTEGER NOT NULL, currency TEXT NOT NULL, stock INTEGER NOT NULL, active INTEGER NOT NULL, file_key TEXT)',
    'CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_session_id TEXT NOT NULL UNIQUE, public_id TEXT NOT NULL UNIQUE, email TEXT, amount_total_cents INTEGER NOT NULL, shipping_cents INTEGER NOT NULL DEFAULT 0, shipping_label TEXT, shipping_weight_grams INTEGER, delivery_method TEXT, discount_cents INTEGER NOT NULL DEFAULT 0, tax_cents INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL, ship_address TEXT, status TEXT NOT NULL, payment_method TEXT, settlement_token TEXT, provider_payment_id TEXT, tax_rate_bps INTEGER, tax_inclusive INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, product_id INTEGER, variant_id INTEGER, name TEXT NOT NULL, price_cents INTEGER NOT NULL, quantity INTEGER NOT NULL, public_id TEXT UNIQUE, file_key TEXT, file_name TEXT, file_mime TEXT, file_size_bytes INTEGER, downloads INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE order_item_ids (public_id TEXT PRIMARY KEY, order_public_id TEXT NOT NULL)',
    'CREATE TABLE order_inventory_exceptions (id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL UNIQUE, order_id INTEGER NOT NULL, product_id INTEGER NOT NULL, variant_id INTEGER, requested_qty INTEGER NOT NULL, consumed_qty INTEGER NOT NULL, shortfall_qty INTEGER NOT NULL, resolved_at TEXT)',
    'CREATE TABLE checkout_reservations (public_id TEXT PRIMARY KEY, items TEXT NOT NULL, payment_method TEXT NOT NULL, status TEXT NOT NULL DEFAULT "active", expires_at TEXT NOT NULL, terminal_at TEXT)',
    `CREATE TABLE order_notifications (order_id INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, lease_expires_at TEXT, last_error TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), sent_at TEXT, PRIMARY KEY (order_id, kind))`,
    `CREATE TABLE pending_payments (payment_hash TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, backend TEXT NOT NULL, bolt11 TEXT, amount_sat INTEGER, amount_total_cents INTEGER NOT NULL, currency TEXT NOT NULL, email TEXT, items TEXT, shipping_cents INTEGER NOT NULL DEFAULT 0, tax_cents INTEGER NOT NULL DEFAULT 0, tax_rate_bps INTEGER, tax_inclusive INTEGER NOT NULL DEFAULT 0, shipping_label TEXT, shipping_weight_grams INTEGER, delivery_method TEXT, ship_address TEXT, reservation_id TEXT, status TEXT NOT NULL DEFAULT 'pending', expires_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  ]) {
    await db.exec(sql.replace(/\s+/g, ' ').trim());
  }

  console.log('tax calculation');
  await check('T01 included 10% on 1000 → tax 91, total unchanged', () => {
    const q = taxFor(
      { schema: 1, revision: 1, enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] },
      { subtotalCents: 1000, shippingCents: 0, country: 'JP' },
    );
    assert.equal(q.taxCents, 91);
    assert.equal(q.totalCents, 1000);
    assert.equal(q.inclusive, true);
  });
  await check('T02 exclusive 8.25% on 1000 → tax 83, total 1083', () => {
    const q = taxFor(
      { schema: 1, revision: 1, enabled: true, countries: [{ country: 'US', rateBps: 825, inclusive: false }] },
      { subtotalCents: 1000, shippingCents: 0, country: 'US' },
    );
    assert.equal(q.taxCents, 83);
    assert.equal(q.totalCents, 1083);
  });
  await check('T03/T04 unknown and 0% are distinct', () => {
    const config = {
      schema: 1, revision: 1, enabled: true,
      countries: [{ country: 'US', rateBps: 0, inclusive: false }],
    };
    assert.equal(taxFor(config, { subtotalCents: 1000, shippingCents: 0, country: 'JP' }).configured, false);
    assert.equal(taxFor(config, { subtotalCents: 1000, shippingCents: 0, country: 'US' }).configured, true);
    assert.equal(taxFor(config, { subtotalCents: 1000, shippingCents: 0, country: 'US' }).taxCents, 0);
  });

  console.log('tax document');
  await check('first save writes revision 1; stale revision is a no-op', async () => {
    const first = await saveTaxConfig(db, 0, { enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] });
    assert.equal(first.ok, true);
    assert.equal(first.ok && first.config.revision, 1);
    const stale = await saveTaxConfig(db, 0, { enabled: true, countries: [{ country: 'US', rateBps: 825, inclusive: false }] });
    assert.deepEqual(stale, { ok: false, reason: 'conflict' });
    const next = await saveTaxConfig(db, 1, { enabled: true, countries: [{ country: 'US', rateBps: 825, inclusive: false }] });
    assert.equal(next.ok && next.config.revision, 2);
  });
  await check('invalid document parses as invalid and is replaced with a fingerprint guard', async () => {
    await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('tax_config', ?)").bind('{bad json').run();
    const parsed = parseTaxConfig('{bad json');
    assert.equal(parsed.status, 'invalid');
    const fingerprint = parsed.status === 'invalid' ? await fingerprintTaxConfig(parsed.raw) : '';
    const wrong = await replaceInvalidTaxConfig(db, 'deadbeef', { enabled: false, countries: [] });
    assert.deepEqual(wrong, { ok: false, reason: 'conflict' });
    const replaced = await replaceInvalidTaxConfig(db, fingerprint, { enabled: false, countries: [] });
    assert.equal(replaced.ok, true);
    assert.equal(parseTaxConfig(
      (await db.prepare("SELECT value FROM settings WHERE key = 'tax_config'").first()).value,
    ).status, 'valid');
  });

  console.log('review regressions (§10)');
  await check('enabled with zero countries is rejected, not saved as site-wide 0%', async () => {
    const result = await saveTaxConfig(db, 2, { enabled: true, countries: [] });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid');
  });
  await check('switched-off document falls back to legacy Stripe Tax (suggestion 2)', () => {
    const off = effectiveTax(
      { status: 'valid', config: { schema: 1, revision: 1, enabled: false, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] } },
      { subtotalCents: 1000, shippingCents: 0, country: 'JP' },
    );
    assert.equal(off.fixedTaxMode, false);
    assert.equal(off.useFixedTax, false);
  });
  await check('digital-only cart never takes fixed tax; real destination carries metadata (suggestions 1+3)', () => {
    const parsed = { status: 'valid', config: { schema: 1, revision: 1, enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] } };
    const base = { parsed, subtotalCents: 1000, shippingCents: 500, legacyAutomaticTax: true, merchantPromotionCodes: true };
    const digital = checkoutTaxIntent({ ...base, hasDestination: false, country: 'JP' });
    assert.equal(digital.fixedTax, undefined);
    assert.equal(digital.stripeTaxMetadata, undefined);
    assert.equal(digital.automaticTax, true);
    const shipped = checkoutTaxIntent({ ...base, hasDestination: true, country: 'JP' });
    assert.deepEqual(shipped.stripeTaxMetadata, { tax_inclusive: '1', tax_rate_bps: '1000' });
    assert.deepEqual(shipped.fixedTax, { rateBps: 1000, inclusive: true });
  });

  console.log('order snapshot');
  await check('tax mode travels through pending → order unchanged', async () => {
    await createPendingPayment(db, {
      publicId: 'ord_tax000001',
      paymentHash: 'demo_ord_tax000001',
      backend: 'demo',
      bolt11: null,
      amountSat: null,
      amountTotalCents: 1083,
      currency: 'usd',
      email: null,
      itemsJson: JSON.stringify([{ id: 1, q: 1, n: 'Guide', p: 1000 }]),
      shippingCents: 0,
      taxCents: 83,
      taxRateBps: 825,
      taxInclusive: false,
      expiresAt: null,
    });
    const pending = await db.prepare('SELECT * FROM pending_payments WHERE payment_hash = ?').bind('demo_ord_tax000001').first();
    const paid = pendingToPaidOrder(pending);
    assert.deepEqual(
      { tax: paid.taxCents, bps: paid.taxRateBps, inclusive: paid.taxInclusive },
      { tax: 83, bps: 825, inclusive: false },
    );
    const id = await recordPaidOrder(db, paid);
    assert(id);
    const row = await db.prepare('SELECT tax_cents, tax_rate_bps, tax_inclusive FROM orders WHERE id = ?').bind(id).first();
    assert.deepEqual(row, { tax_cents: 83, tax_rate_bps: 825, tax_inclusive: 0 });
  });

  if (failures === 0) console.log('\ntax integration: all checks passed');
  else process.exitCode = 1;
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await mf.dispose();
}
