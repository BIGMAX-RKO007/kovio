import { env } from 'cloudflare:workers';
import type { D1Database } from '@cloudflare/workers-types';
import { getSecret } from '../../secrets/store';
import { getSetting, getStoreSettings } from '../../settings/db';
import { RESERVATION_EXPIRY_GRACE_SECONDS } from '../provider';
import {
  getPendingByPublicId,
  type PendingPayment,
} from '../lightning/pending';
import {
  getSettlementReservation,
  markInventoryReservationPaymentPending,
  markInventoryReservationTerminal,
} from '../../orders/reservations';
import { recordPaidWebhookOrder } from '../../orders/recordWebhook';
import { purgeStockProductCache } from '../../cache/purge';
import {
  PAYPAL_CHECKOUT_TTL_SECONDS,
  createPayPalApiClient,
  settlePayPalPending,
  type PayPalApiClient,
  type PayPalMode,
} from '../paypal.ts';
import {
  captureFromOrder,
  isOrderAlreadyCapturedError,
  isTransientPayPalStatus,
  payPalMoneyToCents,
} from './webhook';

const RECENT_RECOVERY_AGE_SECONDS = 120;

function ageSeconds(createdAt: string, nowMs: number): number {
  const parsed = Date.parse(`${createdAt.replace(' ', 'T').replace(/Z$/, '')}Z`);
  return Number.isFinite(parsed) ? (nowMs - parsed) / 1000 : 0;
}

function nowSql(nowMs: number): string {
  return new Date(nowMs).toISOString().replace('T', ' ').slice(0, 19);
}

/** Build the runtime API client from the encrypted D1 vault; null if unconfigured. */
export async function loadPayPalApiClient(): Promise<PayPalApiClient | null> {
  const [clientId, clientSecret, webhookId, settings] = await Promise.all([
    getSecret(env.DB, 'paypal_client_id'),
    getSecret(env.DB, 'paypal_client_secret'),
    getSecret(env.DB, 'paypal_webhook_id'),
    getStoreSettings(env.DB),
  ]);
  // Reconciliation and refunds need only API credentials. The webhook id is
  // used exclusively for signature verification, which createPayPalProvider
  // still gates on all three secrets.
  if (!clientId || !clientSecret) return null;
  return createPayPalApiClient({
    clientId,
    clientSecret,
    webhookId: webhookId ?? '',
    mode: settings.paypalMode as PayPalMode,
    baseUrlOverride: settings.paypalApiBaseUrl,
  });
}

async function reconcileOrigin(db: D1Database): Promise<string> {
  return (await getSetting(db, 'store_url')) ?? env.CANONICAL_ORIGIN ?? '';
}

async function markPendingExpired(db: D1Database, pending: PendingPayment): Promise<void> {
  await db
    .prepare("UPDATE pending_payments SET status = 'expired' WHERE payment_hash = ? AND status = 'pending'")
    .bind(pending.payment_hash)
    .run();
}

async function releasePending(db: D1Database, pending: PendingPayment): Promise<void> {
  await markInventoryReservationTerminal(db, pending.public_id, 'expired', purgeStockProductCache);
  await markPendingExpired(db, pending);
}

async function protectPending(db: D1Database, pending: PendingPayment): Promise<void> {
  await markInventoryReservationPaymentPending(db, pending.public_id);
}

async function settleCaptured(
  db: D1Database,
  pending: PendingPayment,
  capture: any,
  order: any,
  origin: string,
): Promise<boolean> {
  const money = payPalMoneyToCents(capture?.amount);
  if (!money || typeof capture?.id !== 'string') {
    throw new Error(`PayPal capture missing amount/id for ${pending.payment_hash}`);
  }
  const settled = await settlePayPalPending(
    pending,
    capture.id,
    money.cents,
    money.currency,
    order?.payer?.email_address ?? capture?.payer?.email_address ?? null,
  );
  if (!settled) {
    // A captured amount/currency mismatch is permanent. Keep the stock hold and
    // the pending row for manual review instead of throwing on every sweep.
    await protectPending(db, pending);
    return false;
  }
  await recordPaidWebhookOrder(
    { type: 'paypal.reconcile', ...settled },
    origin,
    'paypal',
    await getStoreSettings(db),
  );
  return true;
}

/**
 * One pending PayPal row, both reconciliation tiers:
 *  - recent recovery (>=120s): settle COMPLETED captures, retry APPROVED captures,
 *    protect PENDING captures; leave CREATED/SAVED/PAYER_ACTION_REQUIRED alone.
 *  - expiry release: once the local reservation has expired, release abandoned
 *    orders (CREATED/SAVED/PAYER_ACTION_REQUIRED/missing); never release a PENDING
 *    capture (eCheck can clear days later).
 * Returns true when the row reached a terminal state (settled or expired).
 */
