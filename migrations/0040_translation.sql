-- 0040: generic translation table for localized entity fields (Medusa-inspired).
-- Stores per-locale field overrides for any storefront entity (category,
-- product, menu_item, ...). The source-of-truth value stays on the entity's own
-- table; this table carries only translations. A missing translation falls back
-- to the main-table value, so untranslated locales never render blank.

CREATE TABLE IF NOT EXISTS translation (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  reference     TEXT NOT NULL,          -- entity type: 'category' | 'product' | 'menu_item'
  reference_id  TEXT NOT NULL,          -- entity id, stored as string (entities use INTEGER ids)
  locale_code   TEXT NOT NULL,          -- 'ja' | 'en' | 'fr' | 'de' | 'it' | 'es' | 'pt-BR'
  translations  TEXT NOT NULL,          -- JSON object: {"name":"衣料品","description":"..."}
  status        TEXT NOT NULL DEFAULT 'published',  -- 'draft' hidden on storefront, 'published' shown
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One translation row per (entity, locale): re-saving an existing translation
-- is an UPDATE, not a second row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_translation_unique
  ON translation(reference, reference_id, locale_code);

-- Storefront lookup pattern: all translations for a reference + locale batch.
CREATE INDEX IF NOT EXISTS idx_translation_lookup
  ON translation(reference, locale_code);
