import { describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import {
  NOTIFICATION_KINDS,
  isGuestLinkReissueKind,
  isRefundNotificationKind,
  reissueGeneration,
  refundNotificationGeneration,
  refundNotificationKind,
  queueNotification,
} from './outboxStore';

describe('versioned outbox kinds', () => {
  it('builds and parses order-refunded generations', () => {
    const kind = refundNotificationKind(3);
    expect(kind).toBe('order-refunded:3');
    expect(isRefundNotificationKind(kind)).toBe(true);
    expect(refundNotificationGeneration(kind)).toBe(3);
  });

  it('does not confuse refund generations with guest-link reissues', () => {
    expect(isGuestLinkReissueKind('guest-link-reissue:2')).toBe(true);
    expect(reissueGeneration('guest-link-reissue:2')).toBe(2);
    expect(isRefundNotificationKind('guest-link-reissue:2')).toBe(false);
    expect(refundNotificationGeneration('guest-link-reissue:2')).toBeNull();
    expect(isGuestLinkReissueKind('order-refunded:2')).toBe(false);
  });

  it('rejects malformed or non-positive generations', () => {
    for (const kind of ['order-refunded:', 'order-refunded:0', 'order-refunded:x', 'order-refunded:-1']) {
      expect(isRefundNotificationKind(kind)).toBe(false);
      expect(refundNotificationGeneration(kind)).toBeNull();
    }
  });

  it('keeps versioned families out of the fixed kind list', () => {
    expect(NOTIFICATION_KINDS).toEqual([
      'customer-receipt',
      'owner-notification',
      'order-shipped',
      'digital-delivery',
    ]);
  });

  it('queues a row with INSERT OR IGNORE so a replay is a no-op', async () => {
    const run = vi.fn(async () => ({}));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const db = { prepare } as unknown as D1Database;
    await queueNotification(db, 7, refundNotificationKind(2));
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT OR IGNORE INTO order_notifications'));
    expect(bind).toHaveBeenCalledWith(7, 'order-refunded:2');
  });
});
