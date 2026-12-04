-- 0042: multi-currency display prices (P2 多币种).
--
-- `currency` is the selectable storefront currency and its rate against the
-- store's base currency (config.currency). `product_price` holds explicit
-- per-product, per-currency prices in THAT currency's minor units. An explicit
-- row wins; a product without one falls back to the base price converted at
-- `rate_to_base` (Medusa semantics: authored prices first, FX only as fallback).
--
-- Rates are relative to the base currency: 1 unit of base = rate_to_base units
-- of this currency. The cron in src/worker.ts refreshes the non-base rows.
CREATE TABLE IF NOT EXISTS currency (
  code         TEXT PRIMARY KEY,               -- ISO 4217, uppercase
  name         TEXT NOT NULL,
  symbol       TEXT NOT NULL DEFAULT '',
  rate_to_base REAL NOT NULL DEFAULT 1,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS product_price (
  product_id    INTEGER NOT NULL,
  currency_code TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents >= 0),
  PRIMARY KEY (product_id, currency_code)
);

CREATE INDEX IF NOT EXISTS idx_product_price_currency
  ON product_price(currency_code);

INSERT OR IGNORE INTO currency (code, name, symbol, rate_to_base) VALUES
  ('USD', 'US Dollar', '$', 1),
  ('EUR', 'Euro', '€', 0.92),
  ('JPY', 'Japanese Yen', '¥', 150),
  ('GBP', 'British Pound', '£', 0.79),
  ('CNY', 'Chinese Yuan', '¥', 7.2);
