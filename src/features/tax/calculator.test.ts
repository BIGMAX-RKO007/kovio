import { describe, expect, it } from 'vitest';
import {
  normalizeTaxConfig,
  taxFor,
  type TaxConfigDocument,
} from './calculator';

const config = (countries: TaxConfigDocument['countries'], enabled = true): TaxConfigDocument => ({
  schema: 1,
  revision: 1,
  enabled,
  countries,
});

describe('taxFor', () => {
  it('computes an included tax out of the gross subtotal without changing the total', () => {
    const q = taxFor(config([{ country: 'JP', rateBps: 1000, inclusive: true }]), {
      subtotalCents: 1000,
      shippingCents: 500,
      country: 'jp',
    });
    expect(q.taxCents).toBe(91);
    expect(q.totalCents).toBe(1500); // goods + shipping; tax is a part of it
    expect(q.inclusive).toBe(true);
    expect(q.fixedTaxApplies).toBe(true);
  });

  it('adds an exclusive tax on top of goods and shipping', () => {
    const q = taxFor(config([{ country: 'US', rateBps: 825, inclusive: false }]), {
      subtotalCents: 1000,
      shippingCents: 500,
      country: 'US',
    });
    expect(q.taxCents).toBe(83); // 82.5 rounds half-up
    expect(q.totalCents).toBe(1583); // shipping is not taxed
  });

  it('reports explicit 0% as configured but not applicable', () => {
    const q = taxFor(config([{ country: 'JP', rateBps: 0, inclusive: true }]), {
      subtotalCents: 1000,
      shippingCents: 0,
      country: 'JP',
    });
    expect(q.configured).toBe(true);
    expect(q.rateBps).toBe(0);
    expect(q.taxCents).toBe(0);
    expect(q.fixedTaxApplies).toBe(false);
  });

  it('is zero for unknown countries, a disabled document and a missing destination', () => {
    const c = config([{ country: 'JP', rateBps: 1000, inclusive: true }]);
    for (const input of [
      { subtotalCents: 1000, shippingCents: 0, country: 'XX' },
      { subtotalCents: 1000, shippingCents: 0, country: null },
    ]) {
      expect(taxFor(c, input)).toMatchObject({ taxCents: 0, configured: false, fixedTaxApplies: false });
    }
    expect(
      taxFor(config(c.countries, false), { subtotalCents: 1000, shippingCents: 0, country: 'JP' }),
    ).toMatchObject({ taxCents: 0, documentEnabled: false, fixedTaxApplies: false });
  });

  it('handles the 0 / 9999 bps boundaries and clamps negative bases', () => {
    const max = taxFor(config([{ country: 'JP', rateBps: 9999, inclusive: false }]), {
      subtotalCents: 1,
      shippingCents: 0,
      country: 'JP',
    });
    expect(max.taxCents).toBe(1); // 0.9999 rounds up
    const negative = taxFor(config([{ country: 'JP', rateBps: 1000, inclusive: false }]), {
      subtotalCents: -500,
      shippingCents: -100,
      country: 'JP',
    });
    expect(negative).toMatchObject({ taxCents: 0, totalCents: 0 });
  });
});

describe('normalizeTaxConfig', () => {
  it('normalizes country codes and rejects duplicate countries', () => {
    expect(
      normalizeTaxConfig({
        schema: 1,
        revision: 3,
        enabled: true,
        countries: [{ country: 'jp', rateBps: 1000, inclusive: true }],
      }),
    ).toEqual({ schema: 1, revision: 3, enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: true }] });
    expect(
      normalizeTaxConfig({
        schema: 1,
        revision: 1,
        enabled: true,
        countries: [
          { country: 'JP', rateBps: 1000, inclusive: true },
          { country: 'jp', rateBps: 500, inclusive: false },
        ],
      }),
    ).toBeNull();
  });

  it('rejects malformed codes, rates, schemas and revisions', () => {
    const base = { schema: 1, revision: 1, enabled: true, countries: [{ country: 'JP', rateBps: 10, inclusive: true }] };
    expect(normalizeTaxConfig({ ...base, schema: 2 })).toBeNull();
    expect(normalizeTaxConfig({ ...base, revision: -1 })).toBeNull();
    expect(normalizeTaxConfig({ ...base, countries: [{ country: 'ZZ', rateBps: 10, inclusive: true }] })).toBeNull();
    expect(normalizeTaxConfig({ ...base, countries: [{ country: 'JP', rateBps: 10000, inclusive: true }] })).toBeNull();
    expect(normalizeTaxConfig({ ...base, countries: [{ country: 'JP', rateBps: 1.5, inclusive: true }] })).toBeNull();
    expect(normalizeTaxConfig({ ...base, countries: [{ country: 'JP', rateBps: 10, inclusive: 'yes' }] })).toBeNull();
  });
});
