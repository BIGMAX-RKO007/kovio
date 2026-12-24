import { describe, it, expect, vi } from 'vitest';
import {
  PAYPAL_LIVE_BASE_URL,
  PAYPAL_SANDBOX_BASE_URL,
  PayPalWebhookError,
  paypalApiBaseUrl,
  probePayPalOAuth,
} from './paypal';

describe('paypalApiBaseUrl', () => {
  it('defaults to the sandbox host', () => {
    expect(paypalApiBaseUrl('sandbox')).toBe(PAYPAL_SANDBOX_BASE_URL);
    expect(paypalApiBaseUrl('sandbox', '   ')).toBe(PAYPAL_SANDBOX_BASE_URL);
  });

  it('honours a sandbox override and trims trailing slashes', () => {
    expect(paypalApiBaseUrl('sandbox', 'http://127.0.0.1:4100/')).toBe('http://127.0.0.1:4100');
  });

  it('ignores the override in live mode', () => {
    expect(paypalApiBaseUrl('live', 'http://127.0.0.1:4100')).toBe(PAYPAL_LIVE_BASE_URL);
  });
});

describe('probePayPalOAuth', () => {
  it('posts client credentials to the matching host and accepts a token', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: 'tok', expires_in: 32400 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    const result = await probePayPalOAuth({
      clientId: 'cid',
      clientSecret: 'csec',
      mode: 'sandbox',
      baseUrlOverride: 'http://127.0.0.1:4100/',
      fetchImpl,
    });

    expect(result).toEqual({ ok: true, expiresIn: 32400 });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4100/v1/oauth2/token');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Basic ${btoa('cid:csec')}`);
    expect(init.body).toBe('grant_type=client_credentials');
  });

  it('rejects when PayPal refuses the credentials', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: 'invalid_client', error_description: 'Client Authentication failed' }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const result = await probePayPalOAuth({
      clientId: 'cid',
      clientSecret: 'wrong',
      mode: 'live',
      baseUrlOverride: 'http://127.0.0.1:1',
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('HTTP 401');
      expect(result.reason).toContain('Client Authentication failed');
    }
  });

  it('rejects a 200 response with no access token', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ expires_in: 10 }), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await probePayPalOAuth({
      clientId: 'cid',
      clientSecret: 'csec',
      mode: 'sandbox',
      fetchImpl,
    });

    expect(result).toEqual({ ok: false, reason: 'PayPal did not return an access token.' });
  });

  it('reports network errors instead of throwing', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connection refused');
    }) as unknown as typeof fetch;

    const result = await probePayPalOAuth({
      clientId: 'cid',
      clientSecret: 'csec',
      mode: 'sandbox',
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('Could not reach PayPal');
  });
});

describe('PayPalWebhookError', () => {
  it('carries its failure kind for route status mapping', () => {
    const err = new PayPalWebhookError('transient', 'verify API unavailable');
    expect(err).toBeInstanceOf(Error);
    expect(err.kind).toBe('transient');
    expect(err.message).toBe('verify API unavailable');
  });
});
