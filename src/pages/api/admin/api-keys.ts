import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { createServiceApiKey, isApiKeyId } from '../../../features/apiKeys/keys.ts';
import { revokeApiKey } from '../../../features/apiKeys/db.ts';

export const prerender = false;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
    },
  });
}

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const action = form.get('_action');

  if (action === 'create') {
    try {
      const created = await createServiceApiKey(env.DB, env.SECRETS_KEK, String(form.get('name') ?? ''));
      return json(
        {
          key: { id: created.id, name: created.name, prefix: created.prefix },
          secret: created.secret,
        },
        201,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.startsWith('Name must contain')) return json({ error: message }, 400);
      if (message.includes('SECRETS_KEK')) return json({ error: message }, 503);
      return json({ error: 'Could not create the API key.' }, 500);
    }
  }

  if (action === 'revoke') {
    const id = form.get('id');
    if (!isApiKeyId(id)) return json({ error: 'Invalid API key id.' }, 400);
    let revoked: boolean;
    try {
      revoked = await revokeApiKey(env.DB, id, new Date().toISOString());
    } catch {
      return json({ error: 'Could not revoke the API key.' }, 500);
    }
    if (!revoked) return json({ error: 'API key is missing or already revoked.' }, 404);
    if (request.headers.get('x-partial') === '1') return new Response(null, { status: 204 });
    return redirect('/admin/api-keys?saved=1', 303);
  }

  return json({ error: 'Unknown action.' }, 400);
};
