import type { D1Database } from '@cloudflare/workers-types';
import {
  listProductPriceOverrides,
  type CurrencyRow,
} from './db';
import type { DisplayPriceContext } from './price';

export * from './db';
export * from './price';

/**
 * Bind the store's base currency and the locale-derived display currency to the
 * price helpers. The override lookup stays lazy so pages that need no prices
 * (cart, checkout, account) never pay for it.
 */
export function priceContextFor(
  db: D1Database,
  base: string,
  display: CurrencyRow,
): DisplayPriceContext {
  return {
    base: String(base ?? 'usd').toUpperCase(),
    display: display.code,
    rate: display.rate_to_base,
    overridesFor: (productIds) => listProductPriceOverrides(db, productIds, display.code),
  };
}
