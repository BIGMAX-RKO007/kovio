import type { MenuItem } from '../navigation/db';
import { mediaUrl } from '../media/url';
import type { StorefrontLink, StorefrontShellModel } from './models';
import { localizedHref, localizedPath } from '../../i18n/url';
import type { Locale } from '../../i18n/config';

/**
 * Builds the header/footer model.
 *
 * Pure by construction: everything it needs is passed in, already loaded. The
 * shell renders on every document route including checkout and the pay page, so
 * adding a query here would put a database round trip on the critical path of
 * the routes least able to afford one. Settings and menus arrive from the single
 * batched read middleware already performs.
 */
export interface ShellInput {
  locale: Locale;
  storeName: string;
  /** Header logo object key, or null for the text fallback. */
  logoImageKey: string | null;
  /** config.images.baseUrl — empty string keeps `/images/...` delivery. */
  imageBaseUrl: string;
  /** Empty message means "no announcement"; the message is its own switch. */
  announcement: string;
  /** Already validated upstream. Empty string renders the text unlinked. */
  announcementHref: string;
  /** Menu items, already filtered to the publishable ones. */
  headerItems: MenuItem[];
  footerItems: MenuItem[];
  /** Current search term, normalized, or '' when not on the search route. */
  searchQuery: string;
  cartEnabled: boolean;
  accountsEnabled: boolean;
  /**
   * Currency picker input. Omitted/null on routes where prices are not the
   * storefront's to convert (cart/checkout charge the base currency).
   */
  currency?: {
    options: ReadonlyArray<{ code: string; name?: string }>;
    current: string;
    redirect: string;
  } | null;
}

const toLink = (item: MenuItem, locale: Locale): StorefrontLink => ({
  text: item.text,
  href: localizedHref(locale, item.href),
});

export function buildShellModel(input: ShellInput): StorefrontShellModel {
  const { locale } = input;
  return {
    storeName: input.storeName,
    homeHref: localizedPath(locale, '/'),
    logo: input.logoImageKey
      ? {
          src: mediaUrl(input.logoImageKey, input.imageBaseUrl),
          alt: input.storeName,
          // The header logo is above the fold on every route, so it is never
          // lazy. It has no responsive ladder — one small asset, no usage
          // variants — which is why it carries no srcset or sizes.
          priority: true,
        }
      : null,
    announcement: input.announcement
      ? {
          text: input.announcement,
          href: input.announcementHref ? localizedHref(locale, input.announcementHref) : null,
        }
      : null,
    headerLinks: input.headerItems.map((item) => toLink(item, locale)),
    footerLinks: input.footerItems.map((item) => toLink(item, locale)),
    search: { action: localizedPath(locale, '/search'), query: input.searchQuery },
    cart: { enabled: input.cartEnabled, href: localizedPath(locale, '/cart') },
    account: { enabled: input.accountsEnabled, href: localizedPath(locale, '/account') },
    currency:
      input.currency && input.currency.options.length > 1
        ? {
            action: '/api/currency',
            redirect: input.currency.redirect,
            current: input.currency.current,
            options: input.currency.options.map((option) => ({
              code: option.code,
              label: option.code,
            })),
          }
        : null,
  };
}
