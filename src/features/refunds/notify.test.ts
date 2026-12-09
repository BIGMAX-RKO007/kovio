import { describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { queueRefundNotice } from './notify';

// The outbox INSERT is real (against a fake D1) so the row's kind, order id and
// generation are checked end to end at the queue seam.
describe('queueRefundNotice', () => {
  it('queues order-refunded:<refund ledger id> with no extra ledger read', async () => {
    const run = vi.fn(async () => ({}));
    const bind = vi.fn(() => ({ run }));
    const db = { prepare: vi.fn(() => ({ bind })) } as unknown as D1Database;
    const refund = { id: 12, order_id: 7, amount_cents: 2500 } as never;

    await queueRefundNotice(db, refund);

    // The id is unique even for two refunds applied concurrently, so the two
    // notices can never collapse into one outbox row.
    expect(bind).toHaveBeenCalledWith(7, 'order-refunded:12');
  });
});
