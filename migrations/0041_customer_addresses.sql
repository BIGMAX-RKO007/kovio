-- 0041: customer address book (P1 Customer Portal).
-- Owned by the signed-in customer's email — the same key the magic-link session
-- carries. Every query is scoped by email so one customer can never read or
-- mutate another's rows (IDOR guard lives in features/account/addresses.ts).

CREATE TABLE IF NOT EXISTS customer_addresses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '',
  name        TEXT NOT NULL,
  line1       TEXT NOT NULL,
  line2       TEXT NOT NULL DEFAULT '',
  city        TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT '',
  postal      TEXT NOT NULL,
  country     TEXT NOT NULL,
  phone       TEXT NOT NULL DEFAULT '',
  is_default  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_customer_addresses_email
  ON customer_addresses(email);
