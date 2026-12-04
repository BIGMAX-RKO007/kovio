import { DEFAULT_LOCALE, LOCALES, type Locale } from './config';
import { localizedPath, stripLocale } from './url';

export interface HreflangLink {
  hreflang: string;
  href: string;
}

/**
 * 生成 hreflang 关联链接。各语言共用同一 slug，因此只需替换语言段。
 * enabled 传入当前已上线语言，未翻译语言先不输出，避免指向空内容。
 */
export function hreflangLinks(
  pathname: string,
  origin: string,
  enabled: readonly Locale[] = LOCALES,
): HreflangLink[] {
  const { path } = stripLocale(pathname);
  const links: HreflangLink[] = enabled.map((locale) => ({
    hreflang: locale,
    href: new URL(localizedPath(locale, path), origin).href,
  }));
  links.push({
    hreflang: 'x-default',
    href: new URL(localizedPath(DEFAULT_LOCALE, path), origin).href,
  });
  return links;
}
