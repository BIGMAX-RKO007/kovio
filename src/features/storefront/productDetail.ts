import type { D1Database } from '@cloudflare/workers-types';
import type { StoreSettings } from '../settings/db';
import { getProductBySlug, listProductImages, type Product } from '../products/db';
import { listVariants, listExtras } from '../products/variants';
import { categoriesForProduct, relatedProducts } from '../categories/db';
import { getRelatedStored, storeRelatedIds } from '../search';
import { enabledMethods } from '../payments';
import { markdownExcerpt, renderMarkdown } from '../pages/markdown.ts';
import { productImageSources, productImageUrl, type ImageDelivery } from '../products/image';
import { stockState } from '../products/stock';
import { catalogPath } from '../settings/home';
import { formatMoney, toMajorUnits, currencyDecimals } from '../../money';
import {
  displayCents,
  productCents,
  type DisplayPriceContext,
} from '../currency';
import { requirePublicId } from '../catalog/serialize';
import { buildProductCard } from './productCard';
import { localizedPath } from '../../i18n/url';
import { createTranslator } from '../../i18n/ui.ts';
import { listTranslations, applyTranslations, translatableFields } from '../translations';
import type { Locale } from '../../i18n/config';
import type {
  ProductDetailModel,
  ProductPurchaseModel,
  ProductSeoModel,
  StorefrontGalleryImage,
  StorefrontImage,
} from './models';

/**
 * The product-detail loader.
 *
 * This route was the densest in the storefront: parallel graph reads, a
 * background backfill, cache tagging, variant and extra availability, gallery
 * derivation, SEO, runtime payment toggles, and two different purchase forms.
 * All of it lives here, so the template receives three finished models and
 * decides only composition.
 *
 * The route keeps what is not presentation: the 404, the metadata tags, the
 * JSON-LD script, and cache tagging.
 */

const RELATED_TARGET = 4;
const HERO_SIZES = '(min-width: 768px) 528px, calc(100vw - 48px)';
const THUMBNAIL_SIZES = '64px';
const RELATED_CARD_SIZES = '(min-width: 1024px) 252px, calc(50vw - 36px)';

export type LoadedProductDetail =
  | { status: 'not_found' }
  | {
      status: 'ok';
      model: ProductDetailModel;
      seo: ProductSeoModel;
      purchase: ProductPurchaseModel;
      /** Cache tags for the response; the route attaches them. */
      cacheTagIds: (string | null)[];
      /** Set when the semantic-neighbour column was empty and should be
       *  backfilled after the response is sent. */
      backfillRelated: (() => Promise<void>) | null;
    };

export interface ProductDetailOptions {
  locale: Locale;
  slug: string | undefined;
  searchParams: URLSearchParams;
  settings: StoreSettings | undefined;
  imageBaseUrl: string;
  delivery: ImageDelivery | undefined;
  /** Display currency + conversion/override lookup for every price shown. */
  price: DisplayPriceContext;
  /** Absolute origin for SEO URLs. */
  origin: string;
  pathname: string;
}

function heroImage(
  product: Product,
  options: ProductDetailOptions,
): StorefrontImage {
  const sources = productImageSources(product.image_key, {
    baseUrl: options.imageBaseUrl,
    delivery: options.delivery,
    usage: 'detail',
    sizes: HERO_SIZES,
  });
  return {
    src: sources.src,
    ...(sources.srcset ? { srcset: sources.srcset } : {}),
    ...(sources.sizes ? { sizes: sources.sizes } : {}),
    alt: product.name,
    // The product hero is the page's LCP candidate.
    priority: true,
  };
}

