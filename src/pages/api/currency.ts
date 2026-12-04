import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { CURRENCY_COOKIE, listCurrencies } from '../../features/currency';

export const prerender = false;

/**
 * POST /api/currency — remember the shopper's display currency.
 *
 * The code must be one the store actually offers. `redirect` is a path posted
 * back by the header picker; it is re-parsed against this origin so an open
 * redirect cannot smuggle a shopper off-site. The cookie is display-only: cart
 * and checkout still settle in the store's base currency.
 */
export const POST: APIRoute = async ({ request, cookies, url, redirect }) => {
  const form = await request.formData();
  const requested = String(form.get('currency') ?? '').trim().toUpperCase();

  const currencies = await listCurrencies(env.DB);
  if (currencies.some((currency) => currency.code === requested)) {
    cookies.set(CURRENCY_COOKIE, requested.toLowerCase(), {
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
      sameSite: 'lax',
    });
  }

  return redirect(safeReturnPath(String(form.get('redirect') ?? ''), url), 303);
};

/** Same-origin path only; anything else falls back to the home page. */
function safeReturnPath(value: string, requestUrl: URL): string {
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  try {
    const target = new URL(value, requestUrl.origin);
    return target.origin === requestUrl.origin ? `${target.pathname}${target.search}` : '/';
  } catch {
    return '/';
  }
}
