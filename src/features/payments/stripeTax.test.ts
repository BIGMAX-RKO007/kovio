import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import type Stripe from 'stripe';

const { create, webhookEvent } = vi.hoisted(() => ({
  create: vi.fn(async (_params: unknown) => ({ url: 'https://checkout.stripe.test/session' })),
  webhookEvent: { current: null as unknown },
}));
vi.mock('stripe', () => ({
  default: class {
    static createFetchHttpClient() { return {}; }
    checkout = { sessions: { create } };
    taxRates = { create: vi.fn(async () => ({ id: 'tr_test' })) };
    webhooks = { constructEventAsync: vi.fn(async () => webhookEvent.current) };
  },
}));
vi.mock('./stripeTaxRates.ts', () => ({
  getOrCreateTaxRate: vi.fn(async () => 'tr_fixed'),
}));

import { getOrCreateTaxRate } from './stripeTaxRates.ts';
import { createStripeProvider } from './stripe';

const db = {} as D1Database;
const params = {
  lineItems: [{ name: 'Guide', amountCents: 1000, currency: 'usd', quantity: 1 }],
  successUrl: 'https://shop.test/order/ord_1',
  cancelUrl: 'https://shop.test/cart',
};

describe('Stripe fixed-tax bridge', () => {
  beforeEach(() => vi.clearAllMocks());

  it('attaches a TaxRate and never enables Stripe Tax on the same lines', async () => {
    const provider = createStripeProvider('sk_test_x', 'whsec_x', db);
    await provider.createCheckout({
      ...params,
      fixedTax: { rateBps: 1000, inclusive: true },
      automaticTax: false,
      allowPromotionCodes: false,
    });
    const sent = create.mock.calls[0]![0] as Stripe.Checkout.SessionCreateParams;
    expect(sent.line_items?.[0]).toMatchObject({ tax_rates: ['tr_fixed'] });
    expect(sent.line_items?.[0]?.price_data).toMatchObject({ tax_behavior: 'inclusive' });
    expect(sent.automatic_tax).toBeUndefined();
    expect(getOrCreateTaxRate).toHaveBeenCalledTimes(1);
  });

  it('keeps the legacy Stripe Tax path when no fixed rate applies', async () => {
    const provider = createStripeProvider('sk_test_x', 'whsec_x', db);
    await provider.createCheckout({ ...params, automaticTax: true, allowPromotionCodes: true });
    const sent = create.mock.calls[0]![0] as Stripe.Checkout.SessionCreateParams;
    expect(sent.line_items?.[0]?.price_data).toMatchObject({ tax_behavior: 'exclusive' });
    expect(sent.line_items?.[0]).not.toHaveProperty('tax_rates');
    expect(sent.automatic_tax).toEqual({ enabled: true });
    expect(sent.allow_promotion_codes).toBe(true);
  });

  it('rebuilds a stale TaxRate once and fails closed after a second failure', async () => {
    create.mockRejectedValueOnce({ code: 'resource_missing', message: 'No such tax rate: tr_fixed' });
    const provider = createStripeProvider('sk_test_x', 'whsec_x', db);
    await expect(
      provider.createCheckout({ ...params, fixedTax: { rateBps: 1000, inclusive: false } }),
    ).resolves.toEqual({ url: 'https://checkout.stripe.test/session' });
    expect(getOrCreateTaxRate).toHaveBeenCalledTimes(2); // initial + forced rebuild
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('restores the tax mode from session metadata at settlement', async () => {
    webhookEvent.current = {
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_tax1',
          payment_status: 'paid',
          amount_total: 1000,
          currency: 'usd',
          customer_details: { email: 'buyer@example.com' },
          payment_intent: 'pi_tax1',
          metadata: { public_id: 'ord_tax1', tax_inclusive: '1', tax_rate_bps: '1000' },
          total_details: { amount_tax: 91, amount_shipping: 0, amount_discount: 0 },
        },
      },
    };
    const provider = createStripeProvider('sk_test_x', 'whsec_x', db);
    const result = await provider.verifyWebhook('payload', new Headers({ 'stripe-signature': 't=1,v1=test' }));
    expect(result.order).toMatchObject({
      taxCents: 91,
      taxRateBps: 1000,
      taxInclusive: true,
      amountTotalCents: 1000,
    });
  });
});
