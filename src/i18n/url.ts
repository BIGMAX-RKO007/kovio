import { isLocale, type Locale } from './config';

/**
 * 生成带语言前缀的站内路径。全带前缀策略下逻辑是 /{locale}{path}，
 * 因此不依赖 astro:i18n 虚拟模块，middleware 与 Node 脚本都能直接用。
 */
export function localizedPath(locale: Locale, path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  return clean === '/' ? `/${locale}` : `/${locale}${clean}`;
}

/** 本地化站内根相对链接；外链、锚点和协议相对 URL 原样保留。 */
export function localizedHref(locale: Locale, href: string): string {
  if (!href.startsWith('/') || href.startsWith('//')) return href;
  return localizedPath(locale, stripLocale(href).path);
}

/** 拆出路径中的语言段（无则 locale 为 null，path 原样返回）。 */
export function stripLocale(pathname: string): { locale: Locale | null; path: string } {
  const segment = pathname.split('/')[1] ?? '';
  if (isLocale(segment)) {
    const rest = pathname.slice(segment.length + 1) || '/';
    return { locale: segment, path: rest.startsWith('/') ? rest : `/${rest}` };
  }
  return { locale: null, path: pathname };
}

/** 切换语言时保持同一资源路径，只替换语言段。 */
export function switchLocalePath(pathname: string, target: Locale): string {
  return localizedPath(target, stripLocale(pathname).path);
}