export async function loadProductDetail(
  db: D1Database,
  options: ProductDetailOptions,
): Promise<LoadedProductDetail> {
  const product = options.slug ? await getProductBySlug(db, options.slug) : null;
  if (!product) return { status: 'not_found' };

  // Independent once the product is known. Run together so an uncached render
  // pays one concurrent wait instead of a serial chain.
  const [categories, storedRelated, variants, extras, gallery] = await Promise.all([
    categoriesForProduct(db, product.id),
    getRelatedStored(product, RELATED_TARGET),
    listVariants(db, product.id),
    listExtras(db, product.id),
    listProductImages(db, product.id),
  ]);

  // Localize the product title/description and its category labels. One
  // concurrent round-trip; each translation falls back to the source value when
  // a locale has no published row.
  const [categoryTx, productTx] = await Promise.all([
    listTranslations(
      db,
      'category',
      categories.map((c) => c.id),
      options.locale,
    ),
    listTranslations(db, 'product', [product.id], options.locale),
  ]);
  const localizedCategories = applyTranslations(
    categories,
    (c) => c.id,
    translatableFields('category'),
    categoryTx,
  );
  const localizedProduct = applyTranslations(
    [product],
    (p) => p.id,
    translatableFields('product'),
    productTx,
  )[0];

  const semantic = storedRelated ?? [];
  let related = semantic;
  if (related.length < RELATED_TARGET) {
    const seen = new Set(related.map((p) => p.id));
    const byCategory = await relatedProducts(db, product.id, RELATED_TARGET + semantic.length);
    related = [...related, ...byCategory.filter((p) => !seen.has(p.id))].slice(0, RELATED_TARGET);
  }
  // Related cards are product names too; localize them with the same mechanism.
  const relatedTx = await listTranslations(
    db,
    'product',
    related.map((p) => p.id),
    options.locale,
  );
  const localizedRelated = applyTranslations(
    related,
    (p) => p.id,
    translatableFields('product'),
    relatedTx,
  );

  const hasVariants = variants.length > 0;
  const state = stockState(product.stock);
  // With variants the inventory unit is the variant, so availability comes from
  // them; otherwise from the product's own stock.
  const soldOut = hasVariants ? variants.every((v) => v.stock <= 0) : state === 'out';

  // One override round-trip covers the product and its recommendation cards.
  // The base currency already IS the authored price, so skip the read there.
  const overrides =
    options.price.display !== options.price.base && options.price.overridesFor
      ? await options.price.overridesFor([
          product.id,
          ...localizedRelated.map((candidate) => candidate.id),
        ])
      : new Map<number, number>();
  // Prices reach every model already in the shopper's currency — the header
  // figure, variant options, add-on deltas, related cards, and JSON-LD all read
  // the same converted values, so none of them can disagree.
  const variantPrices = variants.map((v) => displayCents(v.price_cents, options.price));
  const displayPriceCents = hasVariants
    ? Math.min(...variantPrices)
    : productCents(product.id, product.price_cents, options.price, overrides);
  const priceVaries = hasVariants && Math.min(...variantPrices) !== Math.max(...variantPrices);
  // Dual pricing (D6): approx display figure first, exact settlement amount
  // in parentheses — only when the display currency differs from settlement.
  // The settlement figure tracks the variant behind the lowest display price,
  // so the pair can never describe two different variants.
  const cheapestVariant = hasVariants
    ? variants[variantPrices.indexOf(Math.min(...variantPrices))]
    : undefined;
  const basePriceCents = cheapestVariant?.price_cents ?? product.price_cents;
  const formattedPrice =
    options.price.display !== options.price.base
      ? `${createTranslator(options.locale)('store.price.approx')} ${formatMoney(displayPriceCents, options.price.display)} (${formatMoney(basePriceCents, options.price.base)})`
      : formatMoney(displayPriceCents, options.price.display);

  // A variant's linked image reaches the markup as the gallery anchor — a pimg_
  // public ID, never the row FK and never the storage key. The old image_key
  // fallback published R2 object names into DOM ids and data-image-id, which is
  // the same boundary violation as leaking a row ID: a public page should say
  // nothing about how the store names its objects.
  const galleryAnchor = (imageId: number | null): string => {
    const image = imageId == null ? undefined : gallery.find((g) => g.id === imageId);
    return image ? requirePublicId(image.public_id, image.id, 'product image') : '';
  };
  const firstInStockIndex = variants.findIndex((v) => v.stock > 0);

  const images: StorefrontGalleryImage[] = gallery.map((image, index) => {
    const hero = productImageSources(image.image_key, {
      baseUrl: options.imageBaseUrl,
      delivery: options.delivery,
      usage: 'detail',
      sizes: HERO_SIZES,
    });
    const thumbnail = productImageSources(image.image_key, {
      baseUrl: options.imageBaseUrl,
      delivery: options.delivery,
      usage: 'thumbnail',
      sizes: THUMBNAIL_SIZES,
    });
    return {
      anchor: requirePublicId(image.public_id, image.id, 'product image'),
      // The first frame is what a shopper sees before scrolling, so it is the
      // page's LCP candidate. Saying so on the model keeps the rendered
      // attributes and the fade decision from drifting apart.
      hero: { ...hero, alt: image.alt || localizedProduct.name, priority: index === 0 },
      thumbnail: { ...thumbnail, alt: '', priority: false },
    };
  });

  const offered = options.settings ? enabledMethods(options.settings) : [];
  const canCheckout = offered.length > 0;
  const defaultMethod = offered[0];
  // Stripe needs its destination pre-selector before the hosted page collects the
  // full address. The other rails can go straight to their one address/rate page.
  const directCheckout = defaultMethod !== 'stripe';
  const cartEnabled = options.settings?.cartEnabled ?? true;
  const buyNowEnabled = options.settings?.buyNowEnabled ?? true;

  const imagePath = productImageUrl(product.image_key, options.imageBaseUrl);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: localizedProduct.name,
    // Structured data wants prose, not Markdown syntax characters.
    ...(localizedProduct.description
      ? { description: markdownExcerpt(localizedProduct.description, 5000) }
      : {}),
    image: new URL(imagePath, options.origin).href,
    offers: {
      '@type': 'Offer',
      // The SAME currency the page displays. These previously disagreed: the
      // header formatted in the store currency while JSON-LD and the live-price
      // script announced the product row's, so a legacy row advertised one
      // currency and rendered another, and picking a variant switched between
      // them mid-page.
      price: toMajorUnits(displayPriceCents, options.price.display).toFixed(
        currencyDecimals(options.price.display),
      ),
      priceCurrency: options.price.display,
      availability: soldOut ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
      url: new URL(options.pathname, options.origin).href,
    },
  };

  return {
    status: 'ok',
    cacheTagIds: [product.public_id, ...related.map((candidate) => candidate.public_id)],
    backfillRelated:
      storedRelated === null ? () => storeRelatedIds(product.id, RELATED_TARGET) : null,
    seo: {
      title: localizedProduct.name,
      // Meta/og description: plain text, truncated on a word boundary.
      description: localizedProduct.description
        ? markdownExcerpt(localizedProduct.description, 160)
        : null,
      imagePath,
      // Escape "<" so a product name can't break out of the <script> tag.
      jsonLd: JSON.stringify(jsonLd).replace(/</g, '\\u003c'),
    },
    model: {
      id: requirePublicId(product.public_id, product.id, 'product'),
      name: localizedProduct.name,
      description: localizedProduct.description,
      descriptionHtml: localizedProduct.description
        ? renderMarkdown(localizedProduct.description, { baseUrl: options.imageBaseUrl })
        : null,
      formattedPrice,
      priceCents: displayPriceCents,
      basePriceCents,
      settlementCurrency: options.price.base,
      currency: options.price.display,
      priceVaries,
      soldOut,
      // Deliberately never shown for a product with variants: the product-level
      // count means nothing when the variant is the inventory unit.
      lowStock: !hasVariants && state === 'low',
      digitalDelivery: Boolean(product.file_key),
      taxNote: createTranslator(options.locale)('store.cart.tax_note'),
      categories: localizedCategories.map((category) => ({
        text: category.name,
        href: localizedPath(options.locale, `/categories/${category.slug}`),
      })),
      images,
      heroImage: heroImage(localizedProduct, options),
      related: localizedRelated.map((candidate) => {
        const relatedRow = {
          ...candidate,
          base_price_cents: candidate.price_cents,
          price_cents: productCents(
            candidate.id,
            candidate.price_cents,
            options.price,
            overrides,
          ),
        };
        return buildProductCard(
          relatedRow,
          {
            locale: options.locale,
            baseUrl: options.imageBaseUrl,
            delivery: options.delivery,
            currency: options.price.display,
            priceCtx: options.price,
            approxLabel: createTranslator(options.locale)('store.price.approx'),
            sizes: RELATED_CARD_SIZES,
          },
        );
      }),
      backHref: localizedPath(options.locale, catalogPath(options.settings?.homePage)),
      error: options.searchParams.get('error'),
    },
    purchase: {
      productId: requirePublicId(product.public_id, product.id, 'product'),
      cartAction: '/api/cart',
      expressAction: directCheckout
        ? '/api/checkout'
        : localizedPath(options.locale, '/express'),
      expressMethod: directCheckout ? 'POST' : 'GET',
      hasOptions: hasVariants || extras.length > 0,
      soldOut,
      showAddToCart: cartEnabled,
      // Buy now is express (it skips the cart), so it survives the cart being
      // switched off — but not the absence of any rail that can take money.
      showBuyNow: buyNowEnabled && canCheckout,
      variantLabel: product.variant_label,
      variants: variants.map((variant, index) => {
        const priceCents = displayCents(variant.price_cents, options.price);
        return {
          id: requirePublicId(variant.public_id, variant.id, 'variant'),
          label: variant.label,
          formattedPrice: formatMoney(priceCents, options.price.display),
          priceCents,
          basePriceCents: variant.price_cents,
          soldOut: variant.stock <= 0,
          defaultSelected: index === firstInStockIndex,
          imageAnchor: galleryAnchor(variant.image_id),
        };
      }),
      extras: extras.map((extra) => {
        const priceDeltaCents = displayCents(extra.price_delta_cents, options.price);
        return {
          id: requirePublicId(extra.public_id, extra.id, 'extra'),
          label: extra.label,
          formattedPriceDelta: formatMoney(priceDeltaCents, options.price.display),
          priceDeltaCents,
          basePriceDeltaCents: extra.price_delta_cents,
        };
      }),
    },
  };
}
