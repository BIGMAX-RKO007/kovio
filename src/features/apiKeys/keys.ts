import type { D1Database } from '@cloudflare/workers-types';
import { encryptSecret } from '../secrets/crypto.ts';
import { createApiKey } from './db.ts';

export const MAX_API_KEY_NAME = 80;
const KEY_ID_RE = /^key_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface CreatedApiKey {
  id: string;
  name: string;
  prefix: string;
  secret: string;
}

export function isApiKeyId(value: unknown): value is string {
  return typeof value === 'string' && KEY_ID_RE.test(value);
}

function generateSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const binary = [...bytes].map((byte) => String.fromCharCode(byte)).join('');
  const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return `kvo_sk_${encoded}`;
}

export async function createServiceApiKey(
  db: D1Database,
  kek: string | undefined,
  rawName: string,
): Promise<CreatedApiKey> {
  const name = rawName.trim();
  if (!name || name.length > MAX_API_KEY_NAME) {
    throw new Error(`Name must contain 1–${MAX_API_KEY_NAME} characters.`);
  }
  if (!kek) throw new Error('Set the SECRETS_KEK Worker secret before creating API keys.');

  const id = `key_${crypto.randomUUID()}`;
  const secret = generateSecret();
  const prefix = secret.slice(0, 15);
  await createApiKey(db, {
    id,
    name,
    prefix,
    encryptedSecret: await encryptSecret(kek, secret),
  });
  return { id, name, prefix, secret };
}
