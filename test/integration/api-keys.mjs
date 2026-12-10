import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { createServiceApiKey } from '../../src/features/apiKeys/keys.ts';
import { authenticateServiceRequest } from '../../src/features/apiKeys/serviceAuth.ts';
import { findApiKeyById, listApiKeys, revokeApiKey } from '../../src/features/apiKeys/db.ts';
import { signServiceRequest } from '../../src/features/apiKeys/hmac.ts';

const mf = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("ok") } }',
  compatibilityDate: '2026-07-20',
  d1Databases: ['DB'],
});
const db = await mf.getD1Database('DB');
const migration = readFileSync(new URL('../../migrations/0043_api_keys.sql', import.meta.url), 'utf8');
for (const statement of migration
  .replace(/\r\n?/g, '\n')
  .split('\n')
  .map((line) => line.replace(/^\s*--.*$/, ''))
  .join('\n')
  .split(';')
  .map((statement) => statement.replace(/\n\s*/g, ' ').trim())
  .filter(Boolean)) {
  await db.exec(`${statement};`);
}

const KEK = 'integration-test-kek';
const NOW = 1735689600;
const encoder = new TextEncoder();
let nonceCounter = 0;
const created = await createServiceApiKey(db, KEK, 'Integration test');

async function requestFor({
  keyId = created.id,
  secret = created.secret,
  timestamp = NOW,
  nonce = `integration-nonce-${++nonceCounter}`,
  method = 'GET',
  body = '',
  signedBody = body,
  signature: suppliedSignature,
} = {}) {
  const url = new URL('http://service.test/api/service/products?b=2&a=hello+world&a=hello%20world&b=1');
  const signature =
    suppliedSignature ??
    (await signServiceRequest(secret, {
      keyId,
      method,
      pathname: url.pathname,
      query: url.searchParams,
      timestamp: String(timestamp),
      nonce,
      body: encoder.encode(signedBody),
    }));
  return new Request(url, {
    method,
    body: method === 'GET' ? undefined : body,
    headers: {
      'x-kovio-key-id': keyId,
      'x-kovio-timestamp': String(timestamp),
      'x-kovio-nonce': nonce,
      'x-kovio-signature': signature,
    },
  });
}

async function statusFor(request, kek = KEK) {
  return (await authenticateServiceRequest(db, request, kek, NOW))?.status ?? 200;
}

assert.equal(created.secret.startsWith('kvo_sk_'), true);
const stored = await findApiKeyById(db, created.id);
assert.notEqual(stored.encrypted_secret, created.secret);
assert.equal(Object.hasOwn((await listApiKeys(db))[0], 'encrypted_secret'), false);

assert.equal(await statusFor(await requestFor()), 200, 'valid signature');
assert.equal((await findApiKeyById(db, created.id)).last_used_at !== null, true, 'last_used_at');
assert.equal(await statusFor(new Request('http://service.test/api/service/products')), 401, 'missing headers');
assert.equal(await statusFor(await requestFor({ secret: 'wrong-secret' })), 401, 'wrong secret');
assert.equal(await statusFor(await requestFor({ timestamp: NOW - 301 })), 401, 'expired timestamp');
assert.equal(await statusFor(await requestFor({ timestamp: NOW + 301 })), 401, 'future timestamp');
assert.equal(
  await statusFor(await requestFor({ signature: `v1=${'0'.repeat(64)}` })),
  401,
  'bad signature',
);
assert.equal(
  await statusFor(await requestFor({ method: 'POST', body: '{}', signedBody: '{"changed":true}' })),
  401,
  'changed body',
);
assert.equal(await statusFor(await requestFor(), ''), 503, 'missing KEK fails closed');
assert.equal(await statusFor(await requestFor(), 'wrong-kek'), 503, 'wrong KEK fails closed');

const replay = await requestFor();
assert.equal(await statusFor(replay), 200, 'first nonce use');
assert.equal(await statusFor(replay), 401, 'same nonce replay');

const concurrentNonce = `integration-nonce-${++nonceCounter}`;
const concurrent = await Promise.all([
  statusFor(await requestFor({ nonce: concurrentNonce })),
  statusFor(await requestFor({ nonce: concurrentNonce })),
]);
assert.deepEqual(concurrent.sort(), [200, 401], 'concurrent nonce claim has one winner');

const oversized = new Uint8Array(1024 * 1024 + 1).toString();
assert.equal(
  await statusFor(await requestFor({ method: 'POST', body: oversized })),
  413,
  'body size limit',
);

assert.equal(await revokeApiKey(db, created.id, new Date(NOW * 1000).toISOString()), true);
assert.equal(await statusFor(await requestFor()), 401, 'revoked key');
assert.equal(await revokeApiKey(db, created.id, new Date().toISOString()), false, 'double revoke');

await mf.dispose();
console.log('API key integration checks passed.');
