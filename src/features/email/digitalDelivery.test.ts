import { describe, expect, it } from 'vitest';
import { digitalDeliveryEmail } from './digitalDelivery';
import type { Order } from '../orders/db';

const order = {
  id: 42,
  public_id: 'ord_05ar8k3m2q',
  email: 'buyer@example.com',
  amount_total_cents: 2500,
  currency: 'usd',
  status: 'paid',
  payment_method: 'stripe',
  refunded_cents: 0,
} as Order;

const links = [
  { name: 'Guide (PDF)', url: 'https://shop.test/order/otk_abc/download/itm_0123456789' },
];

describe('digitalDeliveryEmail', () => {
  it('carries tokenized download links in both text and html', () => {
    const msg = digitalDeliveryEmail(order, 'Shop', links);
    expect(msg.to).toBe('buyer@example.com');
    expect(msg.text).toContain(links[0].url);
    expect(msg.html).toContain(links[0].url);
    expect(msg.text).toContain('Guide (PDF)');
    expect(msg.html).toContain('Guide (PDF)');
  });

  it('does not expose the storage key or attach the file', () => {
    const msg = digitalDeliveryEmail(order, 'Shop', links);
    expect(msg.text).not.toContain('dl/');
    expect(JSON.stringify(msg)).not.toContain('attachments');
  });

  it('escapes item names so a crafted product name cannot inject markup', () => {
    const msg = digitalDeliveryEmail(order, 'Shop', [
      { name: '<script>alert(1)</script>', url: links[0].url },
    ]);
    expect(msg.html).not.toContain('<script>');
    expect(msg.html).toContain('&lt;script&gt;');
  });
});
