import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import type Stripe from 'stripe';

vi.mock('../settings/db.ts', () => ({
  getSetting: vi.fn(async () => null),
  setSetting: vi.fn(async () => {}),
}));

import { getSetting, setSetting } from '../settings/db.ts';
import { getOrCreateTaxRate } from './stripeTaxRates';

const db = {} as D1Database;
const rule = { rateBps: 1000, inclusive: true };
const stripe = () => ({
  taxRates: { create: vi.fn(async () => ({ id: `txr_${Math.random().toString(36).slice(2)}` })) },
}) as unknown as Stripe & { taxRates: { create: ReturnType<typeof vi.fn> } };

describe('getOrCreateTaxRate cache', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reuses the cached id for the same key, rate and mode', async () => {
    const api = stripe();
    vi.mocked(getSetting).mockResolvedValue(null);
    const first = await getOrCreateTaxRate(api, db, 'sk_test_abc', rule);
    vi.mocked(getSetting).mockResolvedValue(vi.mocked(setSetting).mock.calls[0]?.[2] ?? null);
    const second = await getOrCreateTaxRate(api, db, 'sk_test_abc', rule);
    expect(second).toBe(first);
    expect(api.taxRates.create).toHaveBeenCalledTimes(1);
  });

  it('never reuses a test id in live mode', async () => {
    const api = stripe();
    vi.mocked(getSetting).mockResolvedValue(null);
    await getOrCreateTaxRate(api, db, 'sk_test_abc', rule);
    vi.mocked(getSetting).mockResolvedValue(vi.mocked(setSetting).mock.calls[0]?.[2] ?? null);
    await getOrCreateTaxRate(api, db, 'sk_live_xyz', rule);
    expect(api.taxRates.create).toHaveBeenCalledTimes(2);
  });

  it('rebuilds when the secret key changes', async () => {
    const api = stripe();
    vi.mocked(getSetting).mockResolvedValue(null);
    await getOrCreateTaxRate(api, db, 'sk_test_abc', rule);
    vi.mocked(getSetting).mockResolvedValue(vi.mocked(setSetting).mock.calls[0]?.[2] ?? null);
    await getOrCreateTaxRate(api, db, 'sk_test_rotated', rule);
    expect(api.taxRates.create).toHaveBeenCalledTimes(2);
  });
});
