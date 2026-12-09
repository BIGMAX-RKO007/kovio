/**
 * One decision point for every checkout path: whether a session uses a fixed
 * rate, keeps the legacy Stripe Tax switch, or closes tax with 0%.
 *
 * The key distinction is a REAL destination. A cart-selected/fallback country
 * is a quote hint, not a tax jurisdiction — digital-only orders have no
 * destination (P7 D4), so they must never silently take a fixed rate.
 */

import { effectiveTax } from './effective.ts';
import type { ParsedTaxConfig } from './settings.ts';

export interface CheckoutTaxIntent {
  /** Value for `automatic_tax.enabled` on a Stripe session. */
  automaticTax: boolean;
  /** Value for `allow_promotion_codes` (merchant setting unless a fixed rate applies). */
  allowPromotionCodes: boolean;
  /** Snapshot for in-app rails; carries tax mode to settlement. */
  selectedTax: { taxCents: number; taxRateBps: number; taxInclusive: boolean };
  /** Set only for a non-zero fixed rate with a real destination. */
  fixedTax?: { rateBps: number; inclusive: boolean };
  /** Non-null when a Stripe session must record the tax mode in metadata. */
  stripeTaxMetadata?: { tax_inclusive: string; tax_rate_bps: string };
}

export interface CheckoutTaxInput {
  parsed: ParsedTaxConfig | undefined;
  subtotalCents: number;
  shippingCents: number;
  /** True only when a shipping address was actually collected and rated. */
  hasDestination: boolean;
  /** The destination country — ignored unless `hasDestination` is true. */
  country: string | null;
  legacyAutomaticTax: boolean;
  merchantPromotionCodes: boolean;
}

export function checkoutTaxIntent(input: CheckoutTaxInput): CheckoutTaxIntent {
  const { quote, fixedTaxMode, useFixedTax } = effectiveTax(input.parsed, {
    subtotalCents: input.subtotalCents,
    shippingCents: input.shippingCents,
    country: input.hasDestination ? input.country : null,
  });
  const selectedTax = {
    taxCents: quote.taxCents,
    taxRateBps: quote.rateBps,
    taxInclusive: quote.inclusive,
  };

  // No destination (digital-only) or no fixed-tax document: keep the old
  // Stripe Tax switch and the merchant's promo setting untouched (D4).
  if (!input.hasDestination || !fixedTaxMode) {
    return {
      automaticTax: input.legacyAutomaticTax,
      allowPromotionCodes: input.merchantPromotionCodes,
      selectedTax,
    };
  }

  if (useFixedTax) {
    return {
      automaticTax: false,
      allowPromotionCodes: false,
      selectedTax,
      fixedTax: { rateBps: quote.rateBps, inclusive: quote.inclusive },
      stripeTaxMetadata: {
        tax_inclusive: quote.inclusive ? '1' : '0',
        tax_rate_bps: String(quote.rateBps),
      },
    };
  }

  // Known destination, fixed-tax document owns tax, but no rule / 0% (D10).
  return {
    automaticTax: false,
    allowPromotionCodes: input.merchantPromotionCodes,
    selectedTax,
  };
}
