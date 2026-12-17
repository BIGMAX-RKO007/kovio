-- Seed category name translations for all 7 locales.
-- The main `categories.name` stays the English source of truth; these rows
-- override `name` per locale. Missing translations fall back to English, so
-- this file only needs to cover locales we want explicitly localized (here:
-- all 7, including en == source for completeness).
--
-- Re-running is safe: ON CONFLICT updates in place.

INSERT INTO translation (reference, reference_id, locale_code, translations, status) VALUES
  ('category', '1', 'ja',     '{"name":"衣料品"}',           'published'),
  ('category', '4', 'ja',     '{"name":"電子機器"}',           'published'),
  ('category', '5', 'ja',     '{"name":"ホーム＆リビング"}',     'published'),
  ('category', '2', 'ja',     '{"name":"キッチン"}',           'published'),
  ('category', '3', 'ja',     '{"name":"アウトドア"}',          'published'),
  ('category', '6', 'ja',     '{"name":"文房具"}',            'published'),

  ('category', '1', 'en',     '{"name":"Apparel"}',          'published'),
  ('category', '4', 'en',     '{"name":"Electronics"}',      'published'),
  ('category', '5', 'en',     '{"name":"Home & Living"}',    'published'),
  ('category', '2', 'en',     '{"name":"Kitchen"}',          'published'),
  ('category', '3', 'en',     '{"name":"Outdoors"}',         'published'),
  ('category', '6', 'en',     '{"name":"Stationery"}',       'published'),

  ('category', '1', 'fr',     '{"name":"Vêtements"}',        'published'),
  ('category', '4', 'fr',     '{"name":"Électronique"}',     'published'),
  ('category', '5', 'fr',     '{"name":"Maison & Déco"}',    'published'),
  ('category', '2', 'fr',     '{"name":"Cuisine"}',          'published'),
  ('category', '3', 'fr',     '{"name":"Plein air"}',        'published'),
  ('category', '6', 'fr',     '{"name":"Papeterie"}',        'published'),

  ('category', '1', 'de',     '{"name":"Bekleidung"}',       'published'),
  ('category', '4', 'de',     '{"name":"Elektronik"}',       'published'),
  ('category', '5', 'de',     '{"name":"Wohnen"}',           'published'),
  ('category', '2', 'de',     '{"name":"Küche"}',            'published'),
  ('category', '3', 'de',     '{"name":"Outdoor"}',          'published'),
  ('category', '6', 'de',     '{"name":"Schreibwaren"}',     'published'),

  ('category', '1', 'it',     '{"name":"Abbigliamento"}',    'published'),
  ('category', '4', 'it',     '{"name":"Elettronica"}',      'published'),
  ('category', '5', 'it',     '{"name":"Casa & Living"}',    'published'),
  ('category', '2', 'it',     '{"name":"Cucina"}',           'published'),
  ('category', '3', 'it',     '{"name":"Outdoor"}',          'published'),
  ('category', '6', 'it',     '{"name":"Cancelleria"}',      'published'),

  ('category', '1', 'es',     '{"name":"Ropa"}',             'published'),
  ('category', '4', 'es',     '{"name":"Electrónica"}',      'published'),
  ('category', '5', 'es',     '{"name":"Hogar"}',            'published'),
  ('category', '2', 'es',     '{"name":"Cocina"}',           'published'),
  ('category', '3', 'es',     '{"name":"Exteriores"}',       'published'),
  ('category', '6', 'es',     '{"name":"Papelería"}',        'published'),

  ('category', '1', 'pt-BR',  '{"name":"Roupas"}',           'published'),
  ('category', '4', 'pt-BR',  '{"name":"Eletrônicos"}',      'published'),
  ('category', '5', 'pt-BR',  '{"name":"Casa"}',             'published'),
  ('category', '2', 'pt-BR',  '{"name":"Cozinha"}',          'published'),
  ('category', '3', 'pt-BR',  '{"name":"Ar livre"}',         'published'),
  ('category', '6', 'pt-BR',  '{"name":"Papelaria"}',        'published')
ON CONFLICT(reference, reference_id, locale_code)
DO UPDATE SET translations = excluded.translations, status = excluded.status, updated_at = datetime('now');
