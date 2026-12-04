import { env } from 'cloudflare:workers';
import type { StorageProvider } from './provider';
import { createKVStorage } from './kv';

export type { StorageProvider } from './provider';

/**
 * Public image storage. Images under 5 MB, served from /images/* route.
 * Prefix `img/` keeps these keys namespace-isolated from deliverables below.
 */
export function getStorage(): StorageProvider {
  return createKVStorage(env.STORAGE, 'img/');
}

/**
 * Private deliverable storage. Digital download files (up to 20 MB).
 * Prefix `dl/` matches uploadDigitalFile's own `deliverables/<uuid>/<name>`
 * path shape — the caller just provides that key verbatim.
 */
export function getFileStorage(): StorageProvider {
  return createKVStorage(env.STORAGE, 'dl/');
}
