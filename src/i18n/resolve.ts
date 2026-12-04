import { DEFAULT_LOCALE, LOCALES, isLocale, type Locale } from './config';

export const LOCALE_COOKIE = 'lang';

/** 从 Cookie 头读取语言偏好。 */
export function readLocaleCookie(cookieHeader: string | null): Locale | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)lang=([^;]+)/);
  const value = match ? decodeURIComponent(match[1]) : null;
  return isLocale(value) ? value : null;
}

/** 解析 Accept-Language，按 q 值排序；支持 pt-BR / pt 前缀匹配。 */
export function matchAcceptLanguage(header: string | null): Locale | null {
  if (!header) return null;
  const ranked = header
    .split(',')
    .map((part) => {
      const [tag, q] = part.trim().split(';q=');
      return { tag: tag.trim(), q: q ? Number(q) : 1 };
    })
    .sort((a, b) => b.q - a.q);
  for (const { tag } of ranked) {
    if (isLocale(tag)) return tag;
    const lower = tag.toLowerCase();
    const exact = LOCALES.find((l) => l.toLowerCase() === lower);
    if (exact) return exact;
    const base = lower.split('-')[0];
    const prefix = LOCALES.find((l) => l.toLowerCase().split('-')[0] === base);
    if (prefix) return prefix;
  }
  return null;
}

/** 请求语言解析优先级：显式参数 > Cookie > Accept-Language > 默认。 */
export function resolveLocale(request: Request, explicit?: string | null): Locale {
  if (isLocale(explicit)) return explicit;
  return (
    readLocaleCookie(request.headers.get('cookie')) ??
    matchAcceptLanguage(request.headers.get('accept-language')) ??
    DEFAULT_LOCALE
  );
}
