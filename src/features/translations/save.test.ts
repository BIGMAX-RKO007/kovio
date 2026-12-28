import { describe, expect, it } from 'vitest';
import { parseTranslationSubmit } from './save';

describe('parseTranslationSubmit', () => {
  it('rejects an unknown reference type', () => {
    const result = parseTranslationSubmit({
      reference: 'order',
      locale: 'ja',
      values: { name: 'x' },
    });
    expect(result.ok).toBe(false);
  });

  it('rejects an unknown locale', () => {
    const result = parseTranslationSubmit({
      reference: 'category',
      locale: 'zh',
      values: { name: 'x' },
    });
    expect(result.ok).toBe(false);
  });

  it('accepts the default locale (ja) — source text is English', () => {
    const result = parseTranslationSubmit({
      reference: 'category',
      locale: 'ja',
      values: { name: '衣料品' },
    });
    expect(result.ok).toBe(true);
  });

  it('keeps only whitelisted fields and trims them', () => {
    const result = parseTranslationSubmit({
      reference: 'category',
      locale: 'ja',
      values: { name: '  衣料品  ', injected: 'DROP TABLE translation' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.fields).toEqual({ name: '衣料品' });
    expect('injected' in result.data.fields).toBe(false);
  });

  it('flags an all-blank submission so the caller can delete the row', () => {
    const result = parseTranslationSubmit({
      reference: 'category',
      locale: 'ja',
      values: { name: '   ' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.empty).toBe(true);
  });

  it('treats missing fields as blank, not a crash', () => {
    const result = parseTranslationSubmit({
      reference: 'product',
      locale: 'fr',
      values: {},
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.empty).toBe(true);
    expect(result.data.fields).toEqual({ name: '', description: '' });
  });

  it('accepts product name + description and a hyphenated locale', () => {
    const result = parseTranslationSubmit({
      reference: 'product',
      locale: 'pt-BR',
      values: { name: 'Caneca', description: 'Uma caneca.' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.locale).toBe('pt-BR');
    expect(result.data.empty).toBe(false);
    expect(result.data.fields).toEqual({ name: 'Caneca', description: 'Uma caneca.' });
  });

  it('accepts page title + body_markdown and drops other fields', () => {
    const result = parseTranslationSubmit({
      reference: 'page',
      locale: 'ja',
      values: { title: 'プライバシー', body_markdown: '本文です。', slug: 'DROP-ME' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.reference).toBe('page');
    expect(result.data.empty).toBe(false);
    expect(result.data.fields).toEqual({ title: 'プライバシー', body_markdown: '本文です。' });
  });

  it('marks a partially filled product as not empty', () => {
    const result = parseTranslationSubmit({
      reference: 'product',
      locale: 'de',
      values: { name: 'Tasse', description: '' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.empty).toBe(false);
  });
});
