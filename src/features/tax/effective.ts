/**
 * Resolve the merchant's tax document into a quote every checkout path can use.
 * Absent = no fixed-tax mode (the legacy Stripe Tax switch still applies);
 * invalid = fail closed to zero tax while still owning known-country tax (no
 * silent fallback to Stripe Tax on a document we cannot read).
 */

import { taxFor, type TaxInput, type TaxQuote } from './calculator.ts';
import type { ParsedTaxConfig } from './settings.ts';

export interface EffectiveTax {
  quote: TaxQuote;
  /** A document exists (valid or invalid): fixed-tax mode decides known countries. */
  fixedTaxMode: boolean;
  /** A valid, non-zero rule for this destination: the TaxRate bridge case (D2/D9). */
  useFixedTax: boolean;
}

const zeroQuote: TaxQuote = {
  documentEnabled: false,
  configured: false,
  rateBps: 0,
  inclusive: false,
  taxCents: 0,
  totalCents: 0,
  fixedTaxApplies: false,
};

export function effectiveTax(
  parsed: ParsedTaxConfig | undefined,
  input: TaxInput,
): EffectiveTax {
  if (!parsed || parsed.status === 'absent') {
    return { quote: { ...zeroQuote, totalCents: Math.max(0, input.subtotalCents) + Math.max(0, input.shippingCents) }, fixedTaxMode: false, useFixedTax: false };
  }
  if (parsed.status === 'invalid') {
    return { quote: { ...zeroQuote, totalCents: Math.max(0, input.subtotalCents) + Math.max(0, input.shippingCents) }, fixedTaxMode: true, useFixedTax: false };
  }
  // A saved but switched-OFF document is equivalent to no fixed-tax mode: the
  // legacy Stripe Tax switch must come back, not a silent 0% tax.
  if (!parsed.config.enabled) {
    return { quote: { ...zeroQuote, totalCents: Math.max(0, input.subtotalCents) + Math.max(0, input.shippingCents) }, fixedTaxMode: false, useFixedTax: false };
  }
  const quote = taxFor(parsed.config, input);
  return { quote, fixedTaxMode: true, useFixedTax: quote.fixedTaxApplies };
}
