import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { readCart, writeCart, CART_QTY_MAX } from '../../features/cart/cart';
import { cartKey, parseCartKey } from '../../features/cart/key';
import { getProductByPublicId } from '../../features/products/db';
import { listVariants, getExtrasByPublicIds } from '../../features/products/variants';
import { parsePublicId } from '../../features/ids/publicId.ts';
import { getStoreSettings } from '../../features/settings/db';
import { resolveLocale } from '../../i18n/resolve';
import { localizedPath } from '../../i18n/url';

export const prerender = false;

// POST /api/cart — add / update / remove a line, then back to the cart.
// Lines are keyed by product[:variant][#extras] public-ID tuples. `add` resolves
// the chosen variant + extras (validated against D1); `update`/`remove` act on
// the line key. Numeric row IDs are never accepted.
export const POST: APIRoute = async ({ request, cookies, url, redirect }) => {
  const form = await request.formData();
  const locale = resolveLocale(request);
  const action = String(form.get('_action'));
  const cart = readCart(cookies);
  const partial = request.headers.get('x-partial') === '1';
  // Cart switched off in Settings → browse-only; refuse all cart mutations.
  if (!(await getStoreSettings(env.DB)).cartEnabled) {
    return partial ? new Response(null, { status: 204 }) : redirect(localizedPath(locale, '/'), 303);
  }
  const done = () =>
    partial ? new Response(null, { status: 204 }) : redirect(localizedPath(locale, '/cart'), 303);
  // Malformed public IDs (dirty data, hand-crafted posts) must not vanish
  // silently: warn server-side and reject with 400. The drawer ignores the
  // status and simply re-renders the unchanged cart, so this is UI-safe.
  const invalidId = (kind: string, value: unknown) => {
    console.warn(`[cart] invalid ${kind} public id rejected: ${String(value)}`);
    return Response.json({ error: `invalid_${kind}_id` }, { status: 400 });
  };

  // ── update / remove: operate on the exact line key ──────────────────────────
  if (action === 'update' || action === 'remove') {
    const key = String(form.get('key') ?? '');
    if (!parseCartKey(key)) console.warn(`[cart] malformed line key ignored: ${key}`);
    if (parseCartKey(key)) {
      if (action === 'remove') {
        delete cart[key];
      } else {
        const qty = Number(form.get('qty'));
        if (Number.isInteger(qty) && qty > 0) cart[key] = Math.min(qty, CART_QTY_MAX);
        else delete cart[key];
      }
    }
    writeCart(cookies, cart, url.protocol === 'https:');
    return done();
  }

  // ── add: product + (required) variant + (optional) extras ───────────────────
  const productPublicId = parsePublicId(form.get('product_id'), 'product');
  if (!productPublicId) return invalidId('product', form.get('product_id'));
  const product = await getProductByPublicId(env.DB, productPublicId);
  if (!product || !product.active || !product.public_id) return done();

  // Variant is required when the product has any.
  const variants = await listVariants(env.DB, product.id);
  let variantPublicId: string | null = null;
  if (variants.length > 0) {
    const rawVariant = form.get('variant_id');
    const wanted = parsePublicId(rawVariant, 'variant');
    // Empty (shopper simply didn't pick a spec) keeps the friendly
    // "please choose" redirect below; only a non-empty malformed ID is a 400.
    if (!wanted && String(rawVariant ?? '').trim() !== '') return invalidId('variant', rawVariant);
    const chosen = wanted ? variants.find((v) => v.public_id === wanted) : undefined;
    if (!chosen) {
      if (partial) return new Response(null, { status: 204 });
      const label = product.variant_label || 'option';
      return redirect(
        localizedPath(locale, `/products/${product.slug}?error=${encodeURIComponent(`Please choose a ${label}.`)}`),
        303,
      );
    }
    variantPublicId = chosen.public_id;
  }

  // Extras: keep only valid, active ones that belong to the product.
  const wantExtras = form.getAll('extra').flatMap((v) => {
    const parsed = parsePublicId(v, 'extra');
    if (!parsed) console.warn(`[cart] malformed extra public id ignored: ${String(v)}`);
    return parsed ? [parsed] : [];
  });
  const extras = wantExtras.length
    ? await getExtrasByPublicIds(env.DB, product.id, wantExtras)
    : [];

  const key = cartKey(
    product.public_id,
    variantPublicId,
    extras.flatMap((e) => (e.public_id ? [e.public_id] : [])),
  );
  cart[key] = Math.min((cart[key] ?? 0) + 1, CART_QTY_MAX);

  writeCart(cookies, cart, url.protocol === 'https:');
  return done();
};
