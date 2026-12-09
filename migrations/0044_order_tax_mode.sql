-- 0044: fixed-rate tax snapshots.
--
-- orders.tax_cents already exists but carries no indication of whether the tax
-- was included in the listed price or added on top. The two new columns make
-- that distinction durable, so refunds, exports and emails can describe the
-- original amount correctly even after the tax configuration changes.
--
-- pending_payments needs the same snapshot: an in-app rail settles from that row
-- in a webhook with no cart context, so the tax mode must travel with it.
--
-- Defaults preserve the legacy meaning: every stored tax_cents to date came from
-- Stripe Tax (exclusive), so no backfill is required.

ALTER TABLE orders ADD COLUMN tax_rate_bps INTEGER;
ALTER TABLE orders ADD COLUMN tax_inclusive INTEGER NOT NULL DEFAULT 0;

ALTER TABLE pending_payments ADD COLUMN tax_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pending_payments ADD COLUMN tax_rate_bps INTEGER;
ALTER TABLE pending_payments ADD COLUMN tax_inclusive INTEGER NOT NULL DEFAULT 0;
