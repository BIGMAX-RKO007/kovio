/**
 * Merchant-managed tax document: one versioned JSON row in `settings`, parsed and
 * guarded exactly like `shipping_config` (P7 D1). All D1 concerns live here; the
 * policy itself is pure in `calculator.ts`.
 */

import type { D1Database } from '@cloudflare/workers-types';
import { isCountryCode } from '../shipping/countries.ts';
import {
  normalizeTaxConfig,
  TAX_MAX_COUNTRIES,
  TAX_MAX_RATE_BPS,
  TAX_SCHEMA_VERSION,
  type TaxConfigDocument,
} from './calculator.ts';

export const TAX_CONFIG_KEY = 'tax_config';
export { TAX_SCHEMA_VERSION };

export const TAX_LIMITS = {
  countries: TAX_MAX_COUNTRIES,
  rateBps: TAX_MAX_RATE_BPS,
  json: 32 * 1024,
} as const;

export type ParsedTaxConfig =
  | { status: 'absent' }
  | { status: 'valid'; config: TaxConfigDocument }
  | { status: 'invalid'; raw: string; error: string };

export interface TaxValidationError {
  countryIndex?: number;
  field?: 'document' | 'schema' | 'revision' | 'enabled' | 'countries' | 'country' | 'rateBps' | 'inclusive';
  message: string;
}

// ── Validation ───────────────────────────────────────────────────────────────

/** Detailed, form-friendly validation. The parsed-config gate is `normalizeTaxConfig`. */
export function validateTaxDocument(value: unknown): TaxValidationError[] {
  const errors: TaxValidationError[] = [];
  if (typeof value !== 'object' || value === null) {
    return [{ field: 'document', message: 'The tax configuration is not an object.' }];
  }
  const doc = value as Record<string, unknown>;
  if (doc.schema !== TAX_SCHEMA_VERSION) {
    errors.push({ field: 'schema', message: `Unsupported tax schema version ${String(doc.schema)}.` });
  }
  if (!Number.isSafeInteger(doc.revision) || (doc.revision as number) < 0) {
    errors.push({ field: 'revision', message: 'The tax configuration has no valid revision.' });
  }
  if (typeof doc.enabled !== 'boolean') {
    errors.push({ field: 'enabled', message: 'The tax configuration has no valid on/off value.' });
  }
  if (!Array.isArray(doc.countries)) {
    errors.push({ field: 'countries', message: 'The tax configuration has no country list.' });
    return errors;
  }
  if (doc.countries.length > TAX_LIMITS.countries) {
    errors.push({ field: 'countries', message: `At most ${TAX_LIMITS.countries} countries are allowed.` });
  }
  if (doc.enabled === true && doc.countries.length === 0) {
    errors.push({
      field: 'countries',
      message: 'Add at least one country when fixed tax rates are enabled.',
    });
  }
  const seen = new Set<string>();
  doc.countries.forEach((entry: unknown, countryIndex: number) => {
    const rule = (entry ?? {}) as Record<string, unknown>;
    if (typeof rule.country !== 'string' || !isCountryCode(rule.country)) {
      errors.push({ countryIndex, field: 'country', message: 'Choose a valid country.' });
    } else if (seen.has(rule.country.toUpperCase())) {
      errors.push({ countryIndex, field: 'country', message: 'That country is already configured.' });
    } else {
      seen.add(rule.country.toUpperCase());
    }
    if (
      !Number.isInteger(rule.rateBps) ||
      (rule.rateBps as number) < 0 ||
      (rule.rateBps as number) > TAX_LIMITS.rateBps
    ) {
      errors.push({ countryIndex, field: 'rateBps', message: 'Enter a rate between 0% and 99.99%.' });
    }
    if (typeof rule.inclusive !== 'boolean') {
      errors.push({ countryIndex, field: 'inclusive', message: 'Choose included or added.' });
    }
  });
  return errors;
}

/** Absent, valid, or invalid-with-raw — never collapse the invalid case into absent. */
export function parseTaxConfig(raw: string | null | undefined): ParsedTaxConfig {
  if (raw == null || raw === '') return { status: 'absent' };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { status: 'invalid', raw, error: 'The stored tax configuration is not valid JSON.' };
  }
  const config = normalizeTaxConfig(value);
  if (config) return { status: 'valid', config };
  const errors = validateTaxDocument(value);
  return { status: 'invalid', raw, error: errors[0]?.message ?? 'The stored tax configuration is not valid.' };
}

// ── Serialization and guarded saves ──────────────────────────────────────────

export function serializeTaxConfig(config: TaxConfigDocument): string {
  return JSON.stringify(config);
}

export async function fingerprintTaxConfig(raw: string): Promise<string> {
  const bytes = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type TaxSaveResult =
  | { ok: true; config: TaxConfigDocument }
  | { ok: false; reason: 'conflict' | 'too_large' | 'invalid'; errors?: TaxValidationError[] };

/** Write revision N+1 guarded on the stored document still being at revision N. */
export async function saveTaxConfig(
  db: D1Database,
  expectedRevision: number,
  config: Omit<TaxConfigDocument, 'schema' | 'revision'>,
): Promise<TaxSaveResult> {
  const next: TaxConfigDocument = {
    schema: TAX_SCHEMA_VERSION,
    revision: expectedRevision + 1,
    ...config,
  };
  const errors = validateTaxDocument(next);
  if (errors.length > 0) return { ok: false, reason: 'invalid', errors };

  const value = serializeTaxConfig(next);
  if (new TextEncoder().encode(value).length > TAX_LIMITS.json) return { ok: false, reason: 'too_large' };

  const row = await db
    .prepare(
      `INSERT INTO settings (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = datetime('now')
       WHERE json_valid(settings.value)
         AND CAST(json_extract(settings.value, '$.revision') AS INTEGER) = ?
       RETURNING value`,
    )
    .bind(TAX_CONFIG_KEY, value, expectedRevision)
    .first<{ value: string }>();

  return row ? { ok: true, config: next } : { ok: false, reason: 'conflict' };
}

/** Replace a document malformed enough that the revision guard can never match it. */
export async function replaceInvalidTaxConfig(
  db: D1Database,
  expectedFingerprint: string,
  config: Omit<TaxConfigDocument, 'schema' | 'revision'>,
): Promise<TaxSaveResult> {
  const current = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(TAX_CONFIG_KEY)
    .first<{ value: string }>();
  if (!current) return { ok: false, reason: 'conflict' };
  if ((await fingerprintTaxConfig(current.value)) !== expectedFingerprint) {
    return { ok: false, reason: 'conflict' };
  }

  const next: TaxConfigDocument = { schema: TAX_SCHEMA_VERSION, revision: 1, ...config };
  const errors = validateTaxDocument(next);
  if (errors.length > 0) return { ok: false, reason: 'invalid', errors };

  const value = serializeTaxConfig(next);
  if (new TextEncoder().encode(value).length > TAX_LIMITS.json) return { ok: false, reason: 'too_large' };
  const row = await db
    .prepare(
      `UPDATE settings SET value = ?, updated_at = datetime('now')
        WHERE key = ? AND value = ?
        RETURNING value`,
    )
    .bind(value, TAX_CONFIG_KEY, current.value)
    .first<{ value: string }>();
  return row ? { ok: true, config: next } : { ok: false, reason: 'conflict' };
}
