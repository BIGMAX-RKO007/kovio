import type { D1Database } from '@cloudflare/workers-types';
import type { Refund } from './db';
import { queueNotification, refundNotificationKind } from '../email/outboxStore';

/**
 * Queue the customer refund notice into the outbox as the versioned
 * `order-refunded:<generation>` notification.
 *
 * Unified with the outbox in P6 — the provider webhook, the admin actions, and
 * the reconciliation retry all funnel through here, so "who sends the email" is
 * decided once: the deliverer. The direct-send predecessor kept its own copy per
 * path; the outbox claim/mark/retry machinery now owns the refund notice exactly
 * like the order emails.
 *
 * The generation is the refund's ledger id (AUTOINCREMENT, unique per store),
 * not a count of prior refunds: two partial refunds applied concurrently cannot
 * collide on the same outbox row. Only called when a refund actually ADVANCED
 * the total, so a replay or a void never queues a row.
 */
export async function queueRefundNotice(db: D1Database, refund: Refund): Promise<void> {
  await queueNotification(db, refund.order_id, refundNotificationKind(refund.id));
}
