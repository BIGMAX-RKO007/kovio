import type { D1Database } from '@cloudflare/workers-types';

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  encrypted_secret: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export type ApiKeySummary = Omit<ApiKeyRow, 'encrypted_secret'>;

export interface CreateApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  encryptedSecret: string;
}

export async function listApiKeys(db: D1Database): Promise<ApiKeySummary[]> {
  const { results } = await db
    .prepare(
      'SELECT id, name, prefix, created_at, revoked_at, last_used_at FROM api_keys ORDER BY created_at DESC, id DESC LIMIT ?',
    )
    .bind(200)
    .all<ApiKeySummary>();
  return results ?? [];
}

export async function createApiKey(db: D1Database, record: CreateApiKeyRecord): Promise<void> {
  await db
    .prepare(
      'INSERT INTO api_keys (id, name, prefix, encrypted_secret) VALUES (?, ?, ?, ?)',
    )
    .bind(record.id, record.name, record.prefix, record.encryptedSecret)
    .run();
}

export async function findApiKeyById(db: D1Database, id: string): Promise<ApiKeyRow | null> {
  return db.prepare('SELECT * FROM api_keys WHERE id = ?').bind(id).first<ApiKeyRow>();
}

export async function revokeApiKey(db: D1Database, id: string, revokedAt: string): Promise<boolean> {
  const { meta } = await db
    .prepare(
      'UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    )
    .bind(revokedAt, id)
    .run();
  return meta.changes === 1;
}

export async function touchApiKey(db: D1Database, id: string, usedAt: string): Promise<void> {
  await db
    .prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(usedAt, id)
    .run();
}
