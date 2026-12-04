import { toMajorUnits, toMinorUnits } from '../../money';

/**
 * Everything needed to turn a base-currency amount into the amount a shopper
 * sees. Pure: the override lookup is an injected callback, so loaders stay
 * unit-testable without a D1 double.
 */
export interface DisplayPriceContext {
  /** Currency prices are stored and charged in, uppercase. */
  base: string;
  /** Currency the shopper chose, uppercase. */
  display: string;
  /** Units of `display` per one unit of `base` (1 when equal). */
  rate: number;
  /** productId → amount in `display` minor units, for explicit prices. */
  overridesFor?: (productIds: number[]) => Promise<ReadonlyMap<number, number>>;
}

/**
 * Convert minor units across currencies with different decimal scales —
 * 1999 USD cents × 150 = 2998 JPY, not 299850. Going through major units is
 * what keeps JPY (0 decimals) and BHD (3) correct.
 */
export function convertCents(cents: number, from: string, to: string, rate: number): number {
  if (from.toUpperCase() === to.toUpperCase()) return cents;
  if (!Number.isFinite(rate) || rate <= 0) return cents;
  return toMinorUnits(toMajorUnits(cents, from) * rate, to);
}

export function displayCents(cents: number, ctx: DisplayPriceContext): number {
  return convertCents(cents, ctx.base, ctx.display, ctx.rate);
}

/** A product's display price: an explicit per-currency price wins, else conversion. */
export function productCents(
  productId: number,
  baseCents: number,
  ctx: DisplayPriceContext,
  overrides: ReadonlyMap<number, number>,
): number {
  const override = overrides.get(productId);
  return override ?? displayCents(baseCents, ctx);
}

/** Convert a page of product rows in one override round-trip. */
export async function withDisplayPrices<T extends { id: number; price_cents: number }>(
  rows: T[],
  ctx: DisplayPriceContext,
): Promise<T[]> {
  if (ctx.display === ctx.base) return rows;
  const overrides = ctx.overridesFor
    ? await ctx.overridesFor(rows.map((row) => row.id))
    : new Map<number, number>();
  return rows.map((row) => ({
    ...row,
    price_cents: productCents(row.id, row.price_cents, ctx, overrides),
  }));
}
