/**
 * One total formula for every in-app rail. Duplicating "subtotal + shipping +
 * (inclusive ? 0 : tax)" in three adapters is exactly how rails drift apart.
 */

export interface TaxSnapshot {
  taxCents: number;
  taxRateBps: number | null;
  taxInclusive: boolean;
}

export function taxSnapshot(selected?: {
  taxCents?: number;
  taxRateBps?: number | null;
  taxInclusive?: boolean;
}): TaxSnapshot {
  return {
    taxCents: selected?.taxCents ?? 0,
    taxRateBps: selected?.taxRateBps ?? null,
    taxInclusive: selected?.taxInclusive === true,
  };
}

/** Inclusive tax is already part of the line totals; never add it twice. */
export function totalWithTax(subtotalCents: number, shippingCents: number, tax: TaxSnapshot): number {
  return subtotalCents + shippingCents + (tax.taxInclusive ? 0 : tax.taxCents);
}
