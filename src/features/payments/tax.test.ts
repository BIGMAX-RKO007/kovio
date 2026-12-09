import { describe, expect, it } from 'vitest';
import { taxSnapshot, totalWithTax } from './tax';

describe('in-app rail tax totals', () => {
  const exclusive = taxSnapshot({ taxCents: 83, taxRateBps: 825, taxInclusive: false });
  const inclusive = taxSnapshot({ taxCents: 91, taxRateBps: 1000, taxInclusive: true });

  it('adds exclusive tax on top of goods and shipping', () => {
    expect(totalWithTax(1000, 500, exclusive)).toBe(1583);
  });

  it('does not add inclusive tax again', () => {
    expect(totalWithTax(1000, 500, inclusive)).toBe(1500);
  });

  it('treats a missing snapshot as zero tax on every rail', () => {
    expect(totalWithTax(1000, 500, taxSnapshot())).toBe(1500);
    expect(taxSnapshot()).toEqual({ taxCents: 0, taxRateBps: null, taxInclusive: false });
  });
});
