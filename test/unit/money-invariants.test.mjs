// Money invariants — S3 of docs/test-plan.md.
//
// The existing module tests (tax/calculator.test.ts, tax/settings.test.ts) pin
// individual examples. This file pins the *relationships* that must hold for
// every input, so a future change to rounding, clamping or the refund balance
// cannot quietly break an identity that invoices, receipts and the refund
// ledger all depend on.
//
// Pure only: no D1, no Workers bindings, runs with `npm test`.
import { describe, expect, it } from 'vitest';
import {
  TAX_MAX_COUNTRIES,
  TAX_MAX_RATE_BPS,
  normalizeTaxConfig,
  taxFor,
} from '../../src/features/tax/calculator.ts';
import { refundableCents } from '../../src/features/refunds/db.ts';

const SESSION_CURRENCY = 'usd';

const doc = (countries, enabled = true) => ({
  schema: 1,
  revision: 1,
  enabled,
  countries,
});

const RATES = [0, 1, 250, 825, 1000, 2000, 9999];
const SUBTOTALS = [0, 1, 99, 1000, 3200, 55_555, 999_999];
const SHIPPINGS = [0, 700];

describe('taxFor — identities that must hold for every rate and subtotal', () => {
  for (const inclusive of [true, false]) {
    for (const rateBps of RATES) {
      for (const subtotalCents of SUBTOTALS) {
        for (const shippingCents of SHIPPINGS) {
          const label = `${inclusive ? 'inclusive' : 'exclusive'} ${rateBps}bps on ${subtotalCents}+${shippingCents}`;

          it(label, () => {
            const quote = taxFor(doc([{ country: 'JP', rateBps, inclusive }]), {
              subtotalCents,
              shippingCents,
              country: 'JP',
            });

            // The tax is never negative and never exceeds the goods it is quoted on.
            expect(quote.taxCents).toBeGreaterThanOrEqual(0);
            expect(quote.taxCents).toBeLessThanOrEqual(Math.max(0, subtotalCents));
            expect(Number.isInteger(quote.taxCents)).toBe(true);

            if (inclusive) {
              // Included tax is a part of the price: it never changes the total.
              expect(quote.totalCents).toBe(subtotalCents + shippingCents);
              expect(quote.taxCents).toBe(Math.round((subtotalCents * rateBps) / (10_000 + rateBps)));
            } else {
              // Added tax sits on top of goods + shipping, and goods are the base.
              expect(quote.totalCents).toBe(subtotalCents + shippingCents + quote.taxCents);
              expect(quote.taxCents).toBe(Math.round((subtotalCents * rateBps) / 10_000));
            }

            // Shipping is never taxed in v1 — the tax depends on goods only.
            const sameGoodsNoShipping = taxFor(doc([{ country: 'JP', rateBps, inclusive }]), {
              subtotalCents,
              shippingCents: 0,
              country: 'JP',
            });
            expect(quote.taxCents).toBe(sameGoodsNoShipping.taxCents);

            // An explicit 0% rule is "configured", but bridges to no Stripe TaxRate.
            expect(quote.configured).toBe(true);
            expect(quote.fixedTaxApplies).toBe(rateBps > 0);
          });
        }
      }
    }
  }

  it('reverses an included tax without inflating the total (3200 @ 1000bps → 291)', () => {
    const quote = taxFor(doc([{ country: 'JP', rateBps: 1000, inclusive: true }]), {
      subtotalCents: 3200,
      shippingCents: 0,
      country: 'jp',
    });
    expect(quote.taxCents).toBe(291);
    expect(quote.totalCents).toBe(3200);
    // The net (gross − tax) plus the tax is exactly the gross again.
    expect(3200 - quote.taxCents + quote.taxCents).toBe(3200);
  });

  it('tax grows monotonically with the rate', () => {
    let previous = -1;
    for (const rateBps of RATES) {
      const quote = taxFor(doc([{ country: 'JP', rateBps, inclusive: false }]), {
        subtotalCents: 1000,
        shippingCents: 0,
        country: 'JP',
      });
      expect(quote.taxCents).toBeGreaterThanOrEqual(previous);
      previous = quote.taxCents;
    }
  });

  it('is zero for an unknown country, a missing destination and a disabled document', () => {
    const countries = [{ country: 'JP', rateBps: 1000, inclusive: false }];
    for (const input of [
      { subtotalCents: 1000, shippingCents: 0, country: 'XX' },
      { subtotalCents: 1000, shippingCents: 0, country: null },
      { subtotalCents: 1000, shippingCents: 0, country: undefined },
    ]) {
      const quote = taxFor(doc(countries), input);
      expect(quote.taxCents).toBe(0);
      expect(quote.configured).toBe(false);
      expect(quote.fixedTaxApplies).toBe(false);
      expect(quote.totalCents).toBe(1000);
    }
    const disabled = taxFor(doc(countries, false), { subtotalCents: 1000, shippingCents: 0, country: 'JP' });
    expect(disabled).toMatchObject({ taxCents: 0, documentEnabled: false, configured: false });
  });

  it('clamps a negative subtotal to zero instead of quoting negative tax', () => {
    const quote = taxFor(doc([{ country: 'JP', rateBps: 1000, inclusive: false }]), {
      subtotalCents: -500,
      shippingCents: -100,
      country: 'JP',
    });
    expect(quote.taxCents).toBe(0);
    expect(quote.totalCents).toBe(0);
  });

  it('accepts the document in any case and normalises the country', () => {
    const quote = taxFor(doc([{ country: 'JP', rateBps: 1000, inclusive: false }]), {
      subtotalCents: 1000,
      shippingCents: 0,
      country: 'jP',
    });
    expect(quote.taxCents).toBe(100);
  });
});

