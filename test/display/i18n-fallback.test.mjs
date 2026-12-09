// Display-gate D5 non-screenshot check: runtime missing-translation fallback.
// Removing one key from the pt-BR dictionary (in-memory only, restored after)
// must fall back to the English text — never render the raw key. This proves
// the runtime chain in src/i18n/ui.ts, which i18n-check (key-set parity) cannot.
import { describe, expect, it } from 'vitest';
import { translate } from '../../src/i18n/ui.ts';
import en from '../../src/i18n/locales/en.ts';
import ptBR from '../../src/i18n/locales/pt-BR.ts';

describe('runtime missing-translation fallback', () => {
  it('falls back to en text when pt-BR lacks the key', () => {
    const key = 'store.order.total_line';
    const saved = ptBR[key];
    delete ptBR[key];
    try {
      const value = translate('pt-BR', key);
      expect(value).toBe(en[key]);
      expect(value).not.toBe(key);
      expect(value.length).toBeGreaterThan(0);
    } finally {
      ptBR[key] = saved;
    }
  });
});
