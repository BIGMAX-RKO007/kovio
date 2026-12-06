import { constantTimeEqual } from '../auth/session.ts';

export interface ServiceSignatureInput {
  keyId: string;
  method: string;
  pathname: string;
  query: URLSearchParams;
  timestamp: string;
  nonce: string;
  body: Uint8Array;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalQuery(query: URLSearchParams): string {
  const sorted = [...query.entries()].sort(
    ([aKey, aValue], [bKey, bValue]) => compareStrings(aKey, bKey) || compareStrings(aValue, bValue),
  );
  return new URLSearchParams(sorted).toString();
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(body: Uint8Array): Promise<string> {
  const bytes = new Uint8Array(body.byteLength);
  bytes.set(body);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export async function canonicalServiceRequest(input: ServiceSignatureInput): Promise<string> {
  return [
    'KOVIO1',
    input.keyId,
    input.method.toUpperCase(),
    input.pathname,
    canonicalQuery(input.query),
    input.timestamp,
    input.nonce,
    await sha256Hex(input.body),
  ].join('\n');
}

export async function signServiceRequest(
  secret: string,
  input: ServiceSignatureInput,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(await canonicalServiceRequest(input)),
  );
  return `v1=${hex(new Uint8Array(signature))}`;
}

export async function verifyServiceSignature(
  secret: string,
  input: ServiceSignatureInput,
  signature: string,
): Promise<boolean> {
  if (!/^v1=[0-9a-f]{64}$/.test(signature)) return false;
  return constantTimeEqual(signature, await signServiceRequest(secret, input));
}