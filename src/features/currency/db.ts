import type { D1Database } from '@cloudflare/workers-types';

/**
 * Storefront currency rows. `rate_to_base` is units of this currency per one
 * unit of the store's base currency, so the base row is always 1.
 */
export interface CurrencyRow {
  code: string;
  name: string;
  symbol: string;
  rate_to_base: number;
}

export const CURRENCY_COOKIE = 'currency';

/** Ordered for the picker: base first, then alphabetical. */
export const CURRENCIES_SQL = `SELECT code, name, symbol, rate_to_base
  FROM currency
  ORDER BY CASE WHEN rate_to_base = 1 THEN 0 ELSE 1 END, code`;

/** Rows → usable currencies, dropping malformed codes and non-positive rates. */
export function parseCurrencies(
  rows: Array<Partial<CurrencyRow>> | null | undefined,
): CurrencyRow[] {
  const out: CurrencyRow[] = [];
  const seen = new Set<string>();
  for (const row of rows ?? []) {
    const code = String(row.code ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || seen.has(code)) continue;
    const rate = Number(row.rate_to_base);
    out.push({
      code,
      name: String(row.name ?? code),
      symbol: String(row.symbol ?? ''),
      rate_to_base: Number.isFinite(rate) && rate > 0 ? rate : 1,
    });
    seen.add(code);
  }
  return out;
}

/** The base currency as a usable row, for when the table predates the migration. */
export function fallbackCurrency(base: string): CurrencyRow {
  const code = String(base ?? 'usd').trim().toUpperCase() || 'USD';
  return { code, name: code, symbol: '', rate_to_base: 1 };
}

/** Guarantee the configured base currency is selectable even before it is seeded. */
export function withBaseCurrency(currencies: CurrencyRow[], base: string): CurrencyRow[] {
  const code = String(base ?? '').trim().toUpperCase();
  if (!code || currencies.some((c) => c.code === code)) return currencies;
  return [fallbackCurrency(code), ...currencies];
}

/**
 * Legacy cookie choice, validated against what the store actually offers.
 * Retained for dormant/tested compatibility; storefront display now uses
 * `currencyForLocale` and middleware clears the old cookie.
 */
export function resolveCurrency(
  currencies: CurrencyRow[],
  selected: string | null | undefined,
  base: string,
): CurrencyRow {
  const wanted = String(selected ?? '').trim().toUpperCase();
  const match = wanted ? currencies.find((c) => c.code === wanted) : undefined;
  const baseCode = String(base ?? '').trim().toUpperCase();
  return (
    match ??
    currencies.find((c) => c.code === baseCode) ??
    currencies[0] ??
    fallbackCurrency(baseCode)
  );
}

/**
 * Display currency by storefront locale (D6: cookie-free, so the shared HTML
 * shell stays cacheable without per-cookie variants). Falls back to the base
 * currency when the locale's currency is not offered (e.g. BRL row missing).
 */
export const LOCALE_DISPLAY_CURRENCIES: Record<string, string> = {
  ja: 'JPY',
  en: 'USD',
  de: 'EUR',
  fr: 'EUR',
  it: 'EUR',
  es: 'EUR',
  'pt-BR': 'BRL',
};

export function currencyForLocale(
  currencies: CurrencyRow[],
  locale: string | null | undefined,
  base: string,
): CurrencyRow {
  const wanted = locale ? LOCALE_DISPLAY_CURRENCIES[locale] : undefined;
  const baseCode = String(base ?? '').trim().toUpperCase();
  return (
    (wanted ? currencies.find((c) => c.code === wanted) : undefined) ??
    currencies.find((c) => c.code === baseCode) ??
    currencies[0] ??
    fallbackCurrency(baseCode)
  );
}

export async function listCurrencies(db: D1Database): Promise<CurrencyRow[]> {
  const { results } = await db.prepare(CURRENCIES_SQL).all<CurrencyRow>();
  return parseCurrencies(results);
}

/**
 * Explicit prices for these products in one currency. Missing rows simply mean
 * "no override" — the caller converts from the base price instead.
 */
export async function listProductPriceOverrides(
  db: D1Database,
  productIds: number[],
  currencyCode: string,
): Promise<Map<number, number>> {
  const ids = [...new Set(productIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return new Map();
  const marks = ids.map(() => '?').join(', ');
  const { results } = await db
    .prepare(
      `SELECT product_id, amount_cents FROM product_price
        WHERE currency_code = ? AND product_id IN (${marks})`,
    )
    .bind(currencyCode.toUpperCase(), ...ids)
    .all<{ product_id: number; amount_cents: number }>();
  return new Map((results ?? []).map((row) => [row.product_id, row.amount_cents]));
}
