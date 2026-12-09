import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';

// The outbox's collaborators are mocked; what is under test here is the state
// machine — claim exclusivity, sent/skipped/dead transitions, retry counting.
// The SQL itself runs for real in test/integration/reservations.mjs (row birth in
// the order batch) and the wrangler integration gate.
vi.mock('./index', () => ({ getEmailProvider: vi.fn() }));
vi.mock('../orders/db', () => ({ getOrder: vi.fn(), listOrderItemsWithImages: vi.fn() }));
vi.mock('../refunds/db', () => ({ listCustomerRefunds: vi.fn(async () => []) }));
vi.mock('../settings/db', () => ({ getStoreSettings: vi.fn(), getSetting: vi.fn(), setSetting: vi.fn() }));
vi.mock('./orderConfirmation', () => ({
  orderConfirmationEmail: vi.fn(() => ({ to: 'c@x', subject: 'r', html: '', text: '' })),
  orderNotificationEmail: vi.fn(() => ({ to: 'o@x', subject: 'n', html: '', text: '' })),
  orderShippedEmail: vi.fn(() => ({ to: 'c@x', subject: 's', html: '', text: '' })),
  orderRefundedEmail: vi.fn(() => ({ to: 'c@x', subject: 'refund', html: '', text: '' })),
}));
vi.mock('../orders/guestAccess.ts', () => ({
  guestOrderUrl: vi.fn(async () => null),
  getGuestAccess: vi.fn(async () => null),
}));
vi.mock('./digitalDelivery', () => ({
  digitalDeliveryEmail: vi.fn(() => ({ to: 'c@x', subject: 'd', html: '', text: '' })),
}));

import { deliverOrderNotifications } from './outbox';
import { getEmailProvider } from './index';
import { getOrder, listOrderItemsWithImages } from '../orders/db';
import { listCustomerRefunds } from '../refunds/db';
import { orderRefundedEmail } from './orderConfirmation';
import { digitalDeliveryEmail } from './digitalDelivery';
import { getGuestAccess } from '../orders/guestAccess.ts';

interface Row {
  order_id: number;
  kind: string;
  state: string;
  attempts: number;
  lease_expires_at: string | null;
  last_error: string | null;
}

/**
 * Tiny in-memory stand-in for the order_notifications table, interpreting the
 * exact statements outbox.ts issues (recognized by their SET clauses). Leases
 * are compared as ISO strings, same as SQLite's datetime() text ordering.
 */
