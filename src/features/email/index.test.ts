import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import type { StoreSettings } from '../settings/db';
import { getSecret } from '../secrets/store';
import { getEmailProvider } from './index';
import { createCloudflareEmail, type EmailBinding } from './cloudflare';

vi.mock('../secrets/store', () => ({
  getSecret: vi.fn(),
}));

const mockedGetSecret = vi.mocked(getSecret);

const settings = (overrides: Partial<StoreSettings> = {}): StoreSettings =>
  ({
    configuredSecrets: [],
    emailEnabled: false,
    emailProvider: 'resend',
    turnstileSiteKey: null,
    ...overrides,
  }) as StoreSettings;

const db = {} as D1Database;

describe('getEmailProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null when email is disabled', async () => {
    const s = settings({ emailEnabled: false, emailProvider: 'resend' });
    await expect(getEmailProvider(s, { db, getSecret: mockedGetSecret })).resolves.toBeNull();
  });

  it('returns null when Resend key is unset', async () => {
    mockedGetSecret.mockResolvedValue(null);
    const s = settings({ emailEnabled: true, emailProvider: 'resend' });
    await expect(getEmailProvider(s, { db, getSecret: mockedGetSecret })).resolves.toBeNull();
  });

  it('fails fast on a malformed Resend key instead of retrying blindly', async () => {
    mockedGetSecret.mockResolvedValue('not_a_key_at_all');
    const s = settings({ emailEnabled: true, emailProvider: 'resend' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(getEmailProvider(s, { db, getSecret: mockedGetSecret })).resolves.toBeNull();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('accepts a well-formed Resend key and returns the provider', async () => {
    mockedGetSecret.mockResolvedValue(`re_${'a'.repeat(24)}`);
    const s = settings({ emailEnabled: true, emailProvider: 'resend' });
    const provider = await getEmailProvider(s, { db, getSecret: mockedGetSecret });
    expect(provider).not.toBeNull();
  });

  it('accepts real-world Resend keys containing underscores and dashes', async () => {
    // Regression: the strict [A-Za-z0-9] pattern rejected a genuine key with an
    // underscore, so Send test reported "Email isn't configured" after a
    // successful save.
    mockedGetSecret.mockResolvedValue('re_LqDxJmtM_PAMd79yWfmjyNgbXrX9e-L3TS');
    const s = settings({ emailEnabled: true, emailProvider: 'resend' });
    const provider = await getEmailProvider(s, { db, getSecret: mockedGetSecret });
    expect(provider).not.toBeNull();
  });

  it('returns null when the cloudflare provider is chosen without a binding', async () => {
    const s = settings({ emailEnabled: true, emailProvider: 'cloudflare' });
    await expect(
      getEmailProvider(s, { db, getSecret: mockedGetSecret, emailBinding: undefined }),
    ).resolves.toBeNull();
  });

  it('returns a cloudflare provider when a binding is injected', async () => {
    const s = settings({ emailEnabled: true, emailProvider: 'cloudflare' });
    const binding: EmailBinding = { send: vi.fn() };
    const provider = await getEmailProvider(s, { db, emailBinding: binding });
    expect(provider).not.toBeNull();
  });
});
