import { describe, it, expect, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import type { CreateCheckoutParams } from './provider';
import type { PendingPayment } from './lightning/pending';
import {
  PAYPAL_LIVE_BASE_URL,
  PAYPAL_SANDBOX_BASE_URL,
  PAYPAL_LOCALES,
  PayPalApiError,
  PayPalWebhookError,
  createPayPalProvider,
  formatPayPalAmount,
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

  it('rejects non-Latin1 credential input instead of throwing (btoa guard)', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const result = await probePayPalOAuth({
      clientId: 'cid',
      clientSecret: '密钥secret',
      mode: 'sandbox',
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('invalid characters');
    expect(fetchImpl).not.toHaveBeenCalled();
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

// ---------------------------------------------------------------------------
// B2 runtime provider
// ---------------------------------------------------------------------------

function fakeDb(seed: PendingPayment[] = []): { db: D1Database; pendingRuns: unknown[][] } {
  const pendingRuns: unknown[][] = [];
  const pending = [...seed];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.includes('FROM pending_payments WHERE payment_hash = ?')) {
                return pending.find((row) => row.payment_hash === args[0]) ?? null;
              }
              if (sql.includes('FROM pending_payments WHERE public_id = ?')) {
                return pending.find((row) => row.public_id === args[0]) ?? null;
              }
              // getSetting('store_name') → unset, so brand_name falls back to host.
              return null;
            },
            async run() {
              if (sql.includes('INSERT INTO pending_payments')) pendingRuns.push(args);
              return { success: true };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { db, pendingRuns };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function checkoutParams(overrides: Partial<CreateCheckoutParams> = {}): CreateCheckoutParams {
  return {
    lineItems: [{ name: 'Widget', amountCents: 1000, currency: 'usd', quantity: 2 }],
    successUrl: 'https://shop.example.com/ja/order/tok_1',
    cancelUrl: 'https://shop.example.com/ja/cart',
    locale: 'ja',
    metadata: { public_id: 'ord_1', reservation_id: 'ord_1' },
    orderItemsJson: '[{"id":1,"q":2,"n":"Widget","p":1000}]',
    ...overrides,
  };
}

function pendingPayment(overrides: Partial<PendingPayment> = {}): PendingPayment {
  return {
    id: 1,
    public_id: 'ord_1',
    payment_hash: 'ORDER_1',
    backend: 'paypal',
    bolt11: null,
    amount_sat: null,
    amount_total_cents: 10000,
    currency: 'USD',
    email: 'buyer@example.com',
    items: '[{"id":1,"q":1,"n":"Widget","p":10000}]',
    shipping_cents: 0,
    tax_cents: 0,
    tax_rate_bps: null,
    tax_inclusive: 0,
    shipping_label: null,
    shipping_weight_grams: null,
    delivery_method: null,
    ship_address: null,
    reservation_id: 'ord_1',
    status: 'pending',
    expires_at: null,
    created_at: '2026-01-01 00:00:00',
    ...overrides,
  };
}

function webhookHeaders(): Headers {
  return new Headers({
    'paypal-transmission-id': 'transmission-1',
    'paypal-transmission-sig': 'signature-1',
    'paypal-transmission-time': '2026-01-01T00:00:00Z',
    'paypal-cert-url': 'https://api-m.sandbox.paypal.com/cert.pem',
    'paypal-auth-algo': 'SHA256withRSA',
  });
}

let webhookProviderSeq = 0;
function webhookProvider(db: D1Database, fetchImpl: typeof fetch) {
  webhookProviderSeq += 1;
  return createPayPalProvider({
    db,
    clientId: `cid-webhook-${webhookProviderSeq}`,
    clientSecret: 'csec',
    webhookId: 'wh',
    mode: 'sandbox',
    fetchImpl,
  });
}

function stubPayPalFetch(
  handler: (url: string, init?: RequestInit) => Response | undefined,
): typeof fetch {
  return vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/oauth2/token')) {
      return jsonResponse({ access_token: 'tok-webhook', expires_in: 3600 });
    }
    const response = handler(url, init);
    if (response) return response;
    throw new Error(`Unexpected URL ${url}`);
  }) as unknown as typeof fetch;
}

const verifySuccess = () => jsonResponse({ verification_status: 'SUCCESS' });

describe('formatPayPalAmount / PAYPAL_LOCALES', () => {
  it('formats decimal, zero-decimal and 3-decimal minor units without float errors', () => {
    expect(formatPayPalAmount(1234, 'USD')).toBe('12.34');
    expect(formatPayPalAmount(100000000001, 'USD')).toBe('1000000000.01');
    expect(formatPayPalAmount(1500, 'JPY')).toBe('1500');
    expect(formatPayPalAmount(0, 'USD')).toBe('0.00');
    expect(formatPayPalAmount(1234, 'BHD')).toBe('1.234');
  });

  it('maps all seven locales to B0-verified hyphenated values', () => {
    expect(PAYPAL_LOCALES).toEqual({
      ja: 'ja-JP',
      en: 'en-US',
      fr: 'fr-FR',
      de: 'de-DE',
      it: 'it-IT',
      es: 'es-ES',
      'pt-BR': 'pt-BR',
    });
  });
});

describe('createPayPalProvider.createCheckout', () => {
  it('builds an Orders v2 payload with breakdown, NO_SHIPPING, locale and pending snapshot', async () => {
    const { db, pendingRuns } = fakeDb();
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl = vi.fn(async (input: any, init?: any) => {
      calls.push([String(input), init]);
      const url = String(input);
      if (url.endsWith('/v1/oauth2/token')) {
        return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      }
      if (url.endsWith('/v2/checkout/orders')) {
        return jsonResponse({
          id: 'PAYPAL_ORDER_1',
          links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/checkoutnow?token=PAYPAL_ORDER_1' }],
        }, 201);
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const provider = createPayPalProvider({
      db, clientId: 'cid-checkout-1', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    const result = await provider.createCheckout(checkoutParams({
      selectedShipping: {
        label: 'Standard', amountCents: 500, weightGrams: 100,
        deliveryMethod: 'shipping',
        address: { name: 'A', line1: '1 St', line2: null, city: 'Tokyo', state: null, postal: '100', country: 'JP' },
        email: 'a@example.com',
      },
      selectedTax: { taxCents: 250, taxRateBps: 1000, taxInclusive: false },
    }));

    expect(result.url).toBe('https://www.sandbox.paypal.com/checkoutnow?token=PAYPAL_ORDER_1');
    const [, orderInit] = calls.find(([u]) => u.endsWith('/v2/checkout/orders'))!;
    expect(orderInit?.headers).toMatchObject({ 'PayPal-Request-Id': 'ord_1', Authorization: 'Bearer tok' });
    const body = JSON.parse(orderInit?.body as string);
    expect(body.intent).toBe('CAPTURE');
    expect(body.purchase_units[0]).toMatchObject({
      custom_id: 'ord_1',
      invoice_id: 'ord_1',
      amount: {
        currency_code: 'USD',
        value: '27.50',
        breakdown: {
          item_total: { currency_code: 'USD', value: '20.00' },
          shipping: { currency_code: 'USD', value: '5.00' },
          tax_total: { currency_code: 'USD', value: '2.50' },
        },
      },
      items: [{ name: 'Widget', quantity: '2', unit_amount: { currency_code: 'USD', value: '10.00' } }],
    });
    expect(body.application_context).toMatchObject({
      shipping_preference: 'NO_SHIPPING',
      user_action: 'PAY_NOW',
      locale: 'ja-JP',
      return_url: 'https://shop.example.com/ja/order/tok_1',
      cancel_url: 'https://shop.example.com/ja/cart',
    });
    expect(pendingRuns).toHaveLength(1);
    // bind args: publicId, paymentHash, backend, ..., amountTotalCents, currency, email, itemsJson, ...
    expect(pendingRuns[0].slice(0, 3)).toEqual(['ord_1', 'PAYPAL_ORDER_1', 'paypal']);
    expect(pendingRuns[0][5]).toBe(2750);
    expect(pendingRuns[0][6]).toBe('USD');
    expect(pendingRuns[0][7]).toBe('a@example.com');
  });

  it('omits zero shipping and inclusive tax from the breakdown', async () => {
    const { db } = fakeDb();
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl = vi.fn(async (input: any, init?: any) => {
      calls.push([String(input), init]);
      if (String(input).endsWith('/v1/oauth2/token')) return jsonResponse({ access_token: 'tok2', expires_in: 3600 });
      return jsonResponse({
        id: 'PAYPAL_ORDER_2',
        links: [{ rel: 'payer-action', href: 'https://www.sandbox.paypal.com/pay/PAYPAL_ORDER_2' }],
      }, 201);
    }) as unknown as typeof fetch;

    const provider = createPayPalProvider({
      db, clientId: 'cid-checkout-2', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    const result = await provider.createCheckout(checkoutParams({
      locale: 'pt-BR',
      selectedTax: { taxCents: 200, taxRateBps: 1000, taxInclusive: true },
      metadata: { public_id: 'ord_2', reservation_id: 'ord_2' },
    }));

    expect(result.url).toBe('https://www.sandbox.paypal.com/pay/PAYPAL_ORDER_2');
    const body = JSON.parse(calls.find(([u]) => u.endsWith('/v2/checkout/orders'))![1]!.body as string);
    expect(body.purchase_units[0].amount).toEqual({
      currency_code: 'USD',
      value: '20.00',
      breakdown: { item_total: { currency_code: 'USD', value: '20.00' } },
    });
    expect(body.application_context.locale).toBe('pt-BR');
  });

  it('supports zero-decimal JPY and truncates item names to 127 chars', async () => {
    const { db } = fakeDb();
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl = vi.fn(async (input: any, init?: any) => {
      calls.push([String(input), init]);
      if (String(input).endsWith('/v1/oauth2/token')) return jsonResponse({ access_token: 'tok3', expires_in: 3600 });
      return jsonResponse({ id: 'PAYPAL_ORDER_3', links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/approve/3' }] }, 201);
    }) as unknown as typeof fetch;

    const provider = createPayPalProvider({
      db, clientId: 'cid-checkout-3', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await provider.createCheckout(checkoutParams({
      lineItems: [{ name: 'あ'.repeat(200), amountCents: 1500, currency: 'jpy', quantity: 3 }],
      selectedTax: { taxCents: 150, taxRateBps: 1000, taxInclusive: false },
      metadata: { public_id: 'ord_3' },
    }));

    const body = JSON.parse(calls.find(([u]) => u.endsWith('/v2/checkout/orders'))![1]!.body as string);
    expect(body.purchase_units[0].amount).toEqual({
      currency_code: 'JPY',
      value: '4650',
      breakdown: {
        item_total: { currency_code: 'JPY', value: '4500' },
        tax_total: { currency_code: 'JPY', value: '150' },
      },
    });
    expect(body.purchase_units[0].items[0].name).toHaveLength(127);
  });

  it('throws when neither approve nor payer-action link is present', async () => {
    const { db } = fakeDb();
    const fetchImpl = vi.fn(async (input: any) =>
      String(input).endsWith('/v1/oauth2/token')
        ? jsonResponse({ access_token: 'tok4', expires_in: 3600 })
        : jsonResponse({ id: 'PAYPAL_ORDER_4', links: [{ rel: 'self', href: 'https://api-m.sandbox.paypal.com/self' }] }, 201),
    ) as unknown as typeof fetch;

    const provider = createPayPalProvider({
      db, clientId: 'cid-checkout-4', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await expect(provider.createCheckout(checkoutParams({ metadata: { public_id: 'ord_4' } })))
      .rejects.toThrow(/no approve link/);
  });

  it('caches the OAuth token across calls and refreshes once on 401', async () => {
    const { db } = fakeDb();
    let tokenN = 0;
    let orderCalls = 0;
    const fetchImpl = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/v1/oauth2/token')) {
        tokenN++;
        return jsonResponse({ access_token: `tok-${tokenN}`, expires_in: 3600 });
      }
      orderCalls++;
      if (orderCalls === 2) return jsonResponse({ error: 'invalid_token' }, 401);
      return jsonResponse({
        id: `PAYPAL_ORDER_${orderCalls}`,
        links: [{ rel: 'approve', href: `https://www.sandbox.paypal.com/approve/${orderCalls}` }],
      }, 201);
    }) as unknown as typeof fetch;

    const provider = createPayPalProvider({
      db, clientId: 'cid-checkout-5', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await provider.createCheckout(checkoutParams({ metadata: { public_id: 'ord_5a' } }));
    await provider.createCheckout(checkoutParams({ metadata: { public_id: 'ord_5b' } }));
    expect(tokenN).toBe(2); // first token cached, 401 forced one refresh
  });
});

describe('createPayPalProvider OAuth errors', () => {
  it('throws PayPalApiError (not PayPalWebhookError) on token failure', async () => {
    const { db } = fakeDb();
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'invalid_client' }, 401)) as unknown as typeof fetch;
    const provider = createPayPalProvider({
      db, clientId: 'cid-oauth-fail', clientSecret: 'bad', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await expect(provider.createCheckout(checkoutParams()))
      .rejects.toBeInstanceOf(PayPalApiError);
  });
});

describe('createPayPalProvider.verifyWebhook (B3)', () => {
  it('rejects malformed payloads and missing transmission headers before any API call', async () => {
    const { db } = fakeDb();
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const provider = webhookProvider(db, fetchImpl);
    await expect(provider.verifyWebhook('not json', webhookHeaders())).rejects.toMatchObject({
      kind: 'signature',
    });
    await expect(
      provider.verifyWebhook(JSON.stringify({ event_type: 'PAYMENT.CAPTURE.PENDING' }), new Headers()),
    ).rejects.toMatchObject({ kind: 'signature' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps verify API 400/FAILURE to signature and 429 to transient', async () => {
    const cases: Array<[() => Response, string]> = [
      [() => jsonResponse({ name: 'INVALID_REQUEST' }, 400), 'signature'],
      [() => jsonResponse({ verification_status: 'FAILURE' }), 'signature'],
      [() => jsonResponse({ error: 'slow down' }, 429), 'transient'],
    ];
    for (const [response, kind] of cases) {
      const { db } = fakeDb();
      const fetchImpl = stubPayPalFetch((url) =>
        url.endsWith('/v1/notifications/verify-webhook-signature') ? response() : undefined,
      );
      const provider = webhookProvider(db, fetchImpl);
      await expect(
        provider.verifyWebhook(JSON.stringify({ event_type: 'PAYMENT.CAPTURE.PENDING' }), webhookHeaders()),
      ).rejects.toMatchObject({ kind });
    }
  });

  it('settles CAPTURE.COMPLETED from the local snapshot', async () => {
    const { db } = fakeDb([pendingPayment()]);
    const fetchImpl = stubPayPalFetch((url) =>
      url.endsWith('/v1/notifications/verify-webhook-signature') ? verifySuccess() : undefined,
    );
    const provider = webhookProvider(db, fetchImpl);
    const result = await provider.verifyWebhook(
      JSON.stringify({
        id: 'EVENT_1',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: {
          id: 'CAPTURE_1',
          amount: { currency_code: 'USD', value: '100.00' },
          supplementary_data: { related_ids: { order_id: 'ORDER_1' } },
        },
      }),
      webhookHeaders(),
    );
    expect(result.type).toBe('PAYMENT.CAPTURE.COMPLETED');
    expect(result.settlePendingPaymentId).toBe('ORDER_1');
    expect(result.pendingReservationId).toBeUndefined();
    expect(result.order).toMatchObject({
      providerSessionId: 'ORDER_1',
      providerPaymentId: 'CAPTURE_1',
      amountTotalCents: 10000,
      email: 'buyer@example.com',
    });
  });

  it('holds a mismatched capture for review without settling or retrying forever', async () => {
    const { db } = fakeDb([pendingPayment()]);
    const fetchImpl = stubPayPalFetch((url) =>
      url.endsWith('/v1/notifications/verify-webhook-signature') ? verifySuccess() : undefined,
    );
    const provider = webhookProvider(db, fetchImpl);
    const result = await provider.verifyWebhook(
      JSON.stringify({
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: {
          id: 'CAPTURE_MISMATCH',
          amount: { currency_code: 'USD', value: '50.00' },
          supplementary_data: { related_ids: { order_id: 'ORDER_1' } },
        },
      }),
      webhookHeaders(),
    );
    expect(result).toEqual({
      type: 'PAYMENT.CAPTURE.COMPLETED',
      pendingReservationId: 'ord_1',
    });
    expect(result.order).toBeUndefined();
  });

  it('rejects CAPTURE.COMPLETED without a capture id', async () => {
    const { db } = fakeDb([pendingPayment()]);
    const fetchImpl = stubPayPalFetch((url) =>
      url.endsWith('/v1/notifications/verify-webhook-signature') ? verifySuccess() : undefined,
    );
    const provider = webhookProvider(db, fetchImpl);
    await expect(
      provider.verifyWebhook(
        JSON.stringify({
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          resource: {
            amount: { currency_code: 'USD', value: '100.00' },
            supplementary_data: { related_ids: { order_id: 'ORDER_1' } },
          },
        }),
        webhookHeaders(),
      ),
    ).rejects.toMatchObject({ kind: 'transient' });
  });

  it('captures an APPROVED order once with the order id as request id', async () => {
    const { db } = fakeDb([pendingPayment({ email: null })]);
    let captureInit: RequestInit | undefined;
    const fetchImpl = stubPayPalFetch((url, init) => {
      if (url.endsWith('/v1/notifications/verify-webhook-signature')) return verifySuccess();
      if (url.endsWith('/v2/checkout/orders/ORDER_1/capture')) {
        captureInit = init;
        // Real Orders v2 capture response: an Order with a nested capture.
        return jsonResponse({
          id: 'ORDER_1',
          status: 'COMPLETED',
          purchase_units: [{
            payments: {
              captures: [{
                id: 'CAPTURE_1',
                status: 'COMPLETED',
                amount: { currency_code: 'USD', value: '100.00' },
              }],
            },
          }],
        });
      }
      return undefined;
    });
    const provider = webhookProvider(db, fetchImpl);
    const result = await provider.verifyWebhook(
      JSON.stringify({
        event_type: 'CHECKOUT.ORDER.APPROVED',
        resource: { id: 'ORDER_1', payer: { email_address: 'payer@example.com' } },
      }),
      webhookHeaders(),
    );
    expect(result.order).toMatchObject({
      providerPaymentId: 'CAPTURE_1',
      email: 'payer@example.com',
    });
    expect(captureInit?.method).toBe('POST');
    expect(captureInit?.body).toBe('{}');
    expect((captureInit?.headers as Record<string, string>)['PayPal-Request-Id']).toBe('ORDER_1');
  });

  it('re-reads an already captured order instead of capturing twice', async () => {
    const { db } = fakeDb([pendingPayment()]);
    let captureCalls = 0;
    const fetchImpl = stubPayPalFetch((url) => {
      if (url.endsWith('/v1/notifications/verify-webhook-signature')) return verifySuccess();
      if (url.endsWith('/v2/checkout/orders/ORDER_1/capture')) {
        captureCalls += 1;
        return jsonResponse({ details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, 422);
      }
      if (url.endsWith('/v2/checkout/orders/ORDER_1')) {
        return jsonResponse({
          purchase_units: [{
            payments: {
              captures: [{
                id: 'CAPTURE_1',
                status: 'COMPLETED',
                amount: { currency_code: 'USD', value: '100.00' },
              }],
            },
          }],
        });
      }
      return undefined;
    });
    const provider = webhookProvider(db, fetchImpl);
    const result = await provider.verifyWebhook(
      JSON.stringify({ event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'ORDER_1' } }),
      webhookHeaders(),
    );
    expect(captureCalls).toBe(1);
    expect(result.order).toMatchObject({ providerPaymentId: 'CAPTURE_1' });
  });

  it('protects PENDING captures and releases DENIED captures', async () => {
    const { db } = fakeDb([pendingPayment()]);
    const fetchImpl = stubPayPalFetch((url) =>
      url.endsWith('/v1/notifications/verify-webhook-signature') ? verifySuccess() : undefined,
    );
    const provider = webhookProvider(db, fetchImpl);
    const resource = {
      id: 'CAPTURE_1',
      supplementary_data: { related_ids: { order_id: 'ORDER_1' } },
    };
    const pending = await provider.verifyWebhook(
      JSON.stringify({ event_type: 'PAYMENT.CAPTURE.PENDING', resource }),
      webhookHeaders(),
    );
    expect(pending).toEqual({ type: 'PAYMENT.CAPTURE.PENDING', pendingReservationId: 'ord_1' });
    const denied = await provider.verifyWebhook(
      JSON.stringify({ event_type: 'PAYMENT.CAPTURE.DENIED', resource }),
      webhookHeaders(),
    );
    expect(denied).toEqual({ type: 'PAYMENT.CAPTURE.DENIED', releaseReservationId: 'ord_1' });
  });

  it('uses the cumulative refunded total, never the single-refund delta', async () => {
    const { db } = fakeDb();
    const fetchImpl = stubPayPalFetch((url) =>
      url.endsWith('/v1/notifications/verify-webhook-signature') ? verifySuccess() : undefined,
    );
    const provider = webhookProvider(db, fetchImpl);
    const result = await provider.verifyWebhook(
      JSON.stringify({
        id: 'EVENT_REFUND_1',
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
          id: 'REFUND_1',
          amount: { currency_code: 'USD', value: '10.00' },
          seller_payable_breakdown: {
            total_refunded_amount: { currency_code: 'USD', value: '100.00' },
          },
          links: [{ rel: 'up', href: 'https://api-m.sandbox.paypal.com/v2/payments/captures/CAPTURE_1' }],
        },
      }),
      webhookHeaders(),
    );
    expect(result.refundSync).toEqual({
      eventId: 'EVENT_REFUND_1',
      providerPaymentId: 'CAPTURE_1',
      cumulativeRefundedCents: 10000,
      currency: 'USD',
    });
  });
});

describe('createPayPalProvider.refund / findSessionIdForPayment', () => {
  it('resolves capture id from the order and posts an empty-body refund', async () => {
    const { db } = fakeDb();
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl = vi.fn(async (input: any, init?: any) => {
      calls.push([String(input), init]);
      const url = String(input);
      if (url.endsWith('/v1/oauth2/token')) return jsonResponse({ access_token: 'tok-r', expires_in: 3600 });
      if (url.endsWith('/v2/checkout/orders/ORDER_1')) {
        return jsonResponse({
          purchase_units: [{ payments: { captures: [{ id: 'CAPTURE_1', status: 'PARTIALLY_REFUNDED' }] } }],
        });
      }
      if (url.endsWith('/v2/payments/captures/CAPTURE_1/refund')) {
        return jsonResponse({ id: 'REFUND_1', status: 'COMPLETED' }, 201);
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const provider = createPayPalProvider({
      db, clientId: 'cid-refund', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await provider.refund!('ORDER_1');
    const [, refundInit] = calls.find(([u]) => u.endsWith('/refund'))!;
    expect(refundInit?.method).toBe('POST');
    expect(refundInit?.body).toBe('{}');
  });

  it('rejects a non-COMPLETED refund response', async () => {
    const { db } = fakeDb();
    const fetchImpl = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/v1/oauth2/token')) return jsonResponse({ access_token: 'tok-r2', expires_in: 3600 });
      if (url.endsWith('/v2/checkout/orders/ORDER_2')) {
        return jsonResponse({ purchase_units: [{ payments: { captures: [{ id: 'CAPTURE_2', status: 'COMPLETED' }] } }] });
      }
      return jsonResponse({ id: 'REFUND_2', status: 'PENDING' }, 201);
    }) as unknown as typeof fetch;
    const provider = createPayPalProvider({
      db, clientId: 'cid-refund-2', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await expect(provider.refund!('ORDER_2')).rejects.toThrow(/PENDING/);
  });

  it('treats a refund response without a status as pending, not completed', async () => {
    const { db } = fakeDb();
    const fetchImpl = stubPayPalFetch((url) => {
      if (url.endsWith('/v2/checkout/orders/ORDER_EMPTY_STATUS')) {
        return jsonResponse({
          purchase_units: [{ payments: { captures: [{ id: 'CAPTURE_EMPTY', status: 'COMPLETED' }] } }],
        });
      }
      if (url.endsWith('/v2/payments/captures/CAPTURE_EMPTY/refund')) {
        return jsonResponse({ id: 'REFUND_EMPTY' }, 201);
      }
      return undefined;
    });
    const provider = createPayPalProvider({
      db, clientId: 'cid-refund-empty', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await expect(provider.refundWithStatus!('ORDER_EMPTY_STATUS')).resolves.toEqual({
      status: 'PENDING',
      refundId: 'REFUND_EMPTY',
    });
  });

  it('throws on a terminally failed refund so the admin claim can be retried', async () => {
    const { db } = fakeDb();
    const fetchImpl = stubPayPalFetch((url) => {
      if (url.endsWith('/v2/checkout/orders/ORDER_FAILED')) {
        return jsonResponse({
          purchase_units: [{ payments: { captures: [{ id: 'CAPTURE_FAILED', status: 'COMPLETED' }] } }],
        });
      }
      if (url.endsWith('/v2/payments/captures/CAPTURE_FAILED/refund')) {
        return jsonResponse({ id: 'REFUND_FAILED', status: 'FAILED' }, 201);
      }
      return undefined;
    });
    const provider = createPayPalProvider({
      db, clientId: 'cid-refund-failed', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    await expect(provider.refundWithStatus!('ORDER_FAILED')).rejects.toThrow(/FAILED/);
  });

  it('maps capture id to order id via related_ids or links[rel=up], and 404 to null', async () => {
    const { db } = fakeDb();
    const fetchImpl = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/v1/oauth2/token')) return jsonResponse({ access_token: 'tok-f', expires_in: 3600 });
      if (url.includes('CAPTURE_A')) return jsonResponse({ supplementary_data: { related_ids: { order_id: 'ORDER_A' } } });
      if (url.includes('CAPTURE_B')) return jsonResponse({ links: [{ rel: 'up', href: 'https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER_B' }] });
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
    const provider = createPayPalProvider({
      db, clientId: 'cid-find', clientSecret: 'csec', webhookId: 'wh',
      mode: 'sandbox', fetchImpl,
    });
    expect(await provider.findSessionIdForPayment!('CAPTURE_A')).toBe('ORDER_A');
    expect(await provider.findSessionIdForPayment!('CAPTURE_B')).toBe('ORDER_B');
    expect(await provider.findSessionIdForPayment!('CAPTURE_MISSING')).toBeNull();
  });
});
