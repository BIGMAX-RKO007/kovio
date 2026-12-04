import type { D1Database } from '@cloudflare/workers-types';

/**
 * Exchange-rate refresh for the fallback conversion (see migration 0042).
 *
 * Explicit per-currency prices are the authority; these rates only fill gaps,
 * so a stale or failed fetch degrades to an older rate rather than breaking
 * the storefront. Runs from the 5-minute cron but only hits the network when
 * the newest row is older than REFRESH_AFTER_MS.
 *
 * Source: Frankfurter (ECB reference rates, no API key).
 */
const REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;
const RATE_URL = 'https://api.frankfurter.app/latest?from=';

interface RateRow {
  code: string;
  updated_at: string;
}

function parseUpdatedAt(value: string): number {
  // SQLite stores UTC as "YYYY-MM-DD HH:MM:SS"; make the zone explicit.
  const raw = String(value ?? '').trim();
  if (!raw) return 0;
  const hasZone = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw);
  const iso = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const parsed = Date.parse(hasZone ? iso : `${iso}Z`);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** True when at least one row was updated (or the call was skipped as fresh). */
export async function refreshCurrencyRates(
  db: D1Database,
  base: string,
  now = Date.now(),
): Promise<boolean> {
  const { results } = await db
    .prepare('SELECT code, updated_at FROM currency')
    .all<RateRow>();
  const rows = results ?? [];
  if (rows.length === 0) return false;

  const newest = rows.reduce((max, row) => Math.max(max, parseUpdatedAt(row.updated_at)), 0);
  if (now - newest < REFRESH_AFTER_MS) return false;

  const baseCode = String(base ?? 'usd').toUpperCase();
  const response = await fetch(`${RATE_URL}${encodeURIComponent(baseCode)}`);
  if (!response.ok) throw new Error(`Exchange-rate source returned ${response.status}`);
  const payload = (await response.json()) as { rates?: Record<string, number> };
  const rates = payload.rates ?? {};

  const statements = rows.flatMap((row) => {
    const code = String(row.code).toUpperCase();
    const rate = code === baseCode ? 1 : rates[code];
    if (typeof rate !== 'number' || !(rate > 0)) return [];
    return [
      db
        .prepare(
          `UPDATE currency SET rate_to_base = ?, updated_at = datetime('now') WHERE code = ?`,
        )
        .bind(rate, row.code),
    ];
  });

  if (statements.length > 0) await db.batch(statements);
  return statements.length > 0;
}
