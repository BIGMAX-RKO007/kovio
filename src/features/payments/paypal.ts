/**
 * PayPal adapter: base-URL selection, OAuth token probe, typed webhook error,
 * Orders v2 + Payments v2 runtime provider, webhook verification / settlement
 * (B3) and the shared API client used by reconciliation.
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
import { createPendingPayment, getPendingByHash, type PendingPayment } from './lightning/pending';
import { pendingToPaidOrder } from './lightning/pending';
import type { PaidOrderInput } from '../orders/db';
import { openRefundReview } from '../refunds/db.ts';
import { getSetting } from '../settings/db';
import { taxSnapshot, totalWithTax } from './tax';
import {
  PayPalWebhookError,
  captureFromOrder,
  captureIdFromRefund,
  cumulativeRefundFromOrder,
  isCaptureFullyRefundedError,
  isOrderAlreadyCapturedError,
  isTransientPayPalStatus,
  lastPathSegment,
  orderIdFromResource,
  parsePayPalEvent,
  payPalMoneyToCents,
  relHref,
  type PayPalEvent,
  type PayPalLink,
} from './paypal/webhook';

export { PayPalWebhookError, type PayPalWebhookErrorKind } from './paypal/webhook';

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
  let basic: string;
  try {
    // btoa throws on non-Latin1 input (e.g. a paste that picked up fullwidth or
    // CJK characters) — that must be a validation failure, not a 500.
    basic = btoa(`${params.clientId}:${params.clientSecret}`);
  } catch {
    return { ok: false, reason: 'PayPal credentials contain invalid characters — re-copy the Client ID and Secret key values only.' };
  }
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

  let basic: string;
  try {
    basic = btoa(`${deps.clientId}:${deps.clientSecret}`);
  } catch {
    throw new PayPalApiError('PayPal credentials contain invalid characters; re-save them in Admin → Settings.');
  }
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

function approvalUrl(links: PayPalLink[] | undefined): string | null {
  return relHref(links, 'approve') ?? relHref(links, 'payer-action');
}

function refundableCaptureId(order: any): string | null {
  const capture = captureFromOrder(order);
  return capture?.id && (capture.status === 'COMPLETED' || capture.status === 'PARTIALLY_REFUNDED')
    ? capture.id
    : null;
}

/** Thin typed wrapper over the PayPal REST API, shared by provider + reconciliation. */
export interface PayPalApiClient {
  readonly webhookId: string;
  getOrder(orderId: string): Promise<Response>;
  createOrder(body: unknown, requestId: string): Promise<Response>;
  captureOrder(orderId: string, requestId: string): Promise<Response>;
  getCapture(captureId: string): Promise<Response>;
  refundCapture(captureId: string): Promise<Response>;
  verifyWebhookSignature(headers: Headers, event: PayPalEvent): Promise<Response>;
}

export interface PayPalApiClientOptions {
  clientId: string;
  clientSecret: string;
  webhookId: string;
  mode: PayPalMode;
  /** Unit-test injection only. */
  fetchImpl?: typeof fetch;
  /** Sandbox-only API base override (live ignores it). */
  baseUrlOverride?: string | null;
}

export function createPayPalApiClient(opts: PayPalApiClientOptions): PayPalApiClient {
  const base = paypalApiBaseUrl(opts.mode, opts.baseUrlOverride);
  const oauth: PayPalOAuthDeps = {
    base,
    mode: opts.mode,
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    fetchImpl: opts.fetchImpl ?? ((input, init) => fetch(input, init)),
  };
  const call = (path: string, init?: RequestInit) => paypalApi({ ...oauth, path, init });
  const enc = (id: string) => encodeURIComponent(id);

  return {
    webhookId: opts.webhookId,
    getOrder: (orderId) => call(`/v2/checkout/orders/${enc(orderId)}`),
    createOrder: (body, requestId) =>
      call('/v2/checkout/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'PayPal-Request-Id': requestId },
        body: JSON.stringify(body),
      }),
    captureOrder: (orderId, requestId) =>
      call(`/v2/checkout/orders/${enc(orderId)}/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'PayPal-Request-Id': requestId },
        body: '{}',
      }),
    getCapture: (captureId) => call(`/v2/payments/captures/${enc(captureId)}`),
    refundCapture: (captureId) =>
      call(`/v2/payments/captures/${enc(captureId)}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}', // B0: omits amount → refunds remaining balance, never over-refunds
      }),
    verifyWebhookSignature: (headers, event) =>
      call('/v1/notifications/verify-webhook-signature', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          auth_algo: headers.get('paypal-auth-algo'),
          cert_url: headers.get('paypal-cert-url'),
          transmission_id: headers.get('paypal-transmission-id'),
          transmission_sig: headers.get('paypal-transmission-sig'),
          transmission_time: headers.get('paypal-transmission-time'),
          webhook_id: opts.webhookId,
          webhook_event: event,
        }),
      }),
  };
}

