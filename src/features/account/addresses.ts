import type { D1Database } from '@cloudflare/workers-types';
import type { AddressValue } from './addressValidation';

/**
 * Customer address book storage. Rows are keyed by the customer's email (the
 * magic-link session identity), and EVERY statement filters on it — an id from
 * another account matches zero rows and is reported as not found.
 */
export interface CustomerAddress extends AddressValue {
  id: number;
  email: string;
  is_default: number;
  created_at: string;
}

const COLUMNS =
  'id, email, label, name, line1, line2, city, state, postal, country, phone, is_default, created_at';

/** A customer's addresses, default first, newest next. */
export async function listAddresses(db: D1Database, email: string): Promise<CustomerAddress[]> {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM customer_addresses WHERE email = ? ORDER BY is_default DESC, id DESC`,
    )
    .bind(email)
    .all<CustomerAddress>();
  return results ?? [];
}

/** Insert an address; the first one saved becomes the default. */
export async function createAddress(
  db: D1Database,
  email: string,
  value: AddressValue,
): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM customer_addresses WHERE email = ?')
    .bind(email)
    .first<{ n: number }>();
  const isDefault = (row?.n ?? 0) === 0 ? 1 : 0;
  const res = await db
    .prepare(
      `INSERT INTO customer_addresses
         (email, label, name, line1, line2, city, state, postal, country, phone, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      email,
      value.label,
      value.name,
      value.line1,
      value.line2,
      value.city,
      value.state,
      value.postal,
      value.country,
      value.phone,
      isDefault,
    )
    .run();
  return Number(res.meta.last_row_id ?? 0);
}

/** Delete one of the customer's addresses. False = not found / not theirs. */
export async function deleteAddress(
  db: D1Database,
  email: string,
  id: number,
): Promise<boolean> {
  const res = await db
    .prepare('DELETE FROM customer_addresses WHERE id = ? AND email = ?')
    .bind(id, email)
    .run();
  return Number(res.meta.changes ?? 0) > 0;
}

/**
 * Make one address the default and clear the flag on the rest. Ownership is
 * checked first so another customer's id cannot be promoted.
 */
export async function setDefaultAddress(
  db: D1Database,
  email: string,
  id: number,
): Promise<boolean> {
  const owned = await db
    .prepare('SELECT id FROM customer_addresses WHERE id = ? AND email = ?')
    .bind(id, email)
    .first<{ id: number }>();
  if (!owned) return false;
  await db.batch([
    db.prepare('UPDATE customer_addresses SET is_default = 0 WHERE email = ?').bind(email),
    db
      .prepare('UPDATE customer_addresses SET is_default = 1 WHERE id = ? AND email = ?')
      .bind(id, email),
  ]);
  return true;
}