export async function reconcileOnePayPalPending(
  db: D1Database,
  api: PayPalApiClient,
  pending: PendingPayment,
  opts: { nowMs?: number; origin?: string; immediateCheck?: boolean } = {},
): Promise<boolean> {
  const nowMs = opts.nowMs ?? Date.now();
  const age = ageSeconds(pending.created_at, nowMs);
  const recent = opts.immediateCheck || age >= RECENT_RECOVERY_AGE_SECONDS;
  if (!recent) return false;

  const reservation = await getSettlementReservation(db, pending.public_id);
  const expiryRow = reservation
    ? await db
        .prepare('SELECT expires_at FROM checkout_reservations WHERE public_id = ?')
        .bind(pending.public_id)
        .first<{ expires_at: string }>()
    : null;
  const expired = expiryRow?.expires_at
    ? expiryRow.expires_at <= nowSql(nowMs)
    : age >= PAYPAL_CHECKOUT_TTL_SECONDS + RESERVATION_EXPIRY_GRACE_SECONDS;
  const origin = opts.origin ?? (await reconcileOrigin(db));
  let res: Response;
  try {
    res = await api.getOrder(pending.payment_hash);
  } catch {
    return false; // transient outage — next cron pass retries
  }
  if (isTransientPayPalStatus(res.status)) return false;

  let order: any = null;
  if (res.ok) {
    try {
      order = await res.json();
    } catch {
      return false;
    }
  }
  if (res.status === 404) {
    if (expired) await releasePending(db, pending);
    return expired;
  }
  if (!res.ok) return false;

  const capture = captureFromOrder(order);
  const captureStatus = capture?.status;
  if (captureStatus === 'COMPLETED' || captureStatus === 'PARTIALLY_REFUNDED') {
    return settleCaptured(db, pending, capture, order, origin);
  }
  if (captureStatus === 'PENDING') {
    await protectPending(db, pending);
    return false;
  }
  if (captureStatus === 'DENIED' || captureStatus === 'DECLINED') {
    await releasePending(db, pending);
    return true;
  }

  // No capture yet: APPROVED means the buyer approved but our capture webhook
  // may have been lost — attempt capture server-side (idempotent via request id).
  if (order?.status === 'APPROVED') {
    let captureRes: Response;
    try {
      captureRes = await api.captureOrder(pending.payment_hash, pending.payment_hash);
    } catch {
      return false;
    }
    const body = (await captureRes.json().catch(() => null)) as any;
    if (isOrderAlreadyCapturedError(captureRes.status, body)) {
      const reread = await api.getOrder(pending.payment_hash);
      if (!reread.ok) return false;
      const rereadOrder = await reread.json();
      const already = captureFromOrder(rereadOrder);
      if (already?.status === 'COMPLETED' || already?.status === 'PARTIALLY_REFUNDED') {
        return settleCaptured(db, pending, already, rereadOrder, origin);
      }
      if (already?.status === 'PENDING') await protectPending(db, pending);
      return false;
    }
    if (isTransientPayPalStatus(captureRes.status)) return false;
    if (captureRes.ok && body) {
      // Capture returns an Order; the actual capture is nested in purchase_units.
      const captured = captureFromOrder(body) ?? (body?.amount && typeof body.id === 'string' ? body : null);
      const status = captured?.status ?? body?.status;
      if (status === 'COMPLETED' || status === 'PARTIALLY_REFUNDED') {
        if (!captured) return false;
        return settleCaptured(db, pending, captured, order, origin);
      }
      if (status === 'PENDING') {
        await protectPending(db, pending);
        return false;
      }
    }
    // Permanent capture refusal: release the hold.
    await releasePending(db, pending);
    return true;
  }

  // CREATED / SAVED / PAYER_ACTION_REQUIRED — buyer may still be on PayPal.
  if (expired) {
    await releasePending(db, pending);
    return true;
  }
  return false;
}

/** Bounded sweep of all pending PayPal payments (cron channel). */
export async function reconcilePayPalPending(
  db: D1Database,
  api: PayPalApiClient,
  opts: { limit?: number; nowMs?: number } = {},
): Promise<void> {
  const { results } = await db
    .prepare(
      "SELECT * FROM pending_payments WHERE backend = 'paypal' AND status = 'pending' ORDER BY created_at ASC LIMIT ?",
    )
    .bind(opts.limit ?? 50)
    .all<PendingPayment>();
  const origin = await reconcileOrigin(db);
  for (const pending of results ?? []) {
    try {
      await reconcileOnePayPalPending(db, api, pending, { nowMs: opts.nowMs, origin });
    } catch (err) {
      // One bad row must never abort the whole sweep.
      console.error(
        JSON.stringify({ event: 'paypal_reconcile_row_failed', order_id: pending.payment_hash, message: (err as Error).message }),
      );
    }
  }
}

/**
 * Synchronous order-page/status channel: when a returning buyer's order has not
 * landed yet, try to settle its PayPal pending row once before showing
 * "confirming". Only acts when PayPal credentials are configured.
 */
export async function syncPayPalPendingByPublicId(
  publicId: string,
  origin?: string,
): Promise<void> {
  const pending = await getPendingByPublicId(env.DB, publicId);
  if (!pending || pending.backend !== 'paypal' || pending.status !== 'pending') return;
  const api = await loadPayPalApiClient();
  if (!api) return;
  await reconcileOnePayPalPending(env.DB, api, pending, {
    origin: origin || (await reconcileOrigin(env.DB)),
    immediateCheck: true,
  });
}
