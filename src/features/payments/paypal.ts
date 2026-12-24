/**
 * PayPal adapter foundation: base-URL selection, OAuth token probe and the typed
 * webhook error shared with the webhook route, plus the B2 runtime provider.
 * Webhook verification / settlement state machine lands in B3.
 */
import type { D1Database } from '@cloudflare/workers-types';
import type {
  PaymentProvider,
  CreateCheckoutParams,
  CheckoutResult,
  WebhookResult,
} from './provider';
import type { Locale } from '../../i18n/config';
import { minorUnitsPerMajor } from '../../money';
import { createPendingPayment } from './lightning/pending';
import { getSetting } from '../settings/db';
import { taxSnapshot, totalWithTax } from './tax';

export type PayPalMode = 'sandbox' | 'live';

export const PAYPAL_SANDBOX_BASE_URL = 'https://api-m.sandbox.paypal.com';
export const PAYPAL_LIVE_BASE_URL = 'https://api-m.paypal.com';

/**
 * API base for the selected mode. `baseUrlOverride` is honoured ONLY in sandbox
 * (local/CI stubs); live mode always talks to the real PayPal host.
 */
export function paypalApiBaseUrl(mode: PayPalMode, baseUrlOverride?: string | null): string {
  if (mode === 'live') return PAYPAL_LIVE_BASE_URL;
  const override = baseUrlOverride?.trim();
  return override ? override.replace(/\/+$/, '') : PAYPAL_SANDBOX_BASE_URL;
}

export interface PayPalOAuthProbeParams {
  clientId: string;
  clientSecret: string;
  mode: PayPalMode;
  /** Sandbox-only API base override; ignored for live. */
  baseUrlOverride?: string | null;
  fetchImpl?: typeof fetch;
}

export type PayPalOAuthProbeResult =
  | { ok: true; expiresIn?: number }
  | { ok: false; reason: string };

/**
 * Validate a client id/secret pair against PayPal's OAuth token endpoint. Used
 * by Admin → Settings → Payments before saving PayPal credentials so a mode /
 * credential mismatch (e.g. sandbox keys while live mode is selected) is
 * rejected without persisting a half-configured rail.
 */
