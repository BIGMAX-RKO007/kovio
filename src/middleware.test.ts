import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIContext, MiddlewareNext } from 'astro';
import { env } from 'cloudflare:workers';
import { onRequest } from './middleware';

const db = {
  prepare: vi.fn((sql: string) => ({ sql })),
  batch: vi.fn(async () => [
    { results: [{ key: 'setup_complete', value: '1' }] },
    { results: [] },
  ]),
};

function contextFor(url: string, init?: RequestInit): APIContext {
  const request = new Request(url, init);
  return {
    url: new URL(request.url),
    request,
    locals: {},
    cookies: {
      get: vi.fn(() => undefined),
      set: vi.fn(),
    },
    redirect: (location: string, status = 302) =>
      new Response(null, { status, headers: { location } }),
  } as unknown as APIContext;
}

async function run(url: string, init?: RequestInit, nextResponse?: Response) {
  const context = contextFor(url, init);
  const next = vi.fn(async () => nextResponse ?? new Response('ok', { status: 200 }));
  const result = await onRequest(context, next as unknown as MiddlewareNext);
  if (!result) throw new Error('Middleware returned no response.');
  return { context, next, response: result };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(env, {
    DB: db,
    AUTH_RATE_LIMITER: undefined,
    CHECKOUT_RATE_LIMITER: undefined,
    SEARCH_RATE_LIMITER: undefined,
  });
});

describe('localized middleware routing', () => {
  it('redirects only unprefixed storefront entries and preserves the query', async () => {
    const { next, response } = await run('https://shop.example/products?q=tee', {
      headers: { 'accept-language': 'fr' },
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/fr/products?q=tee');
    expect(next).not.toHaveBeenCalled();
    expect(db.batch).not.toHaveBeenCalled();
  });

  it('retains public cache policy and tags on a localized catalog page', async () => {
    const { context, next, response } = await run('https://shop.example/fr/products');

    expect(next).toHaveBeenCalledOnce();
    expect(context.locals.locale).toBe('fr');
    expect(context.cookies.set).toHaveBeenCalledWith(
      'lang',
      'fr',
      expect.objectContaining({ path: '/' }),
    );
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=600');
    expect(response.headers.get('cache-tag')).toBe('catalog,shell');
  });

  it('uses the unprefixed route for localized search rate limiting', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    Object.assign(env, { SEARCH_RATE_LIMITER: { limit } });

    const { next, response } = await run('https://shop.example/fr/search?q=tee', {
      headers: { 'cf-connecting-ip': '203.0.113.7' },
    });

    expect(limit).toHaveBeenCalledWith({ key: 'shop.example:/search:203.0.113.7' });
    expect(next).not.toHaveBeenCalled();
    expect(response.status).toBe(429);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps localized private pages non-cacheable', async () => {
    const { response } = await run('https://shop.example/fr/cart');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('cache-tag')).toBeNull();
  });

  it('preserves the capability-pay form exception after stripping the locale', async () => {
    const { next, response } = await run('https://shop.example/fr/pay/otk_xK3mQ9vRt2LwZa8pYc4dNQ', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'paid=1',
    });

    expect(next).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('still rejects a cross-origin form on an ordinary localized route', async () => {
    const { next, response } = await run('https://shop.example/fr/cart', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://other.example',
      },
      body: 'quantity=1',
    });

    expect(next).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
});
