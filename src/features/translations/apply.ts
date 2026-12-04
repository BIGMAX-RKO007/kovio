/**
 * Apply a translations map over a list of entities. Returns new objects; only
 * the declared fields are overridden. Any field missing from the translation
 * row (or absent / empty) keeps its original value — graceful fallback to the
 * source table, so untranslated locales never render blank.
 *
 * `fields` is `string[]` (not `keyof T[]`) so the shared translatable-fields
 * registry can feed it without per-entity generic gymnastics; the field names
 * are validated by callers / the registry, and only string values are applied.
 *
 * Pure function: no DB, no locale logic. Easy to unit-test.
 */
export function applyTranslations<T extends object>(
  entities: readonly T[],
  getId: (entity: T) => string | number,
  fields: readonly string[],
  translations: Map<string, Record<string, string>>,
): T[] {
  return entities.map((entity) => {
    const row = translations.get(String(getId(entity)));
    if (!row) return entity;
    const overrides: Partial<T> = {};
    let changed = false;
    for (const field of fields) {
      const value = row[field];
      if (typeof value === 'string' && value.length > 0) {
        overrides[field as keyof T] = value as T[keyof T];
        changed = true;
      }
    }
    return changed ? { ...entity, ...overrides } : entity;
  });
}
