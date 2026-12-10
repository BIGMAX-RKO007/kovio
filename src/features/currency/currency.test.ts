import { describe, expect, it, vi } from 'vitest';
import {
  convertCents,
  currencyForLocale,
  displayCents,
  dualPriceText,
  parseCurrencies,
  productCents,
  resolveCurrency,
  withDisplayPrices,
  withBaseCurrency,
  type DisplayPriceContext,
} from './index';

const eur = { code: 'EUR', name: 'Euro', symbol: '€', rate_to_base: 0.92 };
const jpy = { code: 'JPY', name: 'Japanese Yen', symbol: '¥', rate_to_base: 150 };

describe('convertCents', () => {
  it('scales through major units so zero-decimal currencies stay correct', () => {
    // $19.99 → ¥2,998 (1999 cents × 150 / 100), not 299,850 minor units.
    expect(convertCents(1999, 'USD', 'JPY', 150)).toBe(2998);
    expect(convertCents(1999, 'USD', 'EUR', 0.92)).toBe(1839);
  });

  it('returns the amount untouched for the same currency or a bad rate', () => {
    expect(convertCents(1999, 'usd', 'USD', 150)).toBe(1999);
    expect(convertCents(1999, 'USD', 'EUR', 0)).toBe(1999);
  });
});

describe('resolution', () => {
  it('keeps the base currency selectable and falls back to it', () => {
    const currencies = withBaseCurrency([eur, jpy], 'usd');
    expect(currencies[0].code).toBe('USD');
    expect(resolveCurrency(currencies, 'eur', 'usd').code).toBe('EUR');
    expect(resolveCurrency(currencies, 'xxx', 'usd').code).toBe('USD');
    expect(resolveCurrency(currencies, null, 'usd').code).toBe('USD');
  });

  it('drops malformed rows and duplicate codes', () => {
    const parsed = parseCurrencies([
      { code: 'usd', name: 'US Dollar', rate_to_base: 1 },
      { code: 'USD', name: 'duplicate', rate_to_base: 1 },
      { code: 'EURO', name: 'bad', rate_to_base: 0.9 },
      { code: 'EUR', name: 'Euro', rate_to_base: 0 },
    ]);
    expect(parsed.map((row) => row.code)).toEqual(['USD', 'EUR']);
    expect(parsed[1].rate_to_base).toBe(1);
  });
});

describe('display prices', () => {
  const ctx: DisplayPriceContext = {
    base: 'USD',
    display: 'EUR',
    rate: 0.92,
    overridesFor: async () => new Map([[2, 5000]]),
  };

  it('prefers an explicit per-currency price over conversion', () => {
    const overrides = new Map([[2, 5000]]);
    expect(productCents(1, 1000, ctx, overrides)).toBe(920);
    expect(productCents(2, 1000, ctx, overrides)).toBe(5000);
  });

  it('converts a page of rows in one override lookup', async () => {
    const rows = [
      { id: 1, price_cents: 1000 },
      { id: 2, price_cents: 1000 },
    ];
    const priced = await withDisplayPrices(rows, ctx);
    expect(priced.map((row) => row.price_cents)).toEqual([920, 5000]);
    expect(rows[0].price_cents).toBe(1000); // inputs untouched
  });

  it('skips the lookup entirely when the display currency is the base', async () => {
    const overridesFor = vi.fn(async () => new Map<number, number>());
    const rows = [{ id: 1, price_cents: 1000 }];
    const priced = await withDisplayPrices(rows, { base: 'USD', display: 'USD', rate: 1, overridesFor });
    expect(priced[0].price_cents).toBe(1000);
    expect(overridesFor).not.toHaveBeenCalled();
    expect(displayCents(1000, { base: 'USD', display: 'USD', rate: 1 })).toBe(1000);
  });

  it('attaches the settlement cents for dual-price rendering', async () => {
    const priced = await withDisplayPrices([{ id: 1, price_cents: 1000 }], ctx);
    expect(priced[0]).toMatchObject({ price_cents: 920, base_price_cents: 1000 });
  });
});

describe('currencyForLocale', () => {
  const usd = { code: 'USD', name: 'US Dollar', symbol: '$', rate_to_base: 1 };
  const brl = { code: 'BRL', name: 'Brazilian Real', symbol: 'R$', rate_to_base: 5.4 };
  const all = [usd, eur, jpy, brl];

  it('maps locales to their default display currency', () => {
    expect(currencyForLocale(all, 'ja', 'USD').code).toBe('JPY');
    expect(currencyForLocale(all, 'en', 'USD').code).toBe('USD');
    expect(currencyForLocale(all, 'de', 'USD').code).toBe('EUR');
    expect(currencyForLocale(all, 'fr', 'USD').code).toBe('EUR');
    expect(currencyForLocale(all, 'pt-BR', 'USD').code).toBe('BRL');
  });

  it('falls back to the base currency when the locale currency is not offered', () => {
    expect(currencyForLocale([usd, eur], 'pt-BR', 'USD').code).toBe('USD');
    expect(currencyForLocale([usd, eur], 'xx', 'USD').code).toBe('USD');
    expect(currencyForLocale([], 'ja', 'USD').code).toBe('USD');
  });
});

describe('dualPriceText', () => {
  const fmt = (cents: number, code: string) => `${code}:${cents}`;
  const jpyCtx: DisplayPriceContext = { base: 'USD', display: 'JPY', rate: 150 };

  it('shows approx local price plus exact settlement amount', () => {
    expect(dualPriceText(500, jpyCtx, fmt, 'Approx.')).toBe('Approx. JPY:750 (USD:500)');
  });

  it('is a single price when display equals settlement or the rate is unusable', () => {
    expect(dualPriceText(500, { base: 'USD', display: 'USD', rate: 1 }, fmt, 'Approx.')).toBe('USD:500');
    expect(dualPriceText(500, { base: 'USD', display: 'JPY', rate: 0 }, fmt, 'Approx.')).toBe('USD:500');
  });
});