export async function probePayPalOAuth(
  params: PayPalOAuthProbeParams,
): Promise<PayPalOAuthProbeResult> {
  // Wrap bare `fetch` so it is invoked as a global method — Workers' native
  // fetch throws "Illegal invocation" when detached from globalThis.
  const fetchImpl = params.fetchImpl ?? ((input, init) => fetch(input, init));
  const base = paypalApiBaseUrl(params.mode, params.baseUrlOverride);
  const basic = btoa(`${params.clientId}:${params.clientSecret}`);
  try {
    const res = await fetchImpl(`${base}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    const data = await res.json().catch(() => null) as
      | { access_token?: string; expires_in?: number; error?: string; error_description?: string }
      | null;
    if (!res.ok) {
      const detail = data?.error_description || data?.error || '';
      return {
        ok: false,
        reason: `PayPal rejected the credentials (HTTP ${res.status}${detail ? `: ${detail}` : ''}).`,
      };
    }
    if (!data?.access_token) {
      return { ok: false, reason: 'PayPal did not return an access token.' };
    }
    return {
      ok: true,
      expiresIn: typeof data.expires_in === 'number' ? data.expires_in : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      reason: `Could not reach PayPal: ${(err as Error).message}`,
    };
  }
}

export type PayPalWebhookErrorKind = 'signature' | 'transient';

/**
 * Typed webhook failure. The webhook route maps `signature` → 400 and
 * `transient` → 5xx so PayPal retries transient failures without confusing them
 * with forged/config-error requests.
 */
export class PayPalWebhookError extends Error {
  readonly kind: PayPalWebhookErrorKind;

  constructor(kind: PayPalWebhookErrorKind, message: string) {
    super(message);
    this.name = 'PayPalWebhookError';
    this.kind = kind;
  }
}

/**
 * Failure from a PayPal API call (OAuth, Orders, Payments). Carries `kind` for
 * callers that map transient failures to a retryable status, without pretending
 * a checkout/refund error came from webhook verification.
 */
export class PayPalApiError extends Error {
  readonly kind: 'transient';

  constructor(message: string) {
    super(message);
    this.name = 'PayPalApiError';
    this.kind = 'transient';
  }
}

// ---------------------------------------------------------------------------
// B2 runtime provider (Orders v2 + Payments v2)
// ---------------------------------------------------------------------------

/** Hosted PayPal checkout inventory hold (mirrors STRIPE_CHECKOUT_TTL_SECONDS). */
export const PAYPAL_CHECKOUT_TTL_SECONDS = 30 * 60;

/** B0-verified hyphenated PayPal locales; underscore forms are rejected (400). */
export const PAYPAL_LOCALES: Record<Locale, string> = {
  ja: 'ja-JP',
  en: 'en-US',
  fr: 'fr-FR',
  de: 'de-DE',
  it: 'it-IT',
  es: 'es-ES',
  'pt-BR': 'pt-BR',
};

/**
 * Integer minor units → PayPal decimal string, assembled from integer parts so
 * large amounts and zero-decimal currencies never pass through float formatting.
 */
export function formatPayPalAmount(amountMinor: number, currency: string): string {
  const scale = minorUnitsPerMajor(currency);
  const decimals = String(scale).length - 1;
  const abs = Math.abs(Math.trunc(amountMinor));
  const major = Math.trunc(abs / scale);
  const minor = abs % scale;
  const sign = amountMinor < 0 ? '-' : '';
  return decimals === 0
    ? `${sign}${major}`
    : `${sign}${major}.${String(minor).padStart(decimals, '0')}`;
}

interface PayPalTokenCache {
  accessToken: string;
  expiresAtMs: number;
}

/** Module-level OAuth token cache, keyed by mode + client id + resolved base. */
const tokenCache = new Map<string, PayPalTokenCache>();

function tokenCacheKey(base: string, mode: PayPalMode, clientId: string): string {
  return `${mode}:${clientId}:${base}`;
}

interface PayPalOAuthDeps {
  base: string;
  mode: PayPalMode;
  clientId: string;
  clientSecret: string;
  fetchImpl: typeof fetch;
}

async function fetchPayPalToken(deps: PayPalOAuthDeps): Promise<string> {
  const key = tokenCacheKey(deps.base, deps.mode, deps.clientId);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return cached.accessToken;
  }

  const basic = btoa(`${deps.clientId}:${deps.clientSecret}`);
  let res: Response;
  try {
    res = await deps.fetchImpl(`${deps.base}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
  } catch (err) {
    throw new PayPalApiError(`Could not reach PayPal OAuth: ${(err as Error).message}`);
  }
  const data = (await res.json().catch(() => null)) as
    | { access_token?: string; expires_in?: number }
    | null;
  if (!res.ok || !data?.access_token) {
    tokenCache.delete(key);
    throw new PayPalApiError(`PayPal OAuth token failed (HTTP ${res.status}).`);
  }
  tokenCache.set(key, {
    accessToken: data.access_token,
    expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
  });
  return data.access_token;
}

interface PayPalRequestDeps extends PayPalOAuthDeps {
  path: string;
  init?: RequestInit;
}

/** Call a PayPal API path with a cached bearer token; refresh once on 401. */
async function paypalApi(deps: PayPalRequestDeps): Promise<Response> {
  const key = tokenCacheKey(deps.base, deps.mode, deps.clientId);
  const firstToken = await fetchPayPalToken(deps);
  const send = (token: string) =>
    deps.fetchImpl(`${deps.base}${deps.path}`, {
      ...deps.init,
      headers: {
        ...(deps.init?.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });

  let res = await send(firstToken);
  if (res.status === 401) {
    tokenCache.delete(key);
    res = await send(await fetchPayPalToken(deps));
  }
  return res;
}

interface PayPalLink {
  rel: string;
  href: string;
}

function approvalUrl(links: PayPalLink[] | undefined): string | null {
  const rels = ['approve', 'payer-action'];
  for (const rel of rels) {
    const link = links?.find((l) => l.rel === rel && typeof l.href === 'string');
    if (link) return link.href;
  }
  return null;
}

function captureIdFromOrder(order: any): string | null {
  const captures = order?.purchase_units?.[0]?.payments?.captures;
  if (!Array.isArray(captures)) return null;
  const capture = captures.find(
    (c: any) => c?.id && (c.status === 'COMPLETED' || c.status === 'PARTIALLY_REFUNDED'),
  );
  return capture?.id ?? null;
}

function orderIdFromCaptureUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const path = new URL(url).pathname;
    const id = path.split('/').filter(Boolean).pop();
    return id || null;
  } catch {
    return null;
  }
}

export interface CreatePayPalProviderOptions {
  db: D1Database;
  clientId: string;
  clientSecret: string;
  webhookId: string;
  mode: PayPalMode;
  /** Unit-test injection only. */
  fetchImpl?: typeof fetch;
  /** Sandbox-only API base override (live ignores it). */
  baseUrlOverride?: string | null;
}

export function createPayPalProvider(opts: CreatePayPalProviderOptions): PaymentProvider {
  const base = paypalApiBaseUrl(opts.mode, opts.baseUrlOverride);
  const oauth: PayPalOAuthDeps = {
    base,
    mode: opts.mode,
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    fetchImpl: opts.fetchImpl ?? ((input, init) => fetch(input, init)),
  };
  const call = (path: string, init?: RequestInit) => paypalApi({ ...oauth, path, init });

  return {
    async createCheckout(params: CreateCheckoutParams): Promise<CheckoutResult> {
      const currency = (params.lineItems[0]?.currency ?? 'usd').toUpperCase();
      const money = (minor: number) => ({
        currency_code: currency,
        value: formatPayPalAmount(minor, currency),
      });

      const subtotalCents = params.lineItems.reduce((s, l) => s + l.amountCents * l.quantity, 0);
      const shippingCents = params.selectedShipping?.amountCents ?? 0;
      const tax = taxSnapshot(params.selectedTax);
      const totalCents = totalWithTax(subtotalCents, shippingCents, tax);

      const breakdown: Record<string, { currency_code: string; value: string }> = {
        item_total: money(subtotalCents),
      };
      if (shippingCents > 0) breakdown.shipping = money(shippingCents);
      // Inclusive tax is already in the line amounts; adding tax_total here would
      // double-charge and break PayPal's breakdown sum check (B0 verified).
      if (!tax.taxInclusive && tax.taxCents > 0) breakdown.tax_total = money(tax.taxCents);

      const publicId = params.metadata?.public_id ?? crypto.randomUUID();
      // Brand name comes from runtime settings (falling back to the storefront host)
      // because CreateCheckoutParams carries no store identity.
      let storeName: string | null = null;
      try {
        storeName = await getSetting(opts.db, 'store_name');
      } catch {
        storeName = null;
      }
      const brandName = (storeName || new URL(params.successUrl).hostname || 'Store').slice(0, 127);

      const items = params.lineItems.map((l) => ({
        name: l.name.slice(0, 127),
        quantity: String(l.quantity),
        unit_amount: money(l.amountCents),
      }));

      const res = await call('/v2/checkout/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'PayPal-Request-Id': publicId,
        },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [
            {
              custom_id: publicId,
              invoice_id: publicId,
              amount: { ...money(totalCents), breakdown },
              items,
            },
          ],
          application_context: {
            brand_name: brandName,
            shipping_preference: 'NO_SHIPPING',
            user_action: 'PAY_NOW',
            return_url: params.successUrl,
            cancel_url: params.cancelUrl,
            locale: (params.locale && PAYPAL_LOCALES[params.locale]) || PAYPAL_LOCALES.en,
          },
        }),
      });

      if (!res.ok) {
        throw new Error(`PayPal order creation failed: HTTP ${res.status} ${await res.text()}`);
      }
      const order = (await res.json()) as { id?: string; links?: PayPalLink[] };
      if (!order.id) throw new Error('PayPal order creation returned no order id');
      const url = approvalUrl(order.links);
      if (!url) throw new Error('PayPal order creation returned no approve link');

      // Persist the server-side cart snapshot before handing the buyer to PayPal;
      // B3 settles from this row on APPROVED / CAPTURE.COMPLETED / reconciliation.
      // For a digital-only cart there is no selectedShipping email, so B3 must
      // fall back to the capture's payer.email_address when sending the receipt.
      await createPendingPayment(opts.db, {
        publicId,
        paymentHash: order.id,
        backend: 'paypal',
        bolt11: null,
        amountSat: null,
        amountTotalCents: totalCents,
        currency,
        email: params.selectedShipping?.email ?? null,
        itemsJson: params.orderItemsJson ?? null,
        shippingCents,
        taxCents: tax.taxCents,
        taxRateBps: tax.taxRateBps,
        taxInclusive: tax.taxInclusive,
        shippingLabel: params.selectedShipping?.label ?? null,
        shippingWeightGrams: params.selectedShipping?.weightGrams ?? null,
        deliveryMethod: params.selectedShipping?.deliveryMethod ?? null,
        shipAddressJson: params.selectedShipping
          ? JSON.stringify(params.selectedShipping.address)
          : null,
        reservationId: params.metadata?.reservation_id ?? null,
        expiresAt: null,
      });

      return { url };
    },

    async verifyWebhook(_payload: string, _headers: Headers): Promise<WebhookResult> {
      throw new PayPalWebhookError('transient', 'PayPal webhook verification lands in B3.');
    },

    async refund(orderId: string): Promise<void> {
      const orderRes = await call(`/v2/checkout/orders/${encodeURIComponent(orderId)}`);
      if (!orderRes.ok) {
        throw new Error(`PayPal order lookup for refund failed: HTTP ${orderRes.status}`);
      }
      const order = await orderRes.json();
      const captureId = captureIdFromOrder(order);
      if (!captureId) {
        throw new Error(`PayPal order ${orderId} has no refundable capture`);
      }

      // B0 verified: omitting amount refunds the remaining balance (a partially
      // refunded capture is never over-refunded).
      const refundRes = await call(`/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!refundRes.ok) {
        throw new Error(`PayPal refund failed: HTTP ${refundRes.status} ${await refundRes.text()}`);
      }
      const refund = (await refundRes.json().catch(() => null)) as { status?: string } | null;
      if (refund?.status && refund.status !== 'COMPLETED') {
        throw new Error(`PayPal refund ${captureId} is ${refund.status}; sync later`);
      }
    },

    async findSessionIdForPayment(captureId: string): Promise<string | null> {
      const res = await call(`/v2/payments/captures/${encodeURIComponent(captureId)}`);
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`PayPal capture lookup failed: HTTP ${res.status}`);
      }
      const capture = (await res.json()) as any;
      const orderId = capture?.supplementary_data?.related_ids?.order_id;
      if (typeof orderId === 'string' && orderId) return orderId;

      const upLink = (capture?.links as PayPalLink[] | undefined)?.find(
        (l) => l.rel === 'up' && typeof l.href === 'string',
      );
      return orderIdFromCaptureUrl(upLink?.href);
    },
  };
}
