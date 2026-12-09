import { describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import {
  parseTaxConfig,
  saveTaxConfig,
  validateTaxDocument,
} from './settings';

const doc = {
  schema: 1,
  revision: 2,
  enabled: true,
  countries: [{ country: 'JP', rateBps: 1000, inclusive: true }],
};

describe('parseTaxConfig', () => {
  it('distinguishes absent, valid and invalid', () => {
    expect(parseTaxConfig(null)).toEqual({ status: 'absent' });
    expect(parseTaxConfig(JSON.stringify(doc))).toEqual({ status: 'valid', config: doc });
    const broken = parseTaxConfig('{not json');
    expect(broken.status).toBe('invalid');
    expect(broken).toMatchObject({ raw: '{not json' });
  });

  it('normalizes codes but fails closed on duplicate or invalid entries', () => {
    expect(
      parseTaxConfig(
        JSON.stringify({ ...doc, countries: [{ country: 'jp', rateBps: 1000, inclusive: true }] }),
      ),
    ).toEqual({ status: 'valid', config: doc });
    const duplicate = parseTaxConfig(
      JSON.stringify({
        ...doc,
        countries: [
          { country: 'JP', rateBps: 1000, inclusive: true },
          { country: 'jp', rateBps: 500, inclusive: false },
        ],
      }),
    );
    expect(duplicate.status).toBe('invalid');
    expect(duplicate).toMatchObject({ error: 'That country is already configured.' });
  });

  it('supplies form-friendly validation errors', () => {
    const errors = validateTaxDocument({
      ...doc,
      countries: [{ country: 'ZZ', rateBps: 10000, inclusive: 'yes' }],
    });
    expect(errors.map((e) => e.field)).toEqual(['country', 'rateBps', 'inclusive']);
    expect(validateTaxDocument({ ...doc, schema: 2 })[0]?.field).toBe('schema');
    expect(validateTaxDocument({ ...doc, revision: -1 })[0]?.field).toBe('revision');
    expect(validateTaxDocument({ ...doc, countries: [] })[0]?.message).toMatch(/at least one country/i);
  });
});

describe('saveTaxConfig', () => {
  it('writes revision N+1 guarded on the stored revision', async () => {
    const bind = vi.fn(() => ({ first: async () => ({ value: 'saved' }) }));
    const prepare = vi.fn(() => ({ bind }));
    const db = { prepare } as unknown as D1Database;
    const result = await saveTaxConfig(db, 2, {
      enabled: true,
      countries: doc.countries,
    });
    expect(result).toMatchObject({ ok: true, config: { ...doc, revision: 3 } });
    expect(bind).toHaveBeenCalledWith('tax_config', expect.any(String), 2);
  });

  it('reports a conflict when the guard matches no row', async () => {
    const db = {
      prepare: () => ({ bind: () => ({ first: async () => null }) }),
    } as unknown as D1Database;
    expect(await saveTaxConfig(db, 1, { enabled: true, countries: doc.countries })).toEqual({
      ok: false,
      reason: 'conflict',
    });
  });
});
