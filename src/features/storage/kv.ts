import type { KVNamespace } from '@cloudflare/workers-types';
import type { StorageProvider, StoredObject } from './provider';

/**
 * Cloudflare KV adapter for the StorageProvider port.
 *
 * Uses a shared KV namespace with key prefixes to partition public images
 * from private deliverables: `img/<id>.<ext>` for images, `dl/<uuid>/<name>`
 * for deliverables. Single-namespace keeps the binding count down (workers.dev
 * limits per-Worker bindings), while prefixes preserve the two call-sites'
 * isolation — nothing outside the adapter needs to know which prefix to use.
 *
 * KV has one hard constraint R2 does not: per-key value limit is 25 MB on
 * classic namespaces. The caller is responsible for enforcing its own
 * MAX_FILE_BYTES below that ceiling — see features/products/digitalFile.ts
 * (20 MB) and features/media/upload.ts (5 MB).
 *
 * Another difference: KV does not support per-key Cache-Control. The reader
 * endpoints (/images/[...key].ts and order download) set the correct headers
 * on the response, so the omission is invisible to the browser.
 */
export function createKVStorage(
  ns: KVNamespace,
  prefix: 'img/' | 'dl/',
): StorageProvider {
  return {
    async put(key, data, contentType) {
      // ArrayBuffer is accepted directly by KV.put. We stash the original
      // MIME type in per-key metadata so the reader can recover it without
      // a D1 round-trip — the callers don't want to pay that.
      await ns.put(prefix + key, data as unknown as string, {
        metadata: { contentType },
      });
    },

    async get(key) {
      // `getWithMetadata` returns both value and stored metadata in one call.
      // We use 'stream' because StoredObject.body is a ReadableStream —
      // matching what the caller already expects from the R2 adapter.
      const result = await ns.getWithMetadata(prefix + key, 'stream');
      if (result.value === null) return null;
      const contentType =
        (result.metadata as { contentType?: string } | null)?.contentType ??
        'application/octet-stream';
      return {
        body: result.value as unknown as StoredObject['body'],
        contentType,
      };
    },

    async delete(key) {
      await ns.delete(prefix + key);
    },
  };
}
