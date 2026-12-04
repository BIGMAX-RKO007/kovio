import { describe, it, expect } from 'vitest';
import { validateAddress } from './addressValidation';

const valid = {
  name: 'Ada Lovelace',
  line1: '12 Analytical St',
  city: 'London',
  postal: 'N1 9GU',
  country: 'gb',
};

describe('validateAddress', () => {
  it('accepts a minimal valid address and normalizes it', () => {
    const r = validateAddress({ ...valid, name: '  Ada Lovelace  ', country: ' gb ' });
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual({});
    expect(r.value.name).toBe('Ada Lovelace');
    expect(r.value.country).toBe('GB');
    expect(r.value.label).toBe('');
    expect(r.value.phone).toBe('');
  });

  it('requires name, line1, city, postal, country', () => {
    const r = validateAddress({});
    expect(r.ok).toBe(false);
    expect(r.errors).toMatchObject({
      name: 'required',
      line1: 'required',
      city: 'required',
      postal: 'required',
      country: 'required',
    });
  });

  it('rejects an invalid country code', () => {
    expect(validateAddress({ ...valid, country: 'USA' }).errors.country).toBe('invalid');
    expect(validateAddress({ ...valid, country: '1A' }).errors.country).toBe('invalid');
    expect(validateAddress({ ...valid, country: 'us' }).ok).toBe(true);
  });

  it('enforces max lengths', () => {
    const r = validateAddress({ ...valid, name: 'x'.repeat(101), line1: 'y'.repeat(201) });
    expect(r.errors.name).toBe('too_long');
    expect(r.errors.line1).toBe('too_long');
    expect(validateAddress({ ...valid, postal: '1'.repeat(21) }).errors.postal).toBe('too_long');
    expect(validateAddress({ ...valid, label: 'l'.repeat(51) }).errors.label).toBe('too_long');
  });

  it('validates the optional phone only when present', () => {
    expect(validateAddress({ ...valid, phone: '' }).ok).toBe(true);
    expect(validateAddress({ ...valid, phone: '+44 20 7946 0958' }).ok).toBe(true);
    expect(validateAddress({ ...valid, phone: '(555) 123-4567' }).ok).toBe(false);
    expect(validateAddress({ ...valid, phone: 'abc' }).errors.phone).toBe('invalid');
  });

  it('never throws on missing fields', () => {
    expect(() => validateAddress({})).not.toThrow();
  });
});
