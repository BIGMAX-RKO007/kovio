/**
 * Fixed-rate tax policy — pure, no D1/Workers bindings. All rails read the same
 * document and the same rounding rule so a Lightning invoice and a Stripe session
 * describing the same cart cannot disagree about the tax line.
 *
 * v1 deliberately taxes goods only (`subtotalCents`); shipping and import duties
 * are outside its scope (see P7plan D5 and §2.2).
 */

import { isCountryCode } from '../shipping/countries.ts';

/** ISO alpha-2 + one integer basis-point rate + whether the list price includes it. */
export interface TaxCountryRule {
  country: string;
  /** 0–9999 (0%–99.99%). Integer only — no floating-point rates. */
  rateBps: number;
  /** true = the listed price already contains the tax; false = tax is added. */
  inclusive: boolean;
}

export interface TaxConfigDocument {
  schema: number;
  revision: number;
  enabled: boolean;
  countries: TaxCountryRule[];
}

export interface TaxInput {
  /** Goods subtotal in minor units, as the checkout computes it (before tax). */
  subtotalCents: number;
  shippingCents: number;
  /** Destination country, or null for a session with no destination (digital-only). */
  country: string | null;
}

export interface TaxQuote {
  /** The stored on/off switch of the tax document. */
  documentEnabled: boolean;
  /** A rule exists for this country — including an explicit 0% rule. */
  configured: boolean;
  rateBps: number;
  inclusive: boolean;
  taxCents: number;
  /** Goods + shipping, plus tax when the tax is added on top. */
  totalCents: number;
  /** Non-zero fixed tax: the only case that bridges to a Stripe TaxRate (D2/D9). */
  fixedTaxApplies: boolean;
}

export const TAX_MAX_COUNTRIES = 250;
export const TAX_MAX_RATE_BPS = 9999;
export const TAX_SCHEMA_VERSION = 1;

const isCountryRule = (value: unknown): value is TaxCountryRule => {
  if (typeof value !== 'object' || value === null) return false;
  const rule = value as Record<string, unknown>;
  return (
    typeof rule.country === 'string' &&
    isCountryCode(rule.country) &&
    Number.isInteger(rule.rateBps) &&
    (rule.rateBps as number) >= 0 &&
    (rule.rateBps as number) <= TAX_MAX_RATE_BPS &&
    typeof rule.inclusive === 'boolean'
  );
};

/**
 * Strict structural validation of a parsed document. Returns null rather than
 * guessing: `settings.ts` uses this as the last gate before a document is trusted,
 * and a document we cannot fully understand must fail closed.
 */
export function normalizeTaxConfig(value: unknown): TaxConfigDocument | null {
  if (typeof value !== 'object' || value === null) return null;
  const doc = value as Record<string, unknown>;
  if (doc.schema !== TAX_SCHEMA_VERSION) return null;
  if (!Number.isSafeInteger(doc.revision) || (doc.revision as number) < 0) return null;
  if (typeof doc.enabled !== 'boolean') return null;
  if (!Array.isArray(doc.countries) || doc.countries.length > TAX_MAX_COUNTRIES) return null;
  if (doc.enabled === true && doc.countries.length === 0) return null;

  const seen = new Set<string>();
  const countries: TaxCountryRule[] = [];
  for (const entry of doc.countries) {
    if (!isCountryRule(entry)) return null;
    const country = entry.country.toUpperCase();
    if (seen.has(country)) return null;
    seen.add(country);
    countries.push({ country, rateBps: entry.rateBps, inclusive: entry.inclusive });
  }
  return { schema: TAX_SCHEMA_VERSION, revision: doc.revision as number, enabled: doc.enabled, countries };
}

/** One rounding, on the total tax: half-up for the non-negative amounts we handle. */
const round = (cents: number): number => Math.round(cents);

/**
 * Quote the tax for one cart. Unknown countries and a disabled document return
 * `taxCents = 0`; an explicit 0% rule still reports `configured: true` so the
 * Stripe bridge can distinguish "0%" from "no destination" (D10).
 */
export function taxFor(config: TaxConfigDocument, input: TaxInput): TaxQuote {
  const base = Math.max(0, input.subtotalCents);
  const shipping = Math.max(0, input.shippingCents);
  const country = input.country?.toUpperCase() ?? null;
  const rule = config.enabled && country
    ? config.countries.find((c) => c.country === country)
    : undefined;
  const rateBps = rule?.rateBps ?? 0;
  const inclusive = rule?.inclusive ?? false;
  const taxCents = !rule
    ? 0
    : inclusive
      ? round((base * rateBps) / (10_000 + rateBps))
      : round((base * rateBps) / 10_000);
  const totalCents = base + shipping + (inclusive ? 0 : taxCents);

  return {
    documentEnabled: config.enabled,
    configured: Boolean(rule),
    rateBps,
    inclusive,
    taxCents,
    totalCents,
    fixedTaxApplies: Boolean(rule) && rateBps > 0,
  };
}
