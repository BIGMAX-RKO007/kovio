import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { listProducts, countProducts } from '../../../../features/products/db.ts';
import { categoriesForProducts } from '../../../../features/categories/db.ts';
import { toCatalogProduct } from '../../../../features/catalog/serialize.ts';
import { parseCatalogListQuery } from '../../../../features/catalog/query.ts';
import { getConfig } from '../../../../config.ts';
import { publicOrigin } from '../../../../features/http/origin.ts';

export const prerender = false;

/** Signed, read-only service catalog. Authentication runs in src/middleware.ts. */
export const GET: APIRoute = async ({ url }) => {
  const { limit, offset } = parseCatalogListQuery(url.searchParams);
  const [page, total] = await Promise.all([
    listProducts(env.DB, limit, offset),
    countProducts(env.DB),
  ]);
  const categories = await categoriesForProducts(env.DB, page.map((product) => product.id));
  const origin = publicOrigin(url.origin, env.CANONICAL_ORIGIN);
  const imageBaseUrl = getConfig().images.baseUrl;
  const products = page.map((product) =>
    toCatalogProduct(
      product,
      (categories.get(product.id) ?? []).map((category) => category.name),
      origin,
      { imageBaseUrl },
    ),
  );

  return new Response(JSON.stringify({ products, total, limit, offset }, null, 2), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
    },
  });
};
