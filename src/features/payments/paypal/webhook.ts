import { minorUnitsPerMajor } from '../../../money';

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

export interface PayPalLink {
  rel: string;
  href: string;
}

export interface PayPalEvent {
  id: string;
  event_type: string;
  resource: any;
  [key: string]: unknown;
}

/** Parse an event body; an unparseable body is a signature-class failure. */
export function parsePayPalEvent(payload: string): PayPalEvent {
  let parsed: any;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new PayPalWebhookError('signature', 'PayPal webhook payload is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.event_type !== 'string') {
    throw new PayPalWebhookError('signature', 'PayPal webhook payload has no event_type.');
  }
  return parsed as PayPalEvent;
}

/**
 * Decimal string → integer minor units, assembled from integer parts (no float
 * multiplication). PayPal sends amounts as strings, e.g. "100.00" USD / "1500" JPY.
 */
export function parsePayPalAmount(
  value: string | number | null | undefined,
  currency: string,
): number {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new PayPalWebhookError('transient', 'PayPal amount is missing.');
  }
  const raw = String(value).trim();
  const scale = minorUnitsPerMajor(currency);
  const decimals = String(scale).length - 1;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    throw new PayPalWebhookError('transient', `Invalid PayPal amount "${raw}".`);
  }
  const [, sign, whole, frac = ''] = match;
  if (frac.length > decimals) {
    throw new PayPalWebhookError('transient', `PayPal amount "${raw}" has too many decimals for ${currency}.`);
  }
  const padded = frac.padEnd(decimals, '0');
  const minor = Number(whole) * scale + (decimals > 0 ? Number(padded) : 0);
  if (!Number.isSafeInteger(minor)) {
    throw new PayPalWebhookError('transient', `PayPal amount "${raw}" is out of range.`);
  }
  return sign === '-' ? -minor : minor;
}

/** PayPal money object `{ currency_code, value }` → integer minor units. */
export function payPalMoneyToCents(
  money: { currency_code?: string; value?: string } | null | undefined,
): { cents: number; currency: string } | null {
  if (!money || typeof money.value !== 'string' || typeof money.currency_code !== 'string') {
    return null;
  }
  return {
    cents: parsePayPalAmount(money.value, money.currency_code),
    currency: money.currency_code.toUpperCase(),
  };
}

export function relHref(links: PayPalLink[] | undefined, rel: string): string | null {
  const link = links?.find((l) => l?.rel === rel && typeof l.href === 'string');
  return link?.href ?? null;
}

export function lastPathSegment(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const path = new URL(url).pathname;
    return path.split('/').filter(Boolean).pop() || null;
  } catch {
    return null;
  }
}

/** Resolve the PayPal order id from a capture/refund object or event resource. */
export function orderIdFromResource(resource: any): string | null {
  return (
    resource?.supplementary_data?.related_ids?.order_id ??
    lastPathSegment(relHref(resource?.links, 'up')) ??
    lastPathSegment(relHref(resource?.links, 'self')) ??
    null
  );
}

/** Resolve the capture id from a refund event resource (B0: links[rel=up]). */
export function captureIdFromRefund(resource: any): string | null {
  return (
    lastPathSegment(relHref(resource?.links, 'up')) ??
    resource?.supplementary_data?.related_ids?.capture_id ??
    null
  );
}

/** Sum a PayPal order's recorded refunds (used when total_refunded_amount is absent). */
export function cumulativeRefundFromOrder(order: any): { cents: number; currency: string } | null {
  const units = order?.purchase_units;
  if (!Array.isArray(units)) return null;
  let total = 0;
  let currency: string | null = null;
  for (const unit of units) {
    const refunds = unit?.payments?.refunds;
    if (!Array.isArray(refunds)) continue;
    for (const refund of refunds) {
      const m = payPalMoneyToCents(refund?.amount);
      if (!m) continue;
      if (currency && currency !== m.currency) {
        throw new PayPalWebhookError('transient', 'Mixed currencies in PayPal order refunds.');
      }
      currency = m.currency;
      total += m.cents;
    }
  }
  return currency ? { cents: total, currency } : null;
}

/** First capture on a PayPal order (B0: purchase_units[0].payments.captures[]). */
export function captureFromOrder(order: any): any | null {
  const units = order?.purchase_units;
  if (!Array.isArray(units)) return null;
  for (const unit of units) {
    const captures = unit?.payments?.captures;
    if (Array.isArray(captures) && captures.length > 0) return captures[0];
  }
  return null;
}

export function isTransientPayPalStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function isOrderAlreadyCapturedError(status: number, body: any): boolean {
  if (status !== 422) return false;
  const issues = body?.details ?? body?.issues;
  if (!Array.isArray(issues)) return false;
  return issues.some(
    (issue: any) =>
      issue?.issue === 'ORDER_ALREADY_CAPTURED' ||
      issue?.error === 'ORDER_ALREADY_CAPTURED',
  );
}

export function isCaptureFullyRefundedError(status: number, body: any): boolean {
  if (status !== 422) return false;
  const issues = body?.details ?? body?.issues;
  if (!Array.isArray(issues)) return false;
  return issues.some((issue: any) => issue?.issue === 'CAPTURE_FULLY_REFUNDED');
}