/**
 * The single settlement gate for all three PayPal paths (APPROVED capture,
 * CAPTURE.COMPLETED webhook, cron/status reconciliation). Validates amount and
 * currency against the pending snapshot before an order can be written, and
 * carries the payer email fallback for digital-only orders.
 */
export async function settlePayPalPending(
  pending: PendingPayment,
  captureId: string,
  capturedAmountCents: number,
  currency: string,
  fallbackEmail?: string | null,
): Promise<{ order: PaidOrderInput; settlePendingPaymentId: string } | null> {
  if (pending.backend !== 'paypal') {
    throw new PayPalWebhookError('transient', `Pending payment ${pending.payment_hash} is not PayPal.`);
  }
  if (pending.currency.toUpperCase() !== currency.toUpperCase() || pending.amount_total_cents !== capturedAmountCents) {
    console.error(
      JSON.stringify({
        event: 'paypal_capture_mismatch',
        order_id: pending.payment_hash,
        expected_cents: pending.amount_total_cents,
        expected_currency: pending.currency,
        captured_cents: capturedAmountCents,
        captured_currency: currency,
        capture_id: captureId,
      }),
    );
    // Money arrived, but it does not match the server-side snapshot. Never write
    // an order from contradictory amounts, and never ask PayPal to keep retrying
    // a permanent mismatch: callers protect the reservation and answer 200.
    return null;
  }
  const order = pendingToPaidOrder(pending);
  return {
    order: {
      ...order,
      email: order.email ?? fallbackEmail ?? null,
      providerPaymentId: captureId,
    },
    settlePendingPaymentId: pending.payment_hash,
  };
}

/** Settle a verified capture, or hold its reservation for manual reconciliation. */
async function settlePayPalWebhookResult(
  type: string,
  pending: PendingPayment,
  captureId: string,
  capturedAmountCents: number,
  currency: string,
  fallbackEmail?: string | null,
): Promise<WebhookResult> {
  const settled = await settlePayPalPending(
    pending,
    captureId,
    capturedAmountCents,
    currency,
    fallbackEmail,
  );
  return settled
    ? { ...settled, type }
    : { type, pendingReservationId: pending.public_id };
}

const VERIFY_HEADERS = [
  'paypal-transmission-id',
  'paypal-transmission-sig',
  'paypal-transmission-time',
  'paypal-cert-url',
  'paypal-auth-algo',
] as const;

/** Verify the remote PayPal signature; SUCCESS / FAILURE / transient are distinct. */
async function verifyPayPalWebhookSignature(
  api: PayPalApiClient,
  headers: Headers,
  event: PayPalEvent,
): Promise<void> {
  for (const name of VERIFY_HEADERS) {
    if (!headers.get(name)) {
      throw new PayPalWebhookError('signature', `Missing PayPal webhook header ${name}.`);
    }
  }
  let res: Response;
  try {
    res = await api.verifyWebhookSignature(headers, event);
  } catch (err) {
    throw new PayPalWebhookError('transient', `PayPal verify API unreachable: ${(err as Error).message}`);
  }
  if (isTransientPayPalStatus(res.status)) {
    throw new PayPalWebhookError('transient', `PayPal verify API returned HTTP ${res.status}.`);
  }
  const body = (await res.json().catch(() => null)) as { verification_status?: string } | null;
  if (!res.ok) {
    // e.g. 400 INVALID_REQUEST from a malformed webhook_id — config error, no retry.
    throw new PayPalWebhookError('signature', `PayPal verify API rejected the request (HTTP ${res.status}).`);
  }
  if (body?.verification_status !== 'SUCCESS') {
    if (body?.verification_status === 'FAILURE') {
      throw new PayPalWebhookError('signature', 'PayPal webhook signature verification FAILED.');
    }
    throw new PayPalWebhookError('transient', 'PayPal webhook verification returned an unexpected status.');
  }
}

