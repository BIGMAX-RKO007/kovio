import { describe, it, expect } from 'vitest';
import { applyTranslations } from './apply';

interface Cat {
  id: number;
  name: string;
  slug: string;
}

const cats: Cat[] = [
  { id: 1, name: 'Apparel', slug: 'apparel' },
  { id: 2, name: 'Kitchen', slug: 'kitchen' },
];

describe('applyTranslations', () => {
  it('overrides declared fields when a translation row exists', () => {
    const tx = new Map([['1', { name: '衣料品' }]]);
    const out = applyTranslations(cats, (c) => c.id, ['name'], tx);
    expect(out[0].name).toBe('衣料品');
    // untranslated entity keeps original
    expect(out[1].name).toBe('Kitchen');
  });

  it('falls back to original values when no translation row exists', () => {
    const out = applyTranslations(cats, (c) => c.id, ['name'], new Map());
    expect(out.map((c) => c.name)).toEqual(['Apparel', 'Kitchen']);
  });

  it('only overrides declared fields — slug is never touched', () => {
    const tx = new Map([['1', { name: '衣料品', slug: 'should-not-apply' }]]);
    const out = applyTranslations(cats, (c) => c.id, ['name'], tx);
    expect(out[0].slug).toBe('apparel');
    expect(out[0].name).toBe('衣料品');
  });

  it('ignores empty / missing values in the translation row (fallback)', () => {
    const tx = new Map([['1', { name: '' }]]);
    const out = applyTranslations(cats, (c) => c.id, ['name'], tx);
    expect(out[0].name).toBe('Apparel');
  });

  it('returns the original object reference when nothing changes (no clone churn)', () => {
    const out = applyTranslations(cats, (c) => c.id, ['name'], new Map());
    expect(out[0]).toBe(cats[0]);
  });

  it('accepts string ids too', () => {
    const tx = new Map([['1', { name: '衣料品' }]]);
    const out = applyTranslations(cats, (c) => String(c.id), ['name'], tx);
    expect(out[0].name).toBe('衣料品');
  });
});
