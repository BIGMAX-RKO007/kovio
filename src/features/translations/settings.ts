/**
 * Which fields of each storefront entity are translatable. The source-of-truth
 * value for every field lives on the entity's own table; these are the fields
 * the `translation` table is allowed to override.
 *
 * Medusa calls this `translation_settings`. For Kovio (single-tenant, small
 * field set) it lives in code rather than a DB table — keep it in sync with the
 * fields the admin translation UI offers to edit.
 */
export const TRANSLATABLE_FIELDS = {
  category: ['name'],
  // Source columns on `products` / `menu_items` (not the model-side names).
  product: ['name', 'description'],
  menu_item: ['label'],
  // Source columns on `pages`; legal/policy pages are the motivating case.
  page: ['title', 'body_markdown'],
} as const;

export type TranslatableReference = keyof typeof TRANSLATABLE_FIELDS;

export function translatableFields(reference: TranslatableReference): readonly string[] {
  return TRANSLATABLE_FIELDS[reference];
}
