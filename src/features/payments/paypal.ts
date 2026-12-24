/**
 * PayPal adapter foundation: base-URL selection, OAuth token probe and the typed
 * webhook error shared with the webhook route. The checkout/refund/webhook
 * implementation is added in B2/B3.
 */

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
  const fetchImpl = params.fetchImpl ?? fetch;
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
