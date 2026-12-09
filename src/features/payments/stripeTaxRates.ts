/**
 * Cache of Stripe TaxRate ids for fixed-rate tax. A TaxRate id is bound to the
 * Stripe account AND environment: a test-mode id can never be reused on a live
 * session. The cache therefore keys on environment + rate + inclusive mode and
 * records a non-sensitive fingerprint of the secret key that created it; a key
 * rotation invalidates every cached id without ever storing the key itself.
 */

import type { D1Database } from '@cloudflare/workers-types';
import type Stripe from 'stripe';
import { getSetting, setSetting } from '../settings/db.ts';

const CACHE_KEY = 'stripe_tax_rate_cache';

interface CacheDocument {
  /** SHA-256 prefix of the secret key — proves which key minted the cached ids. */
  fingerprint: string;
  rates: Record<string, string>;
}

export interface FixedTaxRule {
  rateBps: number;
  inclusive: boolean;
}

async function fingerprintKey(secretKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(secretKey);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].slice(0, 4).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function environmentOf(secretKey: string): 'live' | 'test' {
  return secretKey.startsWith('sk_live_') ? 'live' : 'test';
}

function cacheId(secretKey: string, rule: FixedTaxRule): string {
  return `${environmentOf(secretKey)}:${rule.rateBps}:${rule.inclusive ? 1 : 0}`;
}

async function readCache(db: D1Database): Promise<CacheDocument | null> {
  const raw = await getSetting(db, CACHE_KEY);
  if (!raw) return null;
  try {
    const doc = JSON.parse(raw) as CacheDocument;
    return typeof doc.fingerprint === 'string' && doc.rates && typeof doc.rates === 'object'
      ? doc
      : null;
  } catch {
    return null;
  }
}

/**
 * Return a cached TaxRate id or create one. The `forceRefresh` path lets the
 * caller rebuild exactly once when Stripe rejects a stale id — a second failure
 * propagates and blocks checkout rather than silently issuing a no-tax session.
 */
export async function getOrCreateTaxRate(
  stripe: Stripe,
  db: D1Database,
  secretKey: string,
  rule: FixedTaxRule,
  forceRefresh = false,
): Promise<string> {
  const fingerprint = await fingerprintKey(secretKey);
  const id = cacheId(secretKey, rule);
  const cached = await readCache(db);
  if (!forceRefresh && cached?.fingerprint === fingerprint && cached.rates[id]) {
    return cached.rates[id];
  }

  const rate = await stripe.taxRates.create({
    display_name: `Tax ${(rule.rateBps / 100).toFixed(2)}%`,
    percentage: rule.rateBps / 100,
    inclusive: rule.inclusive,
  });
  if (!rate?.id) throw new Error('Stripe did not return a TaxRate id.');

  const rates = cached?.fingerprint === fingerprint ? { ...cached.rates } : {};
  rates[id] = rate.id;
  await setSetting(db, CACHE_KEY, JSON.stringify({ fingerprint, rates } satisfies CacheDocument));
  return rate.id;
}