function fakeDb(rows: Row[]): D1Database {
  const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  const find = (id: number, kind: string) => rows.find((r) => r.order_id === id && r.kind === kind);
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.includes("SET state = 'processing'")) {
                const [id, kind] = args as [number, string];
                const r = find(id, kind);
                if (!r || r.attempts >= 5) return null;
                const claimable =
                  r.state === 'pending' ||
                  (r.state === 'processing' && r.lease_expires_at != null && r.lease_expires_at < now());
                if (!claimable) return null;
                r.state = 'processing';
                r.attempts += 1;
                r.lease_expires_at = '9999-12-31 00:00:00';
                return { attempts: r.attempts };
              }
              throw new Error(`unexpected first(): ${sql}`);
            },
            async run() {
              if (sql.includes("SET state = 'dead'")) {
                // The park: abandoned claim with attempts exhausted.
                const [id, kind] = args as [number, string];
                const r = find(id, kind);
                if (
                  r?.state === 'processing' &&
                  r.lease_expires_at != null &&
                  r.lease_expires_at < now() &&
                  r.attempts >= 5
                ) {
                  Object.assign(r, {
                    state: 'dead',
                    lease_expires_at: null,
                    last_error: r.last_error ?? 'delivery repeatedly interrupted (lease expired)',
                  });
                }
                return {};
              }
              // Completion updates carry the fencing token as the last bind.
              if (sql.includes("state = 'sent'") || sql.includes("SET state = 'sent'")) {
                const [id, kind, attempts] = args as [number, string, number];
                const r = find(id, kind);
                if (r?.state === 'processing' && r.attempts === attempts)
                  Object.assign(r, { state: 'sent', lease_expires_at: null, last_error: null });
                return {};
              }
              if (sql.includes("SET state = 'skipped'")) {
                const [id, kind, attempts] = args as [number, string, number];
                const r = find(id, kind);
                if (r?.state === 'processing' && r.attempts === attempts)
                  Object.assign(r, { state: 'skipped', lease_expires_at: null });
                return {};
              }
              if (sql.startsWith(`UPDATE order_notifications\n          SET state = ?`)) {
                const [state, err, id, kind, attempts] = args as [string, string, number, string, number];
                const r = find(id, kind);
                if (r?.state === 'processing' && r.attempts === attempts)
                  Object.assign(r, { state, last_error: err, lease_expires_at: null });
                return {};
              }
              throw new Error(`unexpected run(): ${sql}`);
            },
            async all() {
              // listUndeliveredKinds: the order's claimable kinds, so the
              // deliverer can pick up versioned reissue rows too.
              if (sql.includes('SELECT kind FROM order_notifications')) {
                const [id] = args as [number];
                return {
                  results: rows
                    .filter(
                      (r) =>
                        r.order_id === id &&
                        (r.state === 'pending' ||
                          (r.state === 'processing' &&
                            r.lease_expires_at != null &&
                            r.lease_expires_at < now())),
                    )
                    .map((r) => ({ kind: r.kind })),
                };
              }
              throw new Error(`unexpected all(): ${sql}`);
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

const SETTINGS = {
  emailNotifyTo: 'owner@example.com',
  storeName: 'Test Shop',
  imageDelivery: 'original',
} as never;

const PUBLIC_ID = 'a3d54f80-9c1e-4b7d-8f2a-6c0d9e1b2a34';
const ORDER = { id: 7, public_id: PUBLIC_ID, email: 'buyer@example.com', payment_method: 'stripe' };

function freshRows(): Row[] {
  return ['customer-receipt', 'owner-notification'].map((kind) => ({
    order_id: 7,
    kind,
    state: 'pending',
    attempts: 0,
    lease_expires_at: null,
    last_error: null,
  }));
}

describe('deliverOrderNotifications', () => {
  const send = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailProvider).mockResolvedValue({ send });
    vi.mocked(getOrder).mockResolvedValue(ORDER as never);
    vi.mocked(listOrderItemsWithImages).mockResolvedValue([] as never);
    send.mockResolvedValue(undefined);
  });

  it('sends both kinds and marks them sent, keyed on the globally-unique public id', async () => {
    const rows = freshRows();
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows.map((r) => r.state)).toEqual(['sent', 'sent']);
    // public_id, NOT the numeric row id: D1 ids restart per store, and two
    // stores sharing a Resend account must never mint the same key.
    expect(send.mock.calls.map(([m]) => m.idempotencyKey)).toEqual([
      `customer-receipt/${PUBLIC_ID}`,
      `owner-notification/${PUBLIC_ID}`,
    ]);
  });

  it('falls back to the numeric id only for legacy orders without a public id', async () => {
    vi.mocked(getOrder).mockResolvedValue({ ...ORDER, public_id: null } as never);
    const rows = freshRows();
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(send.mock.calls.map(([m]) => m.idempotencyKey)).toEqual([
      'customer-receipt/7',
      'owner-notification/7',
    ]);
  });

  it('is a no-op on a second pass (claim exclusivity)', async () => {
    const rows = freshRows();
    const db = fakeDb(rows);
    await deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    await deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    expect(send).toHaveBeenCalledTimes(2); // not 4
  });

  it('skips the customer receipt for demo orders, still notifies the owner', async () => {
    vi.mocked(getOrder).mockResolvedValue({ ...ORDER, payment_method: 'demo' } as never);
    const rows = freshRows();
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows.map((r) => r.state)).toEqual(['skipped', 'sent']);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('skips both when email is disabled, without consuming retries as failures', async () => {
    vi.mocked(getEmailProvider).mockResolvedValue(null);
    const rows = freshRows();
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows.map((r) => r.state)).toEqual(['skipped', 'skipped']);
    expect(send).not.toHaveBeenCalled();
  });

  it('releases a failed send back to pending with the error recorded', async () => {
    send.mockRejectedValueOnce(new Error('smtp down'));
    const rows = freshRows();
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0]).toMatchObject({ state: 'pending', attempts: 1, last_error: 'smtp down' });
    expect(rows[1].state).toBe('sent'); // one kind's failure never blocks the other
  });

  it('parks a row as dead once attempts are exhausted', async () => {
    send.mockRejectedValue(new Error('hard bounce'));
    const rows = freshRows();
    const db = fakeDb(rows);
    for (let i = 0; i < 5; i++) await deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    expect(rows[0]).toMatchObject({ state: 'dead', attempts: 5 });
    await deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    expect(rows[0].attempts).toBe(5); // dead rows are never re-claimed
  });

  it('parks an abandoned claim as dead once its attempts are spent', async () => {
    // The waitUntil-cancellation shape: the worker died mid-send five times —
    // attempts were consumed at claim time, but no completion mark ever ran.
    // The row sits in processing with an expired lease and must be parked,
    // not silently reclaimed forever (and never sent again).
    const rows = freshRows();
    rows[0] = { ...rows[0], state: 'processing', attempts: 5, lease_expires_at: '2000-01-01 00:00:00' };
    rows[1].state = 'sent';
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0]).toMatchObject({ state: 'dead', attempts: 5 });
    expect(rows[0].last_error).toMatch(/interrupted/);
    expect(send).not.toHaveBeenCalled();
  });

  it("fences a stale claim: attempt 1 completing late cannot overwrite attempt 2's live claim", async () => {
    const rows = freshRows();
    rows[1].state = 'sent';
    const db = fakeDb(rows);
    // Worker A: claim succeeds (attempts=1), but its send hangs past the lease.
    let releaseA!: () => void;
    send.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseA = () => resolve(); }),
    );
    const a = deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    await vi.waitFor(() => expect(rows[0].attempts).toBe(1));
    // A's lease expires; worker B reclaims (attempts=2) and is mid-send.
    rows[0].lease_expires_at = '2000-01-01 00:00:00';
    let releaseB!: () => void;
    send.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseB = () => resolve(); }),
    );
    const b = deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    await vi.waitFor(() => expect(rows[0].attempts).toBe(2));
    // A's send finally resolves — its markSent carries token 1, row is at 2.
    releaseA();
    await a;
    expect(rows[0].state).toBe('processing'); // B's live claim untouched
    expect(rows[0].lease_expires_at).not.toBeNull();
    // B completes normally with the matching token.
    releaseB();
    await b;
    expect(rows[0].state).toBe('sent');
  });

  it('delivers a guest-link reissue whose generation matches the registry', async () => {
    const ordPublicId = 'ord_h5tm8qp3vn';
    vi.mocked(getOrder).mockResolvedValue({ ...ORDER, public_id: ordPublicId } as never);
    vi.mocked(getGuestAccess).mockResolvedValue({
      order_public_id: ordPublicId,
      access_token: 'otk_zZ11abCDefGHijKLmnpQ',
      generation: 2,
      created_at: '',
      rotated_at: null,
    } as never);
    const rows: Row[] = [
      { order_id: 7, kind: 'guest-link-reissue:2', state: 'pending', attempts: 0, lease_expires_at: null, last_error: null },
    ];
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('sent');
    // Its own versioned idempotency key — a second reissue can never collide.
    expect(send.mock.calls[0][0].idempotencyKey).toBe(`guest-link-reissue:2/${ordPublicId}`);
    // The email is the only place the rotated token travels.
    expect(send.mock.calls[0][0].text).toContain('otk_zZ11abCDefGHijKLmnpQ');
  });

  it('skips (never sends) a stale reissue event superseded by a newer generation', async () => {
    const ordPublicId = 'ord_h5tm8qp3vn';
    vi.mocked(getOrder).mockResolvedValue({ ...ORDER, public_id: ordPublicId } as never);
    // The registry has moved on to generation 3; the queued event says 2.
    vi.mocked(getGuestAccess).mockResolvedValue({
      order_public_id: ordPublicId,
      access_token: 'otk_zZ11abCDefGHijKLmnpQ',
      generation: 3,
      created_at: '',
      rotated_at: null,
    } as never);
    const rows: Row[] = [
      { order_id: 7, kind: 'guest-link-reissue:2', state: 'pending', attempts: 0, lease_expires_at: null, last_error: null },
    ];
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses to deliver a reissue for an order without a customer email', async () => {
    vi.mocked(getOrder).mockResolvedValue({
      ...ORDER,
      public_id: 'ord_h5tm8qp3vn',
      email: null,
    } as never);
    const rows: Row[] = [
      { order_id: 7, kind: 'guest-link-reissue:1', state: 'pending', attempts: 0, lease_expires_at: null, last_error: null },
    ];
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  const refundRow = (id: number, amountCents: number) =>
    ({
      id,
      order_id: 7,
      public_id: `rfnd_${id}`,
      kind: 'provider_sync',
      status: 'succeeded',
      amount_cents: amountCents,
      created_at: '',
    }) as never;

  const refundRows = (...kinds: string[]): Row[] =>
    kinds.map((kind) => ({
      order_id: 7,
      kind,
      state: 'pending',
      attempts: 0,
      lease_expires_at: null,
      last_error: null,
    }));

  it('delivers a versioned refund notice with its own idempotency key', async () => {
    vi.mocked(listCustomerRefunds).mockResolvedValue([refundRow(1, 2500)]);
    const rows = refundRows('order-refunded:1');
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('sent');
    expect(send).toHaveBeenCalledTimes(1);
    // Versioned kind — a second partial refund can never collide with this key.
    expect(send.mock.calls[0][0].idempotencyKey).toBe(`order-refunded:1/${PUBLIC_ID}`);
  });

  it('reads the delta and running total from each refund generation', async () => {
    vi.mocked(listCustomerRefunds).mockResolvedValue([
      refundRow(1, 2500),
      refundRow(2, 2000),
    ]);
    const rows = refundRows('order-refunded:1', 'order-refunded:2');
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows.map((r) => r.state)).toEqual(['sent', 'sent']);
    expect(send.mock.calls.map(([m]) => m.idempotencyKey)).toEqual([
      `order-refunded:1/${PUBLIC_ID}`,
      `order-refunded:2/${PUBLIC_ID}`,
    ]);
    // Generation 1 refunded 2500 of 2500 so far; generation 2 refunded 2000
    // of 4500 overall — each notice describes its own event.
    const calls = vi.mocked(orderRefundedEmail).mock.calls;
    expect(calls.map((c) => [c[1], c[2]])).toEqual([
      [2500, 2500],
      [2000, 4500],
    ]);
  });

  it('retries a failed refund notice through the shared outbox retry path', async () => {
    vi.mocked(listCustomerRefunds).mockResolvedValue([refundRow(1, 2500)]);
    send.mockRejectedValueOnce(new Error('ESP down'));
    const rows = refundRows('order-refunded:1');
    const db = fakeDb(rows);
    await deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    expect(rows[0]).toMatchObject({ state: 'pending', attempts: 1, last_error: 'ESP down' });
    await deliverOrderNotifications(db, 7, 'https://x', SETTINGS);
    expect(rows[0]).toMatchObject({ state: 'sent', attempts: 2 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips a refund notice for demo orders, which never took money', async () => {
    vi.mocked(getOrder).mockResolvedValue({ ...ORDER, payment_method: 'demo' } as never);
    vi.mocked(listCustomerRefunds).mockResolvedValue([refundRow(1, 2500)]);
    const rows = refundRows('order-refunded:1');
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  it('parks a refund notice whose ledger entry is missing', async () => {
    vi.mocked(listCustomerRefunds).mockResolvedValue([]);
    const rows = refundRows('order-refunded:9');
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0]).toMatchObject({ state: 'dead', last_error: 'Refund ledger entry not found' });
    expect(send).not.toHaveBeenCalled();
  });

  const digitalOrder = (refundedCents: number) =>
    ({ ...ORDER, amount_total_cents: 10000, refunded_cents: refundedCents }) as never;
  const digitalItems = [
    { name: 'Guide', file_key: 'dl/guide.pdf', public_id: 'itm_0abcdefghj' },
    { name: 'T-shirt', file_key: null, public_id: 'itm_1abcdefghj' },
  ];
  const digitalToken = 'otk_zZ11abCDefGHijKLmnpQ';

  it('delivers a digital notice with tokenized download links only', async () => {
    vi.mocked(getOrder).mockResolvedValue(digitalOrder(0));
    vi.mocked(getGuestAccess).mockResolvedValue({ access_token: digitalToken } as never);
    vi.mocked(listOrderItemsWithImages).mockResolvedValue(digitalItems as never);
    const rows = refundRows('digital-delivery');
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('sent');
    expect(send.mock.calls[0][0].idempotencyKey).toBe(`digital-delivery/${PUBLIC_ID}`);
    expect(vi.mocked(digitalDeliveryEmail).mock.calls[0][2]).toEqual([
      { name: 'Guide', url: `https://x/order/${digitalToken}/download/itm_0abcdefghj` },
    ]);
  });

  it('skips a digital notice once the order is fully refunded', async () => {
    vi.mocked(getOrder).mockResolvedValue(digitalOrder(10000));
    vi.mocked(getGuestAccess).mockResolvedValue({ access_token: digitalToken } as never);
    vi.mocked(listOrderItemsWithImages).mockResolvedValue(digitalItems as never);
    const rows = refundRows('digital-delivery');
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  it('skips a digital notice when no current access token can address the file', async () => {
    vi.mocked(getOrder).mockResolvedValue(digitalOrder(0));
    vi.mocked(getGuestAccess).mockResolvedValue(null);
    vi.mocked(listOrderItemsWithImages).mockResolvedValue(digitalItems as never);
    const rows = refundRows('digital-delivery');
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  it('reclaims an expired lease from a dead deliverer', async () => {
    const rows = freshRows();
    rows[0].state = 'processing';
    rows[0].lease_expires_at = '2000-01-01 00:00:00';
    rows[1].state = 'sent';
    await deliverOrderNotifications(fakeDb(rows), 7, 'https://x', SETTINGS);
    expect(rows[0].state).toBe('sent');
  });
});