async function getPayPalPendingForOrder(db: D1Database, orderId: string | null): Promise<PendingPayment | null> {
  if (!orderId) return null;
  return getPendingByHash(db, orderId);
}

/** Look up a pending row by order id resolved from a capture/refund resource. */
async function pendingFromResource(db: D1Database, resource: any): Promise<PendingPayment | null> {
  return getPayPalPendingForOrder(db, orderIdFromResource(resource));
}

/** Capture an APPROVED PayPal order (idempotent via PayPal-Request-Id = order id). */
async function captureApprovedOrder(
  api: PayPalApiClient,
  orderId: string,
  pending: PendingPayment,
  emailFallback?: string | null,
): Promise<WebhookResult> {
  let res: Response;
  try {
    res = await api.captureOrder(orderId, orderId);
  } catch (err) {
    // Capture may have reached PayPal before the network error; let PayPal retry.
    throw new PayPalWebhookError('transient', `PayPal capture failed: ${(err as Error).message}`);
  }
  const body = (await res.json().catch(() => null)) as any;
  if (isOrderAlreadyCapturedError(res.status, body)) {
    // Out-of-order APPROVED after CAPTURE.COMPLETED: read the order to confirm the
    // capture state instead of double-charging.
    const orderRes = await api.getOrder(orderId);
    if (!orderRes.ok) {
      throw new PayPalWebhookError('transient', `Could not re-read PayPal order ${orderId} after already-captured.`);
    }
    const order = await orderRes.json();
    const capture = captureFromOrder(order);
    if (capture?.status === 'COMPLETED' || capture?.status === 'PARTIALLY_REFUNDED') {
      const money = payPalMoneyToCents(capture.amount);
      if (!money) throw new PayPalWebhookError('transient', 'Captured PayPal amount missing.');
      return settlePayPalWebhookResult(
        'CHECKOUT.ORDER.APPROVED',
        pending,
        capture.id,
        money.cents,
        money.currency,
        emailFallback,
      );
    }
    return { type: 'CHECKOUT.ORDER.APPROVED', pendingReservationId: pending.public_id };
  }
  if (isTransientPayPalStatus(res.status)) {
    throw new PayPalWebhookError('transient', `PayPal capture returned HTTP ${res.status}; retry.`);
  }
  if (!res.ok) {
    // Permanent refusal (card declined / denied): release the hold, never retry forever.
    console.error(JSON.stringify({ event: 'paypal_capture_rejected', order_id: orderId, status: res.status, body }));
    return { type: 'CHECKOUT.ORDER.APPROVED', releaseReservationId: pending.public_id };
  }
  // Capture returns an Order; its id is not the capture id used for refunds.
  const capture = captureFromOrder(body) ?? (body?.amount && typeof body.id === 'string' ? body : null);
  const status = capture?.status ?? body?.status;
  const captureMoney = payPalMoneyToCents(capture?.amount);
  if (!captureMoney) {
    throw new PayPalWebhookError('transient', 'PayPal capture response has no amount.');
  }
  if (status === 'COMPLETED' || status === 'PARTIALLY_REFUNDED') {
    if (!capture || typeof capture.id !== 'string') {
      throw new PayPalWebhookError('transient', 'PayPal capture response has no capture object.');
    }
    return settlePayPalWebhookResult(
      'CHECKOUT.ORDER.APPROVED',
      pending,
      capture.id,
      captureMoney.cents,
      captureMoney.currency,
      emailFallback,
    );
  }
  if (status === 'PENDING') {
    return { type: 'CHECKOUT.ORDER.APPROVED', pendingReservationId: pending.public_id };
  }
  return { type: 'CHECKOUT.ORDER.APPROVED', releaseReservationId: pending.public_id };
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
  const api = createPayPalApiClient(opts);

  const refundWithStatus = async (orderId: string): Promise<{ status: string; refundId?: string | null }> => {
    const orderRes = await api.getOrder(orderId);
    if (!orderRes.ok) {
      throw new Error(`PayPal order lookup for refund failed: HTTP ${orderRes.status}`);
    }
    const captureId = refundableCaptureId(await orderRes.json());
    if (!captureId) {
      throw new Error(`PayPal order ${orderId} has no refundable capture`);
    }
    const refundRes = await api.refundCapture(captureId);
    const body = (await refundRes.json().catch(() => null)) as { id?: string; status?: string } | null;
    if (!refundRes.ok) {
      if (isCaptureFullyRefundedError(refundRes.status, body)) {
        throw new Error(`PayPal capture ${captureId} is already fully refunded.`);
      }
      throw new Error(`PayPal refund failed: HTTP ${refundRes.status} ${await refundRes.text()}`);
    }
    const status = body?.status ?? 'PENDING';
    if (status === 'FAILED' || status === 'CANCELLED') {
      // Let the admin catch mark its claim failed; a later retry may reuse it.
      throw new Error(`PayPal refund ${captureId} is ${status}.`);
    }
    // An empty/non-status success response is not proof that money settled.
    return { status, refundId: body?.id ?? null };
  };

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

      const res = await api.createOrder(
        {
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
        },
        publicId,
      );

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

    async verifyWebhook(payload: string, headers: Headers): Promise<WebhookResult> {
      const event = parsePayPalEvent(payload);
      await verifyPayPalWebhookSignature(api, headers, event);
      const resource = event.resource ?? {};
      const type = event.event_type;

      if (type === 'CHECKOUT.ORDER.APPROVED') {
        const orderId = typeof resource.id === 'string' ? resource.id : orderIdFromResource(resource);
        if (!orderId) {
          throw new PayPalWebhookError('transient', 'APPROVED event has no PayPal order id.');
        }
        // Never capture without a local snapshot — capture is irreversible.
        const pending = await getPayPalPendingForOrder(opts.db, orderId);
        if (!pending) {
          console.error(JSON.stringify({ event: 'paypal_missing_snapshot', order_id: orderId, event_id: event.id }));
          throw new PayPalWebhookError('transient', `Missing PayPal pending snapshot for ${orderId}; refusing to capture.`);
        }
        const result = await captureApprovedOrder(
          api,
          orderId,
          pending,
          resource.payer?.email_address ?? null,
        );
        return { ...result, type };
      }

      if (type === 'PAYMENT.CAPTURE.COMPLETED') {
        if (typeof resource.id !== 'string' || !resource.id) {
          throw new PayPalWebhookError('transient', 'CAPTURE.COMPLETED event has no capture id.');
        }
        const orderId = orderIdFromResource(resource);
        const pending = await getPayPalPendingForOrder(opts.db, orderId);
        if (!pending) {
          console.error(JSON.stringify({ event: 'paypal_missing_snapshot', order_id: orderId, event_id: event.id }));
          throw new PayPalWebhookError('transient', `Missing PayPal pending snapshot for capture event ${event.id}.`);
        }
        const money = payPalMoneyToCents(resource.amount);
        if (!money) {
          throw new PayPalWebhookError('transient', 'CAPTURE.COMPLETED event has no amount.');
        }
        // Digital-only carts have no selectedShipping email; the capture does not
        // carry payer.email_address in B0 fixtures, so read the capture once.
        let fallbackEmail: string | null = null;
        if (!pending.email && resource.id) {
          const captureRes = await api.getCapture(resource.id);
          if (captureRes.ok) {
            fallbackEmail = ((await captureRes.json()) as any)?.payer?.email_address ?? null;
          }
        }
        return settlePayPalWebhookResult(
          type,
          pending,
          resource.id,
          money.cents,
          money.currency,
          fallbackEmail,
        );
      }

      if (type === 'PAYMENT.CAPTURE.PENDING') {
        const pending = await pendingFromResource(opts.db, resource);
        return { type, ...(pending ? { pendingReservationId: pending.public_id } : {}) };
      }

      if (
        type === 'PAYMENT.CAPTURE.DENIED' ||
        type === 'PAYMENT.CAPTURE.DECLINED' ||
        type === 'CHECKOUT.PAYMENT-APPROVAL.REVERSED'
      ) {
        const pending = await pendingFromResource(opts.db, resource);
        return { type, ...(pending ? { releaseReservationId: pending.public_id } : {}) };
      }

      if (type === 'PAYMENT.CAPTURE.REFUNDED') {
        const captureId = captureIdFromRefund(resource);
        if (!captureId) {
          throw new PayPalWebhookError('transient', 'REFUNDED event has no capture id in links[rel=up].');
        }
        // B0: seller_payable_breakdown.total_refunded_amount is the ABSOLUTE
        // cumulative total, and consecutive refund events may both carry the
        // final value — never use resource.amount (single-refund delta) as total.
        const cumulative = payPalMoneyToCents(
          resource.seller_payable_breakdown?.total_refunded_amount,
        );
        if (!cumulative) {
          // Fallback: GET order → sum purchase_units[].payments.refunds[].amount
          // (B0 confirmed reliable; GET capture does NOT include refunds).
          const orderId = resource.supplementary_data?.related_ids?.order_id
            ?? (await (async () => {
              const captureRes = await api.getCapture(captureId);
              return captureRes.ok ? orderIdFromResource(await captureRes.json()) : null;
            })());
          if (!orderId) {
            throw new PayPalWebhookError('transient', 'REFUNDED event has no total_refunded_amount or order id.');
          }
          const orderRes = await api.getOrder(orderId);
          if (!orderRes.ok) {
            throw new PayPalWebhookError('transient', `Could not read PayPal order ${orderId} for refund total.`);
          }
          const summed = cumulativeRefundFromOrder(await orderRes.json());
          if (!summed) {
            throw new PayPalWebhookError('transient', 'No refunds on PayPal order for cumulative total.');
          }
          return {
            type,
            refundSync: {
              eventId: event.id,
              providerPaymentId: captureId,
              cumulativeRefundedCents: summed.cents,
              currency: summed.currency,
            },
          };
        }
        return {
          type,
          refundSync: {
            eventId: event.id,
            providerPaymentId: captureId,
            cumulativeRefundedCents: cumulative.cents,
            currency: cumulative.currency,
          },
        };
      }

      if (type === 'PAYMENT.CAPTURE.REVERSED') {
        // v1: no automatic accounting change, but a searchable review signal
        // (structured log + refund_review_reason when we can correlate the order).
        const captureId = resource.id ?? null;
        const orderId = orderIdFromResource(resource);
        console.error(
          JSON.stringify({
            event: 'paypal_capture_reversed',
            event_id: event.id,
            capture_id: captureId,
            order_id: orderId,
            amount: resource.amount ?? null,
          }),
        );
        if (captureId) {
          const order = await opts.db
            .prepare('SELECT id FROM orders WHERE provider_payment_id = ?')
            .bind(captureId)
            .first<{ id: number }>();
          if (order) await openRefundReview(opts.db, order.id, 'paypal_capture_reversed');
        }
        return { type };
      }

      return { type };
    },

    refundWithStatus,

    async refund(orderId: string): Promise<void> {
      const outcome = await refundWithStatus(orderId);
      if (outcome.status && outcome.status !== 'COMPLETED') {
        throw new Error(`PayPal refund is ${outcome.status}; sync later`);
      }
    },

    async findSessionIdForPayment(captureId: string): Promise<string | null> {
      const res = await api.getCapture(captureId);
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`PayPal capture lookup failed: HTTP ${res.status}`);
      }
      const capture = (await res.json()) as any;
      return orderIdFromResource(capture) ?? lastPathSegment(relHref(capture?.links, 'up'));
    },
  };
}
