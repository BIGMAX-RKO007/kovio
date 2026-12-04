import { getConfig } from '../config';
import { currencyDecimals } from '../money';
import { DEFAULT_LOCALE, type Locale } from './config';

/** 按语言格式化 UTC 时间戳，时区取店铺配置。 */
export function formatDate(
  value: string | null | undefined,
  locale: Locale = DEFAULT_LOCALE,
  opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' },
): string {
  if (!value) return '';
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return value;
  const timeZone = getConfig().timeZone;
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, ...opts }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...opts }).format(date);
  }
}

/** 按语言格式化金额；小数位由 currencyDecimals 决定（JPY 等为 0 位）。 */
export function formatPrice(
  cents: number,
  locale: Locale = DEFAULT_LOCALE,
  currency: string = getConfig().currency,
): string {
  const factor = 10 ** currencyDecimals(currency);
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: currency.toUpperCase(),
    }).format(cents / factor);
  } catch {
    return `${(cents / factor).toFixed(currencyDecimals(currency))} ${currency.toUpperCase()}`;
  }
}
