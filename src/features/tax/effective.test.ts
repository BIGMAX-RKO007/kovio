import { describe, expect, it } from 'vitest';
import { effectiveTax } from './effective';
import type { ParsedTaxConfig } from './settings';

const input = { subtotalCents: 1000, shippingCents: 500, country: 'JP' };
const valid = (rateBps: number): ParsedTaxConfig => ({
  status: 'valid',
  config: {
    schema: 1,
    revision: 1,
    enabled: true,
    countries: [{ country: 'JP', rateBps, inclusive: true }],
  },
});

describe('effectiveTax', () => {
  it('leaves the legacy Stripe Tax switch alone when no document exists', () => {
    expect(effectiveTax({ status: 'absent' }, input)).toMatchObject({
      fixedTaxMode: false,
      useFixedTax: false,
      quote: { taxCents: 0, totalCents: 1500 },
    });
  });

  it('fails closed on an unreadable document without re-enabling Stripe Tax', () => {
    expect(effectiveTax({ status: 'invalid', raw: 'x', error: 'bad' }, input)).toMatchObject({
      fixedTaxMode: true,
      useFixedTax: false,
      quote: { taxCents: 0, totalCents: 1500 },
    });
  });

  it('treats a switched-off document like no fixed-tax mode', () => {
    const off = effectiveTax(
      { status: 'valid', config: { schema: 1, revision: 1, enabled: false, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] } },
      input,
    );
    expect(off).toMatchObject({
      fixedTaxMode: false,
      useFixedTax: false,
      quote: { taxCents: 0, totalCents: 1500 },
    });
  });

  it('uses a non-zero rule and reports a zero-rate rule as configured', () => {
    expect(effectiveTax(valid(1000), input)).toMatchObject({
      fixedTaxMode: true,
      useFixedTax: true,
      quote: { taxCents: 91, totalCents: 1500 },
    });
    expect(effectiveTax(valid(0), input)).toMatchObject({
      fixedTaxMode: true,
      useFixedTax: false,
      quote: { taxCents: 0, configured: true },
    });
  });
});
