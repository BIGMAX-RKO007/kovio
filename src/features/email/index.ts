import { env } from 'cloudflare:workers';
import type { D1Database } from '@cloudflare/workers-types';
import { getConfig } from '../../config';
import { getStoreSettings, type StoreSettings } from '../settings/db';
import { getSecret, type SecretName } from '../secrets/store';
import type { EmailProvider, EmailMessage } from './provider';
import { createCloudflareEmail, type EmailBinding } from './cloudflare';
import { createResendEmail } from './resend';

export type { EmailProvider, EmailMessage } from './provider';

/**
 * Injectable seams for the email provider resolution — the D1 database and the
 * secrets resolver are passed in (falling back to the Workers runtime bindings)
 * so the availability / Fail-Fast logic can be unit-tested without loading
 * `cloudflare:workers` directly (see AGENTS.md: pass db/secrets as params).
 */
export interface EmailProviderDeps {
  db?: D1Database;
  getSecret?: (db: D1Database, name: SecretName) => Promise<string | null>;
  emailBinding?: EmailBinding;
}

/** Resend API keys are `re_` + URL-safe chars (real keys contain `_` and `-`).
 *  A malformed or placeholder value
 *  must fail fast: treat it as "email unconfigured" now (skip + log) instead of
 *  letting the outbox retry an invalid key blindly forever. */
const RESEND_KEY_PATTERN = /^re_[A-Za-z0-9_-]{10,}$/;

/**
 * The active email provider, or null when email is disabled/unconfigured (callers
 * treat null as "skip"). Configured entirely in the admin dashboard (D1): the
 * on/off switch, provider, and from-address are runtime settings; the Resend API
 * key lives encrypted in the vault. The build-time `config.email` supplies only the
 * fallback from-address/name. Async because it reads D1.
 *
 * Pass `settings` when the caller already has them (middleware puts them on
 * `locals.settings`, the webhook routes load them to pick a rail) — the settings
 * read is a full-table scan on a path that may already have done it, and on a
 * distant D1 primary each avoided round trip is worth ~100ms+.
 */
export async function getEmailProvider(
  settings?: StoreSettings,
  deps?: EmailProviderDeps,
): Promise<EmailProvider | null> {
  const db = deps?.db ?? env.DB;
  const getSecretFn = deps?.getSecret ?? ((d: D1Database, n: SecretName) => getSecret(d, n));
  const emailBinding = deps?.emailBinding;

  const s = settings ?? (await getStoreSettings(db));
  if (!s.emailEnabled) return null;

  const cfg = getConfig().email;
  // Sender display name: explicit from-name → runtime store name → build-time default.
  const from = { email: s.emailFrom ?? cfg.from, name: s.emailFromName ?? s.storeName ?? cfg.fromName };

  if (s.emailProvider === 'resend') {
    const apiKey = await getSecretFn(db, 'resend_api_key');
    if (!apiKey) return null;
    // Fail-Fast: an unusable key is treated as unconfigured (skip + warn) rather
    // than entering the notification outbox and retrying blindly.
    if (!RESEND_KEY_PATTERN.test(apiKey)) {
      console.error('[email] Resend provider refused: API key failed the format check.');
      return null;
    }
    return createResendEmail(apiKey, from);
  }

  const binding = emailBinding ?? env.EMAIL;
  if (!binding) return null;
  return createCloudflareEmail(binding, from);
}
