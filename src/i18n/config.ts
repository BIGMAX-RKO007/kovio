/**
 * i18n 语言定义：全站唯一事实来源。
 * 新增语言只改这里，其余模块都从这里派生。
 */
export const LOCALES = ['ja', 'en', 'fr', 'de', 'it', 'es', 'pt-BR'] as const;
export type Locale = (typeof LOCALES)[number];

/** 默认语言。全带前缀策略下，无前缀路径会 302 到这里。 */
export const DEFAULT_LOCALE: Locale = 'ja';

/** 缺少翻译时的回退链（当前语言 → 这里 → DEFAULT_LOCALE）。 */
export const FALLBACKS: Partial<Record<Locale, Locale>> = {
  fr: 'en',
  de: 'en',
  it: 'en',
  es: 'en',
  'pt-BR': 'en',
};

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

export function normalizeLocale(value: unknown): Locale {
  return isLocale(value) ? value : DEFAULT_LOCALE;
}

/** 依次尝试的语言顺序，用于内容回退，末尾必含默认语言。 */
export function fallbackChain(locale: Locale): Locale[] {
  const chain: Locale[] = [locale];
  const fb = FALLBACKS[locale];
  if (fb && fb !== locale) chain.push(fb);
  if (!chain.includes(DEFAULT_LOCALE)) chain.push(DEFAULT_LOCALE);
  return chain;
}
