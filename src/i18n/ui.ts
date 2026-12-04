import { DEFAULT_LOCALE, FALLBACKS, isLocale, type Locale } from './config';
import de from './locales/de';
import en from './locales/en';
import es from './locales/es';
import fr from './locales/fr';
import it from './locales/it';
import ja from './locales/ja';
import ptBR from './locales/pt-BR';

export type MessageKey = keyof typeof en;
export type MessageParams = Record<string, string | number>;

type Dict = Partial<Record<MessageKey, string>>;

const DICTS: Record<Locale, Dict> = {
  ja,
  en,
  fr,
  de,
  it,
  es,
  'pt-BR': ptBR,
};

function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

/**
 * 按「当前语言 → 回退语言 → 默认语言 → 英文源」的顺序取文案。
 * 任何一层缺失都继续往下找，永远不返回空字符串。
 */
export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const chain: Locale[] = [locale];
  const fallback = FALLBACKS[locale];
  if (fallback) chain.push(fallback);
  chain.push(DEFAULT_LOCALE, 'en');

  for (const candidate of chain) {
    const value = DICTS[candidate]?.[key];
    if (value) return interpolate(value, params);
  }
  return key;
}

export type Translator = (key: MessageKey, params?: MessageParams) => string;

/** 绑定语言后的 t()，供页面/组件直接调用：const t = createTranslator(locale)。 */
export function createTranslator(locale: Locale | null | undefined): Translator {
  const resolved = isLocale(locale) ? locale : DEFAULT_LOCALE;
  return (key, params) => translate(resolved, key, params);
}
