#!/usr/bin/env node
/**
 * PayPal B5 gray-launch preflight (docs/plans/paypal-migration-plan.md §9).
 *
 * Read-only check of the production D1 settings, run before each gate:
 *   node scripts/paypal-b5-preflight.mjs                 # sandbox gate
 *   node scripts/paypal-b5-preflight.mjs --phase live    # live-switch gate
 *   ... --allow-enabled                                  # controlled window (rail enabled on purpose)
 *
 * Encrypted vault values are never printed — only whether each key row exists.
 * Any failed gate exits 1; a pass means "safe to proceed to the next §9 step".
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const phase = argv.includes('--phase') ? argv[argv.indexOf('--phase') + 1] : 'sandbox';
const allowEnabled = argv.includes('--allow-enabled');
const local = argv.includes('--local');
if (phase !== 'sandbox' && phase !== 'live') {
  console.error(`Unknown --phase "${phase}" (expected sandbox | live).`);
  process.exit(2);
}
const WRANGLER = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
if (!existsSync(WRANGLER)) {
  console.error('wrangler not found — run `npm install` first.');
  process.exit(2);
}

function query(sql) {
  const r = spawnSync(
    process.execPath,
    [WRANGLER, 'd1', 'execute', 'DB', local ? '--local' : '--remote', '--json', '--command', sql],
    { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (r.status !== 0) {
    throw new Error(`wrangler d1 execute failed:\n${(r.stderr ?? '').slice(-800)}${(r.stdout ?? '').slice(-800)}`);
  }
  const out = r.stdout;
  const s = out.indexOf('[');
  const e = out.lastIndexOf(']');
  return JSON.parse(out.slice(s, e + 1)).at(-1)?.results ?? [];
}

const settingsRows = query(
  "SELECT key, CASE WHEN key LIKE 'enc:%' THEN '[present]' ELSE value END AS value FROM settings " +
    "WHERE key IN ('payment_provider','payment_methods_disabled','paypal_mode'," +
    "'enc:paypal_client_id','enc:paypal_client_secret','enc:paypal_webhook_id')",
);
const settings = Object.fromEntries(settingsRows.map((r) => [r.key, r.value]));
const disabled = (settings.payment_methods_disabled ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const paypalDisabled = disabled.includes('paypal');
const paypalMode = settings.paypal_mode ?? '(unset → sandbox)';
const keys = {
  clientId: settings['enc:paypal_client_id'] === '[present]',
  clientSecret: settings['enc:paypal_client_secret'] === '[present]',
  webhookId: settings['enc:paypal_webhook_id'] === '[present]',
};
const keysComplete = keys.clientId && keys.clientSecret && keys.webhookId;
const pendingRows = query(
  "SELECT status, COUNT(*) AS n FROM pending_payments WHERE backend = 'paypal' GROUP BY status",
);
const pendingByStatus = Object.fromEntries(pendingRows.map((r) => [r.status, Number(r.n)]));
const pendingCount = Object.values(pendingByStatus).reduce((a, b) => a + b, 0);
const paypalOrders = query(
  "SELECT COUNT(*) AS n FROM orders WHERE payment_method = 'paypal'",
)[0]?.n ?? 0;

let failures = 0;
const line = (ok, label, detail = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const warn = (label, detail = '') => console.log(`  ⚠ ${label}${detail ? ` — ${detail}` : ''}`);

console.log(`\nPayPal B5 preflight (phase=${phase}, target=${local ? 'local' : 'remote production'}, rail ${paypalDisabled ? 'DISABLED' : 'enabled'})\n`);
line(keysComplete, '3 PayPal vault keys present', keysComplete ? '' : `missing: ${[!keys.clientId && 'client_id', !keys.clientSecret && 'client_secret', !keys.webhookId && 'webhook_id'].filter(Boolean).join(', ')} (Admin → Settings → Payments → PayPal, save together so the OAuth probe runs)`);
line(paypalMode.replace('(unset → sandbox)', 'sandbox') === phase, `paypal_mode = ${phase}`, `current: ${paypalMode}`);
if (allowEnabled) {
  warn('controlled window: PayPal intentionally enabled', 'disable it again immediately after the test order/refund');
} else {
  line(paypalDisabled, 'PayPal rail disabled for buyers', paypalDisabled ? '' : 'remove "paypal" protection risk: Admin → Settings → Payments → toggle PayPal OFF before/with key save');
}
line((settings.payment_provider ?? 'stripe') === 'stripe' || allowEnabled, 'default rail still Stripe (rollback path)', `payment_provider=${settings.payment_provider ?? '(unset → stripe)'}`);
if (phase === 'live') {
  line(pendingCount === 0, 'no PayPal pending rows carried across the mode switch', `pending by status: ${JSON.stringify(pendingByStatus)}`);
} else {
  if (pendingCount > 0) warn('PayPal pending rows exist', JSON.stringify(pendingByStatus));
}
warn('PayPal orders recorded so far', String(paypalOrders));
console.log(
  failures === 0
    ? `\nB5 ${phase} gate: PASS — proceed with the next §9 step.\n`
    : `\nB5 ${phase} gate: ${failures} blocking item(s) — fix before proceeding.\n`,
);
process.exit(failures === 0 ? 0 : 1);
