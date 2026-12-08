import { describe, it, expect } from 'vitest';
import { REGION_OPTIONS, isRegionToken, expandDestinationTokens } from './regions.ts';
import { COUNTRY_CODES } from './countries.ts';

describe('Shipping Regions and Shortcuts', () => {
  it('has valid and exhaustive region definitions', () => {
    expect(REGION_OPTIONS.length).toBeGreaterThan(0);
    for (const region of REGION_OPTIONS) {
      expect(region.token).toBeTruthy();
      expect(region.codes.length).toBeGreaterThan(0);
      for (const code of region.codes) {
        expect(COUNTRY_CODES).toContain(code);
      }
    }
  });

  it('correctly identifies region tokens case-insensitively', () => {
    expect(isRegionToken('Asia')).toBe(true);
    expect(isRegionToken('  asia  ')).toBe(true);
    expect(isRegionToken('EUROPE')).toBe(true);
    expect(isRegionToken('Southeast Asia')).toBe(true);
    expect(isRegionToken('US')).toBe(false);
    expect(isRegionToken('*')).toBe(false);
    expect(isRegionToken('InvalidRegion')).toBe(false);
  });

  it('expands destination tokens into unique ISO country codes', () => {
    const expanded = expandDestinationTokens(['US', 'Asia', 'US']);
    expect(expanded[0]).toBe('US');
    // US should not be duplicated even if included in Asia or explicitly listed twice
    const usOccurrences = expanded.filter((c) => c === 'US').length;
    expect(usOccurrences).toBe(1);

    // Check that Asia contains known codes like JP, CN
    expect(expanded).toContain('JP');
    expect(expanded).toContain('CN');
  });

  it('passes through unknown tokens and catch-all * as-is for downstream validation', () => {
    const expanded = expandDestinationTokens(['JP', 'UNKNOWN_TOKEN', '*']);
    expect(expanded).toContain('JP');
    expect(expanded).toContain('UNKNOWN_TOKEN');
    expect(expanded).toContain('*');
  });

  it('expands Southeast Asia correctly', () => {
    const seAsia = REGION_OPTIONS.find((r) => r.token === 'Southeast Asia');
    expect(seAsia).toBeDefined();
    const expanded = expandDestinationTokens(['Southeast Asia']);
    expect(expanded).toContain('SG');
    expect(expanded).toContain('TH');
    expect(expanded).toContain('VN');
    expect(expanded.length).toBe(seAsia!.codes.length);
  });
});
