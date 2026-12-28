import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { parseTranslationSubmit } from '../../../features/translations/save';
import { upsertTranslation, deleteTranslation } from '../../../features/translations/db';
import { getCategoryByPublicId } from '../../../features/categories/db';
import { getProductByPublicId } from '../../../features/products/db';
import { getPageByPublicId } from '../../../features/pages/db';
import { CACHE_TAG } from '../../../features/cache/tags';
import { purgeCacheTags } from '../../../features/cache/purge';

export const prerender = false;

// Only same-site admin edit pages may be used as the post-save destination.
const SAFE_BACK = /^\/admin\/[A-Za-z0-9_/-]*$/;

/**
 * Resolve a submitted public ID to a real row id. This is the authorization
 * check for the write path: a translation can only be attached to an entity
 * that actually exists, never to an arbitrary reference_id.
 */
async function resolveRowId(reference: string, publicId: string): Promise<number | null> {
  if (reference === 'category') {
    const category = await getCategoryByPublicId(env.DB, publicId);
    return category ? category.id : null;
  }
  if (reference === 'product') {
    const product = await getProductByPublicId(env.DB, publicId);
    return product ? product.id : null;
  }
  if (reference === 'page') {
    const page = await getPageByPublicId(env.DB, publicId);
    return page ? page.id : null;
  }
  return null;
}

// POST /api/admin/translations — save or clear one locale's translation.
// The admin session gate lives in src/middleware.ts (covers /api/admin/*).
export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();

  const backRaw = String(form.get('back') ?? '/admin');
  const back = SAFE_BACK.test(backRaw) ? backRaw : '/admin';
  const fail = (message: string) =>
    redirect(`${back}?error=${encodeURIComponent(message)}`, 303);

  // Collect the field values (f_<name>) before validation so the parser owns
  // the whitelist decision.
  const values: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string' && key.startsWith('f_')) values[key.slice(2)] = value;
  }

  const parsed = parseTranslationSubmit({
    reference: String(form.get('reference') ?? ''),
    locale: String(form.get('locale') ?? ''),
    values,
  });
  if (!parsed.ok) return fail(parsed.error);

  const publicId = String(form.get('referenceId') ?? '');
  const rowId = await resolveRowId(parsed.data.reference, publicId);
  if (rowId == null) return new Response('Not found', { status: 404 });

  if (parsed.data.empty) {
    await deleteTranslation(env.DB, parsed.data.reference, rowId, parsed.data.locale);
  } else {
    await upsertTranslation(
      env.DB,
      parsed.data.reference,
      rowId,
      parsed.data.locale,
      parsed.data.fields,
    );
  }

  // Localized names appear in list cards and detail pages.
  if (parsed.data.reference === 'product') {
    await purgeCacheTags([CACHE_TAG.catalog, CACHE_TAG.product(publicId)]);
  } else if (parsed.data.reference === 'page') {
    // Public pages render inside the cached shell (layout + footer).
    await purgeCacheTags([CACHE_TAG.catalog, CACHE_TAG.shell]);
  } else {
    await purgeCacheTags([CACHE_TAG.catalog]);
  }

  return redirect(`${back}?saved=${encodeURIComponent(parsed.data.locale)}`, 303);
};