describe('normalizeTaxConfig — fails closed on anything it cannot fully understand', () => {
  const valid = { schema: 1, revision: 0, enabled: true, countries: [{ country: 'JP', rateBps: 1000, inclusive: false }] };

  it('accepts a well-formed document', () => {
    expect(normalizeTaxConfig(valid)).toEqual(valid);
  });

  it('rejects malformed documents instead of guessing', () => {
    const rejected = [
      null,
      undefined,
      'string',
      [],
      { ...valid, schema: 2 },
      { ...valid, revision: -1 },
      { ...valid, revision: 1.5 },
      { ...valid, enabled: 'yes' },
      { ...valid, enabled: true, countries: [] }, // enabled with no rules
      { ...valid, countries: [{ country: 'JP', rateBps: TAX_MAX_RATE_BPS + 1, inclusive: false }] },
      { ...valid, countries: [{ country: 'JP', rateBps: -1, inclusive: false }] },
      { ...valid, countries: [{ country: 'JP', rateBps: 1000.5, inclusive: false }] },
      { ...valid, countries: [{ country: 'JP', rateBps: 1000, inclusive: 'true' }] },
      { ...valid, countries: [{ country: 'JPN', rateBps: 1000, inclusive: false }] },
      { ...valid, countries: [
        { country: 'JP', rateBps: 1000, inclusive: false },
        { country: 'jp', rateBps: 800, inclusive: false }, // duplicate after upper-casing
      ] },
      { ...valid, countries: Array.from({ length: TAX_MAX_COUNTRIES + 1 }, () => ({ country: 'JP', rateBps: 1, inclusive: false })) },
    ];
    for (const candidate of rejected) expect(normalizeTaxConfig(candidate)).toBeNull();
  });

  it('keeps an explicit 0% rule (that is a rule, not an empty document)', () => {
    const zero = normalizeTaxConfig({ ...valid, countries: [{ country: 'JP', rateBps: 0, inclusive: false }] });
    expect(zero).not.toBeNull();
    expect(zero.countries).toHaveLength(1);
  });
});

describe('refundableCents — the balance the refund ledger is allowed to spend', () => {
  const order = (amount_total_cents, refunded_cents) => ({
    id: 1,
    public_id: 'ord_0123456789',
    email: null,
    amount_total_cents,
    refunded_cents,
    currency: SESSION_CURRENCY,
    status: 'paid',
    created_at: '',
  });

  it('is the unrefunded remainder', () => {
    expect(refundableCents(order(5000, 0))).toBe(5000);
    expect(refundableCents(order(5000, 1234))).toBe(3766);
    expect(refundableCents(order(5000, 5000))).toBe(0);
  });

  it('never goes negative, even when the ledger over-refunds', () => {
    expect(refundableCents(order(5000, 6000))).toBe(0);
    expect(refundableCents(order(0, 0))).toBe(0);
  });

  it('refunded + refundable is exactly the order total for any legal history', () => {
    for (const total of [0, 1, 99, 5000, 999_999]) {
      // A legal history never refunds more than was charged.
      for (const refunded of [0, 1, Math.floor(total / 2), total].filter((r) => r <= total)) {
        const o = order(total, refunded);
        expect((o.refunded_cents ?? 0) + refundableCents(o)).toBe(total);
      }
    }
  });

  it('repeated partial refunds always land exactly on zero', () => {
    const total = 3700;
    const parts = [1000, 1200, 1500]; // 3700 total
    let refunded = 0;
    for (const part of parts) {
      const o = order(total, refunded);
      expect(refundableCents(o)).toBeGreaterThanOrEqual(part);
      refunded += part;
    }
    expect(refunded).toBe(total);
    expect(refundableCents(order(total, refunded))).toBe(0);
  });
});
