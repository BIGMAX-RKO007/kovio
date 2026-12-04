import type { D1Database } from '@cloudflare/workers-types';
import type { Locale } from '../../i18n/config';

/**
 * Batch-fetch published translations for one reference type, a list of entity
 * ids, and one locale. Returns a Map keyed by reference_id → parsed field map.
 *
 * Only `status = 'published'` rows are returned, so draft translations stay
 * hidden from the storefront. Malformed JSON rows are skipped rather than
 * crashing the render.
 */
export async function listTranslations(
  db: D1Database,
  reference: string,
  referenceIds: readonly (string | number)[],
  locale: Locale,
): Promise<Map<string, Record<string, string>>> {
  const ids = [...new Set(referenceIds.map((id) => String(id)))];
  const map = new Map<string, Record<string, string>>();
  if (ids.length === 0) return map;

  const placeholders = ids.map(() => '?').join(',');
  const { results } = await db
    .prepare(
      `SELECT reference_id, translations FROM translation
       WHERE reference = ? AND locale_code = ? AND status = 'published'
         AND reference_id IN (${placeholders})`,
    )
    .bind(reference, locale, ...ids)
    .all<{ reference_id: string; translations: string }>();

  for (const row of results ?? []) {
    try {
      const parsed = JSON.parse(row.translations);
      if (parsed && typeof parsed === 'object') {
        map.set(row.reference_id, parsed as Record<string, string>);
      }
    } catch {
      // ignore malformed row
    }
  }
  return map;
}

/** Upsert one translation row (admin write path). */
export async function upsertTranslation(
  db: D1Database,
  reference: string,
  referenceId: string | number,
  locale: Locale,
  translations: Record<string, string>,
  status: 'draft' | 'published' = 'published',
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO translation (reference, reference_id, locale_code, translations, status, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(reference, reference_id, locale_code)
       DO UPDATE SET translations = excluded.translations, status = excluded.status, updated_at = datetime('now')`,
    )
    .bind(reference, String(referenceId), locale, JSON.stringify(translations), status)
    .run();
}

export interface StoredTranslation {
  fields: Record<string, string>;
  status: 'draft' | 'published';
}

/**
 * Admin read path: every locale for one entity, draft included, so the editor
 * can show what is currently stored. Storefront reads use `listTranslations`,
 * which filters to published rows only.
 */
export async function listAllTranslations(
  db: D1Database,
  reference: string,
  referenceId: string | number,
): Promise<Map<string, StoredTranslation>> {
  const map = new Map<string, StoredTranslation>();
  const { results } = await db
    .prepare(
      `SELECT locale_code, translations, status FROM translation
       WHERE reference = ? AND reference_id = ?`,
    )
    .bind(reference, String(referenceId))
    .all<{ locale_code: string; translations: string; status: string }>();

  for (const row of results ?? []) {
    try {
      const parsed = JSON.parse(row.translations);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map.set(row.locale_code, {
          fields: parsed as Record<string, string>,
          status: row.status === 'draft' ? 'draft' : 'published',
        });
      }
    } catch {
      // ignore malformed row
    }
  }
  return map;
}

/** Remove one locale's translation so the storefront falls back to the source. */
export async function deleteTranslation(
  db: D1Database,
  reference: string,
  referenceId: string | number,
  locale: Locale,
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM translation WHERE reference = ? AND reference_id = ? AND locale_code = ?`,
    )
    .bind(reference, String(referenceId), locale)
    .run();
}
