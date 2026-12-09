import type { D1Database } from '@cloudflare/workers-types';
import {
  NOTIFICATION_KINDS,
  claimNotification as claim,
  markNotificationSent as markSent,
  markNotificationSkipped as markSkipped,
  markNotificationFailed as markFailed,
  listUndeliveredKinds,
  isGuestLinkReissueKind,
  isRefundNotificationKind,
  reissueGeneration,
  refundNotificationGeneration,
  type NotificationKind,
} from './outboxStore';

export { NOTIFICATION_KINDS, type NotificationKind } from './outboxStore';
import { getConfig } from '../../config';
import { getSetting, setSetting, getStoreSettings, type StoreSettings } from '../settings/db';
import { getOrder, listOrderItemsWithImages } from '../orders/db';
import { listCustomerRefunds } from '../refunds/db';
import { getEmailProvider } from './index';
import {
  orderConfirmationEmail,
  orderNotificationEmail,
  orderShippedEmail,
  orderRefundedEmail,
} from './orderConfirmation';
import { digitalDeliveryEmail } from './digitalDelivery';
import { guestLinkReissueEmail } from './guestLinkReissue';
import { guestOrderUrl, getGuestAccess, sweepAbandonedGuestAccess } from '../orders/guestAccess.ts';
import { shouldSendCustomerOrderEmail } from './orderPolicy';

/**
 * Transactional-email outbox (see migration 0032). recordPaidOrder commits one
 * row per email in the same batch as the order; this module is everything that
 * happens to a row afterwards: claim → build → send → mark.
 *
 * Delivery is at-least-once by choice — a row is marked 'sent' only after the
 * send succeeds, so a crash in between can duplicate (Resend's idempotency key
 * absorbs that for 24h; the Cloudflare binding has no equivalent). The claim
 * is a conditional UPDATE, so the concurrent deliverers — settlement itself,
 * a webhook redelivery, the piggyback sweep — cannot double-send a live row.
 *
 * The state-machine SQL itself lives in outboxStore.ts, dependency-free so the
 * reservations integration script exercises it against a real D1.
 */

/** Rows younger than this are left to their own settlement's deliverer. */
const SWEEP_MIN_AGE_SECONDS = 120;
/** Stale rows recovered per sweep. Small on purpose: the sweep piggybacks on
 *  live settlements, and one slow backlog must not snowball into them. */
const SWEEP_BATCH = 3;

/**
 * Remember the origin this store is served from.
 *
 * The scheduled sweep has no request to read an origin off, but emails contain
 * customer-facing order links, so it cannot be guessed — a wrong one ships dead
 * links in real mail. Rather than add a deploy-time field (which this project
 * deliberately avoids: a free-form URL is exactly the typo a wizard would have
 * caught), the origin is learned from live traffic and reused by the cron.
 *
 * Written only when it actually changes, so the common case costs one read.
 */
