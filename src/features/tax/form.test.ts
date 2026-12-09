import { describe, expect, it } from 'vitest';
import {
  documentToForm,
  INITIAL_TAX_ROWS,
  parseTaxForm,
  percentToBps,
} from './form';

const form = (entries: Record<string, string>, rowCount = 2): FormData => {
  const data = new FormData();
  data.set('enabled', '1');
  data.set('revision', '3');
  data.set('row_count', String(rowCount));
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
};

describe('percentToBps', () => {
  it('converts percent strings to integer basis points', () => {
    expect(percentToBps('8.25')).toBe(825);
    expect(percentToBps('10')).toBe(1000);
    expect(percentToBps('0')).toBe(0);
    expect(percentToBps('99.99')).toBe(9999);
    expect(percentToBps('')).toBeNull();
    expect(percentToBps('100')).toBeNull();
    expect(percentToBps('abc')).toBeNull();
  });
});

describe('parseTaxForm', () => {
  it('builds a document from filled rows and ignores blank rows', () => {
    const parsed = parseTaxForm(
      form({ country_0: 'jp', rate_0: '10', inclusive_0: 'included' }),
      2,
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.document).toEqual({
      enabled: true,
      countries: [{ country: 'JP', rateBps: 1000, inclusive: true }],
    });
    expect(parsed.model.rows).toHaveLength(2);
    expect(parsed.model.revision).toBe(3);
  });

  it('blocks duplicates, invalid codes and rates', () => {
    expect(
      parseTaxForm(
        form({
          country_0: 'JP', rate_0: '10', inclusive_0: 'added',
          country_1: 'jp', rate_1: '5', inclusive_1: 'added',
        }),
        2,
      ).errors.map((e) => e.field),
    ).toContain('country');
    expect(parseTaxForm(form({ country_0: 'ZZ', rate_0: '10' }), 2).errors[0]?.field).toBe('country');
    expect(parseTaxForm(form({ country_0: 'JP', rate_0: 'nope' }), 2).errors[0]?.field).toBe('rateBps');
  });

  it('keeps typed rows when a structural add-rows action only re-renders', () => {
    const parsed = parseTaxForm(form({ country_0: 'US', rate_0: '8.25' }), 2);
    expect(parsed.model.rows[0]).toMatchObject({ country: 'US', rateValue: '8.25' });
    expect(parsed.document.countries).toEqual([{ country: 'US', rateBps: 825, inclusive: false }]);
  });

  it('renders a saved document back into the same editor shape', () => {
    const model = documentToForm({
      schema: 1,
      revision: 4,
      enabled: true,
      countries: [{ country: 'JP', rateBps: 1000, inclusive: true }],
    });
    expect(model.rows).toHaveLength(INITIAL_TAX_ROWS);
    expect(model.rows[0]).toMatchObject({ country: 'JP', rateValue: '10', included: true });
    expect(model.rows[1]).toMatchObject({ country: '', rateValue: '' });
  });
});
