-- 0045: BRL display currency row (pt-BR locale default display, D6).
-- Rates are relative to the base currency (1 USD ≈ 5.4 BRL at seed time);
-- the rate-refresh cron keeps non-base rows current. Settlement stays USD.
INSERT OR IGNORE INTO currency (code, name, symbol, rate_to_base) VALUES
  ('BRL', 'Brazilian Real', 'R$', 5.4);