export async function rememberStoreUrl(db: D1Database, origin: string): Promise<void> {
  if (!/^https?:\/\//.test(origin)) return;
  try {
    if ((await getSetting(db, 'store_url')) === origin) return;
    await setSetting(db, 'store_url', origin);
  } catch (err) {
    // Never let bookkeeping break a delivery.
    console.error('Recording store_url failed:', err);
  }
}

/**
 * Deliver whatever undelivered notifications an order still has. Safe to call
 * from anywhere, any number of times — the claim makes repeats no-ops. This is
 * what closes the old redelivery gap: a webhook retry that finds the order
 * already recorded calls this instead of returning with the emails unsent.
 */
export async function deliverOrderNotifications(
  db: D1Database,
  orderId: number,
  origin: string,
  settings?: StoreSettings,
): Promise<void> {
  // Settings resolve once per delivery pass, at send time — a store that
  // enabled email after the order was placed still gets the sends.
  const s = settings ?? (await getStoreSettings(db));
  // This call always has a real request origin behind it; the cron does not.
  await rememberStoreUrl(db, origin);
  let order: Awaited<ReturnType<typeof getOrder>> | undefined;
  let items: Awaited<ReturnType<typeof listOrderItemsWithImages>> | undefined;

  // The order's own undelivered rows, not the fixed kind list: reissue rows
  // carry versioned kinds (guest-link-reissue:<generation>) that a fixed list
  // could never enumerate, and refunds carry their own versioned family
  // (order-refunded:<generation>) for one-notice-per-applied-refund.
  const undelivered = await listUndeliveredKinds(db, orderId);
  const kinds = undelivered.filter(
    (k): k is NotificationKind =>
      (NOTIFICATION_KINDS as readonly string[]).includes(k) ||
      isGuestLinkReissueKind(k) ||
      isRefundNotificationKind(k),
  );

  for (const kind of kinds) {
    const attempts = await claim(db, orderId, kind);
    if (attempts == null) continue;
    try {
      const emailer = await getEmailProvider(s);
      if (!emailer) {
        if (isGuestLinkReissueKind(kind)) {
          // A reissue already killed the old links — its email is a CREDENTIAL
          // delivery, so a temporarily unconfigured provider is a retryable
          // failure (sweep picks it up), never a terminal skip. Reissue also
          // refuses up front when email is off, so this is the rare race.
          await markFailed(db, orderId, kind, attempts, 'Email provider unavailable');
          continue;
        }
        // Email is off for this store: not-applicable, not a failure.
        await markSkipped(db, orderId, kind, attempts);
        continue;
      }
      order ??= await getOrder(db, orderId);
      if (!order) {
        // Row without an order should be impossible (same-batch insert);
        // treat as terminal rather than retrying forever.
        await markFailed(db, orderId, kind, attempts, 'Order row not found', true);
        continue;
      }
      const notifyTo = s.emailNotifyTo || getConfig().email.notifyTo;
      const storeName = s.storeName || getConfig().storeName;

      // Guest-link reissue: a stale event — one whose generation no longer
      // matches order_guest_access.generation because a newer reissue already
      // replaced that token — is SKIPPED, never sent: emailing it would hand
      // the customer a link the newer reissue already invalidated.
      if (isGuestLinkReissueKind(kind)) {
        const access = order.public_id ? await getGuestAccess(db, order.public_id) : null;
        const applicable =
          Boolean(order.email) &&
          shouldSendCustomerOrderEmail(order.payment_method) &&
          access !== null &&
          access.generation === reissueGeneration(kind);
        if (!applicable) {
          await markSkipped(db, orderId, kind, attempts);
          continue;
        }
        // Customer email is an allowlisted token position (the ONLY delivery
        // path for a reissued credential — admin output never shows it).
        const msg = guestLinkReissueEmail(order, storeName, `${origin}/order/${access.access_token}`);
        await emailer.send({ ...msg, idempotencyKey: `${kind}/${order.public_id ?? orderId}` });
        await markSent(db, orderId, kind, attempts);
        continue;
      }

      // Shipped notice: queued at fulfillment (label purchase or manual). An
      // order that got UNfulfilled before delivery is skipped, not sent — the
      // promise it makes ("on its way") would be false.
      if (kind === 'order-shipped') {
        const applicable =
          Boolean(order.email) &&
          shouldSendCustomerOrderEmail(order.payment_method) &&
          order.fulfillment_status === 'fulfilled';
        if (!applicable) {
          await markSkipped(db, orderId, kind, attempts);
          continue;
        }
        const msg = orderShippedEmail(order, storeName, await guestOrderUrl(db, order.public_id, origin));
        await emailer.send({ ...msg, idempotencyKey: `${kind}/${order.public_id ?? orderId}` });
        await markSent(db, orderId, kind, attempts);
        continue;
      }

      // Refund notice: queued when a refund actually advanced the order (the
      // callers queue only on an applied refund, so replays — which advance
      // nothing — never queue). Versioned kind `order-refunded:<generation>`:
      // the generation is the refund's ledger id (AUTOINCREMENT, unique per
      // store — it can skip numbers), so concurrent partial refunds can never
      // collide and each gets its own row, idempotency key and retry budget.
      if (isRefundNotificationKind(kind)) {
        const applicable = Boolean(order.email) && shouldSendCustomerOrderEmail(order.payment_method);
        if (!applicable) {
          // Demo orders never took money and never contact the customer; a
          // missing email on a real order simply has nobody to tell.
          await markSkipped(db, orderId, kind, attempts);
          continue;
        }
        const generation = refundNotificationGeneration(kind)!;
        const refunds = await listCustomerRefunds(db, orderId);
        // The generation is the refund's ledger id, so concurrent partials can
        // never mint the same outbox row. The row's position also gives us the
        // running total up to and including this refund.
        const position = refunds.findIndex((r) => r.id === generation);
        const refund = position >= 0 ? refunds[position] : null;
        if (!refund) {
          await markFailed(db, orderId, kind, attempts, 'Refund ledger entry not found', true);
          continue;
        }
        // The running total is "as of this refund", not the order's CURRENT
        // total: a delayed notice must not claim money refunded later by an
        // event it never knew about.
        const cumulative = refunds
          .slice(0, position + 1)
          .reduce((sum, r) => sum + r.amount_cents, 0);
        const msg = orderRefundedEmail(
          order,
          refund.amount_cents,
          cumulative,
          storeName,
          await guestOrderUrl(db, order.public_id, origin),
        );
        await emailer.send({ ...msg, idempotencyKey: `${kind}/${order.public_id ?? orderId}` });
        await markSent(db, orderId, kind, attempts);
        continue;
      }

      // Digital delivery: queued with the order at settlement when it contains
      // a file-backed item. Downloads are unavailable once fully refunded, and
      // the download route requires a guest access token — skip rather than
      // email a link the customer cannot use.
      if (kind === 'digital-delivery') {
        const access = order.public_id ? await getGuestAccess(db, order.public_id) : null;
        const applicable =
          Boolean(order.email) &&
          shouldSendCustomerOrderEmail(order.payment_method) &&
          order.refunded_cents < order.amount_total_cents;
        if (!applicable || !access) {
          await markSkipped(db, orderId, kind, attempts);
          continue;
        }
        items ??= await listOrderItemsWithImages(db, orderId);
        // Tokenized capability URLs only: the file itself never leaves storage
        // through email (the download route reads it from the storage adapter).
        const links = items
          .filter((item) => item.file_key && item.public_id)
          .map((item) => ({
            name: item.name,
            url: `${origin}/order/${access.access_token}/download/${item.public_id}`,
          }));
        if (links.length === 0) {
          await markSkipped(db, orderId, kind, attempts);
          continue;
        }
        const msg = digitalDeliveryEmail(order, storeName, links);
        await emailer.send({ ...msg, idempotencyKey: `${kind}/${order.public_id ?? orderId}` });
        await markSent(db, orderId, kind, attempts);
        continue;
      }

      const applicable =
        kind === 'customer-receipt'
          ? Boolean(order.email) && shouldSendCustomerOrderEmail(order.payment_method)
          : Boolean(notifyTo);
      if (!applicable) {
        await markSkipped(db, orderId, kind, attempts);
        continue;
      }
      items ??= await listOrderItemsWithImages(db, orderId);
      const msg =
        kind === 'customer-receipt'
          ? orderConfirmationEmail(
              order,
              items,
              origin,
              storeName,
              s.imageDelivery,
              // Tokenized guest link — customer email is an allowlisted token
              // position. The owner notification links to admin instead.
              await guestOrderUrl(db, order.public_id, origin),
            )
          : orderNotificationEmail(order, items, notifyTo!, origin, storeName, s.imageDelivery);
      // Keyed on public_id, not the row id: D1 ids restart per store, so two
      // stores sharing one Resend account would both mint customer-receipt/1 —
      // and Resend 409s a reused key with a different payload, walking the
      // second store's row to 'dead'. public_id is globally random; the id
      // fallback is only for pre-0005 legacy rows without one.
      await emailer.send({ ...msg, idempotencyKey: `${kind}/${order.public_id ?? orderId}` });
      await markSent(db, orderId, kind, attempts);
    } catch (err) {
      console.error(`Order notification ${kind}/${order?.public_id ?? '(unresolved order)'} failed:`, err);
      await markFailed(db, orderId, kind, attempts, err);
    }
  }
}

/**
 * Recover a few stale rows: expired-lease claims from dead deliverers, and
 * pending rows old enough that their own settlement clearly isn't coming back
 * for them. Piggybacks on live settlements (no cron in the Astro worker yet),
 * so it is deliberately tiny — a backlog drains a little on every sale.
 */
export async function sweepStaleNotifications(db: D1Database, origin: string): Promise<void> {
  // Piggyback the guest-credential reconciliation here too: same cadence and
  // the same bounded-work philosophy. Reached both from live settlements and
  // from the scheduled handler (src/worker.ts).
  try {
    await sweepAbandonedGuestAccess(db);
  } catch (err) {
    console.error('Guest-access sweep failed:', err);
  }
  const { results } = await db
    .prepare(
      `SELECT DISTINCT order_id FROM order_notifications
        WHERE (state = 'pending' AND created_at < datetime('now', '-${SWEEP_MIN_AGE_SECONDS} seconds'))
           OR (state = 'processing' AND lease_expires_at < datetime('now'))
        ORDER BY created_at
        LIMIT ${SWEEP_BATCH}`,
    )
    .all<{ order_id: number }>();
  for (const row of results ?? []) {
    await deliverOrderNotifications(db, row.order_id, origin);
  }
}
