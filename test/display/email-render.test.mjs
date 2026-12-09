// Display-gate D3/D5 email evidence: render every customer/owner template to
// artifacts/display/runs/email/<name>.{html,txt} (not committed) and assert the
// markers the §7.5 checklist cares about. Templates render in the DEFAULT
// language (English) — email does not follow the storefront locale.
// Run: npx vitest run test/display/email-render.test.mjs
// Plain .mjs on purpose: the repo has no @types/node for astro check.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  orderConfirmationEmail,
  orderNotificationEmail,
  orderRefundedEmail,
  orderShippedEmail,
} from '../../src/features/email/orderConfirmation.ts';
import { digitalDeliveryEmail } from '../../src/features/email/digitalDelivery.ts';
import { guestLinkReissueEmail } from '../../src/features/email/guestLinkReissue.ts';
import { loginLinkEmail } from '../../src/features/email/loginLink.ts';

const outDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../artifacts/display/runs/email');

const order = (overrides = {}) => ({
  id: 42,
  public_id: 'ord_display0001',
  provider_session_id: 'demo_session',
  email: 'buyer@example.com',
  amount_total_cents: 1700,
  shipping_cents: 500,
  shipping_label: 'Standard',
  shipping_weight_grams: 800,
  delivery_method: 'shipping',
  discount_cents: 0,
  tax_cents: 109,
  tax_rate_bps: 1000,
  tax_inclusive: 0,
  currency: 'usd',
  status: 'paid',
  payment_method: 'demo',
  provider_payment_id: null,
  provider_refunded_cents: 0,
  external_refunded_cents: 0,
  refund_review_reason: null,
  refund_reviewed_at: null,
  refund_reviewed_by: null,
  refunded_cents: 0,
  fulfillment_status: 'unfulfilled',
  tracking_carrier: 'DHL',
  tracking_number: 'DHL123',
  fulfilled_at: null,
  label_url: null,
  ship_address: JSON.stringify({ name: 'Display Fixture', line1: '1 Test St', city: 'Testville', postal: '12345', country: 'JP' }),
  created_at: '2026-12-09 00:00:00',
  ...overrides,
});

const items = [
  { product_id: 1, variant_id: null, name: 'Variant Tee', price_cents: 1200, quantity: 1, public_id: 'itm_display001', file_key: null, image_key: null, product_public_id: 'prod_00000000d4' },
];

function save(name, message) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, `${name}.html`), `<!-- subject: ${message.subject} -->\n${message.html}`);
  writeFileSync(resolve(outDir, `${name}.txt`), `subject: ${message.subject}\n\n${message.text}`);
  expect(message.subject.length).toBeGreaterThan(0);
  expect(message.text.length).toBeGreaterThan(0);
  expect(message.html).toMatch(/<(table|div)[ >]/);
}

describe('display-gate email renders', () => {
  it('order confirmation (receipt, exclusive tax)', () => {
    const msg = orderConfirmationEmail(order(), items, 'http://127.0.0.1:8792', 'Kovio', 'original', 'http://127.0.0.1:8792/ja/order/displaytoken');
    save('order-confirmation', msg);
    for (const body of [msg.text, msg.html]) {
      expect(body).toContain('Tax');
      expect(body).toContain('Order #');
    }
  });

  it('order confirmation (inclusive tax)', () => {
    const msg = orderConfirmationEmail(order({ tax_inclusive: 1, tax_cents: 91, amount_total_cents: 1500 }), items, 'http://127.0.0.1:8792', 'Kovio');
    save('order-confirmation-inclusive', msg);
    expect(msg.text.toLowerCase()).toContain('included');
  });

  it('owner notification + shipped + refunded', () => {
    save('order-notification', orderNotificationEmail(order(), items, 'owner@example.com', 'http://127.0.0.1:8792', 'Kovio'));
    save('order-shipped', orderShippedEmail(order({ fulfillment_status: 'fulfilled', fulfilled_at: '2026-12-09 00:00:00' }), 'Kovio', 'http://127.0.0.1:8792/ja/order/displaytoken'));
    save('order-refunded', orderRefundedEmail(order({ status: 'refunded', refunded_cents: 1700 }), 1700, 1700, 'Kovio'));
  });

  it('digital delivery + guest reissue + login link', () => {
    save('digital-delivery', digitalDeliveryEmail(order(), 'Kovio', [{ name: 'Digital Guide', url: 'http://127.0.0.1:8792/ja/order/displaytoken/download/itm_display001' }]));
    save('guest-link-reissue', guestLinkReissueEmail(order(), 'Kovio', 'http://127.0.0.1:8792/ja/order/displaytoken'));
    save('login-link', loginLinkEmail('buyer@example.com', 'http://127.0.0.1:8792/ja/account/verify?token=fixture', 'Kovio'));
  });
});
