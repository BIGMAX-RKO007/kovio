import { describe, expect, it } from 'vitest';
import { checkoutTaxIntent } from './checkoutIntent';
import type { ParsedTaxConfig } from './settings';

const withRate = (enabled: boolean): ParsedTaxConfig => ({
  status: 'valid',
  config: {
    schema: 1,
    revision: 1,
    enabled,
    countries: [{ country: 'JP', rateBps: 1000, inclusive: true }],
  },
});

const base = {
  subtotalCents: 1000,
  shippingCents: 500,
  legacyAutomaticTax: true,
  merchantPromotionCodes: true,
};

describe('checkoutTaxIntent', () => {
  it('uses a fixed rate only with a real destination', () => {
    const intent = checkoutTaxIntent({ ...base, parsed: withRate(true), hasDestination: true, country: 'JP' });
    expect(intent).toMatchObject({
      automaticTax: false,
      allowPromotionCodes: false,
      fixedTax: { rateBps: 1000, inclusive: true },
      stripeTaxMetadata: { tax_inclusive: '1', tax_rate_bps: '1000' },
      selectedTax: { taxCents: 91, taxRateBps: 1000, taxInclusive: true },
    });
  });

  it('never taxes a digital-only cart with a fallback country', () => {
    const intent = checkoutTaxIntent({ ...base, parsed: withRate(true), hasDestination: false, country: 'JP' });
    expect(intent).toMatchObject({
      automaticTax: true,
      allowPromotionCodes: true,
      selectedTax: { taxCents: 0, taxRateBps: 0, taxInclusive: false },
    });
    expect(intent.fixedTax).toBeUndefined();
    expect(intent.stripeTaxMetadata).toBeUndefined();
  });

  it('falls back to Stripe Tax and promo when the document is switched off', () => {
    const intent = checkoutTaxIntent({ ...base, parsed: withRate(false), hasDestination: true, country: 'JP' });
    expect(intent).toMatchObject({ automaticTax: true, allowPromotionCodes: true });
    expect(intent.fixedTax).toBeUndefined();
  });

  it('closes Stripe Tax for a known country with no rule, but keeps promo', () => {
    const parsed: ParsedTaxConfig = { status: 'valid', config: { schema: 1, revision: 1, enabled: true, countries: [] } };
    const intent = checkoutTaxIntent({ ...base, parsed, hasDestination: true, country: 'US' });
    expect(intent).toMatchObject({ automaticTax: false, allowPromotionCodes: true });
    expect(intent.fixedTax).toBeUndefined();
  });
});
