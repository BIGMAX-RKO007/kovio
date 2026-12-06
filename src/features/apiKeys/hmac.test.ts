import { describe, expect, it } from 'vitest';
import {
  canonicalQuery,
  canonicalServiceRequest,
  sha256Hex,
  signServiceRequest,
  verifyServiceSignature,
  type ServiceSignatureInput,
} from './hmac.ts';

const SECRET = 'kovio-test-secret';
const FIXED_SIGNATURE = 'v1=1562cf581e7d2539460b067afb87c803e9e9d81f284eabc1f765bf81139cf245';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function input(overrides: Partial<ServiceSignatureInput> = {}): ServiceSignatureInput {
  return {
    keyId: 'key_test_01',
    method: 'get',
    pathname: '/api/service/products',
    query: new URLSearchParams('b=2&a=hello+world&a=hello%20world&b=1'),
    timestamp: '1735689600',
    nonce: 'nonce-1234567890',
    body: new Uint8Array(),
    ...overrides,
  };
}

describe('service HMAC canonicalization', () => {
  it('sorts by key and value without dropping duplicate query entries', () => {
    expect(canonicalQuery(input().query)).toBe('a=hello+world&a=hello+world&b=1&b=2');
  });

  it('hashes an empty body', async () => {
    expect(await sha256Hex(new Uint8Array())).toBe(EMPTY_SHA256);
  });

  it('matches the independently calculated canonical request', async () => {
    expect(await canonicalServiceRequest(input())).toBe(
      `KOVIO1\nkey_test_01\nGET\n/api/service/products\na=hello+world&a=hello+world&b=1&b=2\n1735689600\nnonce-1234567890\n${EMPTY_SHA256}`,
    );
  });

  it('matches the independently calculated HMAC signature', async () => {
    expect(await signServiceRequest(SECRET, input())).toBe(FIXED_SIGNATURE);
    expect(await verifyServiceSignature(SECRET, input(), FIXED_SIGNATURE)).toBe(true);
  });
});

describe('service HMAC rejection', () => {
  it('rejects the wrong secret', async () => {
    expect(await verifyServiceSignature('wrong-secret', input(), FIXED_SIGNATURE)).toBe(false);
  });

  it.each([
    ['method', input({ method: 'POST' })],
    ['pathname', input({ pathname: '/api/service/other' })],
    ['query', input({ query: new URLSearchParams('b=2&a=hello+world&a=hello%20world&b=2') })],
    ['body', input({ body: new TextEncoder().encode('{}') })],
    ['timestamp', input({ timestamp: '1735689601' })],
    ['nonce', input({ nonce: 'nonce-1234567891' })],
  ])('rejects a changed %s', async (_field, changed) => {
    expect(await verifyServiceSignature(SECRET, changed, FIXED_SIGNATURE)).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['missing version', FIXED_SIGNATURE.slice(3)],
    ['non-hex', `v1=${'z'.repeat(64)}`],
    ['short', 'v1=abcd'],
    ['uppercase hex', `v1=${FIXED_SIGNATURE.slice(3).toUpperCase()}`],
  ])('rejects a malformed signature: %s', async (_label, signature) => {
    expect(await verifyServiceSignature(SECRET, input(), signature)).toBe(false);
  });
});
