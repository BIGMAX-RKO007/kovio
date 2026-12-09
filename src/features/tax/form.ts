/**
 * Admin form model for the tax document. Pure: the Astro page owns D1 and the
 * structural "add rows" action; this module only converts between form values
 * and the persisted document, with the same validation on both paths.
 */

import { isCountryCode } from '../shipping/countries.ts';
import { TAX_LIMITS, validateTaxDocument } from './settings.ts';
import type { TaxConfigDocument, TaxCountryRule } from './calculator.ts';
import type { TaxValidationError } from './settings.ts';

export const INITIAL_TAX_ROWS = 30;
export const TAX_ROWS_PER_CLICK = 10;

export interface TaxFormRow {
  token: string;
  country: string;
  /** Percent as typed by the merchant, e.g. "8.25". */
  rateValue: string;
  /** true = the listed price already includes tax. */
  included: boolean;
  remove: boolean;
}

export interface TaxFormModel {
  enabled: boolean;
  revision: number;
  rows: TaxFormRow[];
}

export interface ParsedTaxForm {
  model: TaxFormModel;
  document: Omit<TaxConfigDocument, 'schema' | 'revision'>;
  errors: TaxValidationError[];
}

export function blankTaxRows(start: number, count: number): TaxFormRow[] {
  return Array.from({ length: count }, (_, i) => ({
    token: `r${start + i}`,
    country: '',
    rateValue: '',
    included: false,
    remove: false,
  }));
}

export function documentToForm(doc: TaxConfigDocument): TaxFormModel {
  const rows: TaxFormRow[] = doc.countries.map((rule, i) => ({
    token: `r${i}`,
    country: rule.country,
    rateValue: String(rule.rateBps / 100),
    included: rule.inclusive,
    remove: false,
  }));
  if (rows.length < INITIAL_TAX_ROWS) {
    rows.push(...blankTaxRows(rows.length, INITIAL_TAX_ROWS - rows.length));
  }
  return { enabled: doc.enabled, revision: doc.revision, rows };
}

/** Percent string → integer basis points. Empty/invalid values are reported, not guessed. */
export function percentToBps(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const percent = Number(trimmed);
  if (!Number.isFinite(percent) || percent < 0 || percent > 99.99) return null;
  return Math.round(percent * 100);
}

/** Parse the whole form. Structural actions call this too, so typed rows survive them. */
export function parseTaxForm(form: FormData, rowCount: number): ParsedTaxForm {
  const enabled = form.get('enabled') === '1';
  const revisionRaw = Number(form.get('revision'));
  const revision = Number.isSafeInteger(revisionRaw) && revisionRaw >= 0 ? revisionRaw : 0;
  const count = Math.min(Math.max(rowCount, 0), TAX_LIMITS.countries + TAX_ROWS_PER_CLICK);

  const rows: TaxFormRow[] = [];
  const countries: TaxCountryRule[] = [];
  const errors: TaxValidationError[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < count; i++) {
    const row: TaxFormRow = {
      token: `r${i}`,
      country: String(form.get(`country_${i}`) ?? '').trim().toUpperCase(),
      rateValue: String(form.get(`rate_${i}`) ?? '').trim(),
      included: String(form.get(`inclusive_${i}`) ?? 'added') === 'included',
      remove: form.get(`remove_${i}`) === '1',
    };
    rows.push(row);
    if (row.remove || (row.country === '' && row.rateValue === '')) continue; // blank/unchecked row

    if (!isCountryCode(row.country)) {
      errors.push({ countryIndex: i, field: 'country', message: 'Choose a valid country.' });
      continue;
    }
    const bps = percentToBps(row.rateValue);
    if (bps == null) {
      errors.push({ countryIndex: i, field: 'rateBps', message: 'Enter a rate between 0% and 99.99%.' });
      continue;
    }
    if (seen.has(row.country)) {
      errors.push({ countryIndex: i, field: 'country', message: 'That country is already configured.' });
      continue;
    }
    seen.add(row.country);
    countries.push({ country: row.country, rateBps: bps, inclusive: row.included });
  }

  const document = { enabled, countries };
  if (errors.length === 0) errors.push(...validateTaxDocument({ schema: 1, revision, ...document }));
  return { model: { enabled, revision, rows }, document, errors };
}
