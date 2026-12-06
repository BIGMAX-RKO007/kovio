import type { D1Database } from '@cloudflare/workers-types';
import { decryptSecret } from '../secrets/crypto.ts';
import { findApiKeyById, touchApiKey } from './db.ts';
import { isApiKeyId } from './keys.ts';
import { verifyServiceSignature, type ServiceSignatureInput } from './hmac.ts';

export const SERVICE_AUTH_MAX_BODY_BYTES = 1024 * 1024;
const SERVICE_AUTH_WINDOW_SECONDS = 300;
const NONCE_TTL_SECONDS = 15 * 60;
const NONCE_RE = /^[A-Za-z0-9._~-]{16,128}$/;

export function isServiceApiPath(pathname: string): boolean {
  return pathname === '/api/service' || pathname.startsWith('/api/service/');
}

function failure(status: 400 | 401 | 413 | 503): Response {
  const message =
    status === 401
      ? 'Authentication required.'
      : status === 413
        ? 'Request body too large.'
        : status === 503
          ? 'Service authentication unavailable.'
          : 'Invalid request body.';
  return new Response(message, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'private, no-store',
    },
  });
}

/** Authenticate a service request; null means the request may continue. */
export async function authenticateServiceRequest(
  db: D1Database,
  request: Request,
  kek: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<Response | null> {
  if (!kek) return failure(503);

  const keyId = request.headers.get('x-kovio-key-id') ?? '';
  const timestamp = request.headers.get('x-kovio-timestamp') ?? '';
  const nonce = request.headers.get('x-kovio-nonce') ?? '';
  const signature = request.headers.get('x-kovio-signature') ?? '';
  if (!isApiKeyId(keyId) || !/^\d+$/.test(timestamp) || !NONCE_RE.test(nonce)) {
    return failure(401);
  }
  const timestampSeconds = Number(timestamp);
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(nowSeconds - timestampSeconds) > SERVICE_AUTH_WINDOW_SECONDS
  ) {
    return failure(401);
  }

  let key;
  try {
    key = await findApiKeyById(db, keyId);
  } catch {
    return failure(503);
  }
  if (!key || key.revoked_at !== null) return failure(401);
  const secret = await decryptSecret(kek, key.encrypted_secret);
  if (secret === null) return failure(503);

  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > SERVICE_AUTH_MAX_BODY_BYTES) {
    return failure(413);
  }

  let body: Uint8Array;
  try {
    body = new Uint8Array(await request.clone().arrayBuffer());
  } catch {
    return failure(400);
  }
  if (body.byteLength > SERVICE_AUTH_MAX_BODY_BYTES) return failure(413);

  const url = new URL(request.url);
  const input: ServiceSignatureInput = {
    keyId,
    method: request.method,
    pathname: url.pathname,
    query: url.searchParams,
    timestamp,
    nonce,
    body,
  };
  if (!(await verifyServiceSignature(secret, input, signature))) return failure(401);

  let claimed;
  try {
    const [, result] = await db.batch([
      db.prepare('DELETE FROM api_key_nonces WHERE expires_at <= ?').bind(nowSeconds),
      db
        .prepare(
          `INSERT INTO api_key_nonces (key_id, nonce, expires_at) VALUES (?, ?, ?)
           ON CONFLICT(key_id, nonce) DO NOTHING`,
        )
        .bind(keyId, nonce, nowSeconds + NONCE_TTL_SECONDS),
    ]);
    claimed = result.meta.changes === 1;
  } catch {
    return failure(503);
  }
  if (!claimed) return failure(401);

  try {
    await touchApiKey(db, keyId, new Date(nowSeconds * 1000).toISOString());
  } catch {
    return failure(503);
  }
  return null;
}
