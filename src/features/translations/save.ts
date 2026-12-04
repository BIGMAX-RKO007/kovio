import { LOCALES, type Locale } from '../../i18n/config';
import {
  TRANSLATABLE_FIELDS,
  translatableFields,
  type TranslatableReference,
} from './settings';

export const TRANSLATABLE_REFERENCES = Object.keys(
  TRANSLATABLE_FIELDS,
) as TranslatableReference[];

export function isTranslatableReference(value: string): value is TranslatableReference {
  return (TRANSLATABLE_REFERENCES as readonly string[]).includes(value);
}

export function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

export interface ParsedTranslation {
  reference: TranslatableReference;
  locale: Locale;
  /** Only whitelisted fields survive; unknown keys from the form are dropped. */
  fields: Record<string, string>;
  /** Every whitelisted field is blank → the existing row should be removed. */
  empty: boolean;
}

export type ParseTranslationResult =
  | { ok: true; data: ParsedTranslation }
  | { ok: false; error: string };

/**
 * Validate an admin translation submission. Pure: no DB, no framework — this is
 * the security boundary for the write path, so it is unit-tested directly.
 *
 * Rules:
 * - only known reference types and locales are accepted;
 * - only fields declared in TRANSLATABLE_FIELDS are read, everything else is
 *   discarded rather than persisted;
 * - blank submissions are flagged so the caller can delete rather than store
 *   an empty override.
 */
export function parseTranslationSubmit(input: {
  reference: string;
  locale: string;
  values: Record<string, string | null | undefined>;
}): ParseTranslationResult {
  const reference = String(input.reference ?? '');
  if (!isTranslatableReference(reference)) {
    return { ok: false, error: 'Unknown translation target.' };
  }

  const locale = String(input.locale ?? '');
  if (!isLocale(locale)) {
    return { ok: false, error: 'Unknown locale.' };
  }

  const fields: Record<string, string> = {};
  for (const field of translatableFields(reference)) {
    fields[field] = String(input.values[field] ?? '').trim();
  }

  const empty = Object.values(fields).every((value) => value === '');
  return { ok: true, data: { reference, locale, fields, empty } };
}
