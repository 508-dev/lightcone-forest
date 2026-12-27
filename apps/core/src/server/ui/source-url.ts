import { AsyncLocalStorage } from 'node:async_hooks';
import { VERSION } from '@lightcone-forest/schema';

const sourceUrl = new AsyncLocalStorage<string>();
export const DEFAULT_SOURCE_URL = `https://github.com/508-dev/lightcone-forest/tree/v${VERSION}`;

/** Resolve once per app, without logging the supplied URL, which may contain secrets. */
export function resolveSourceUrl(value: string | undefined, warn: (message: string) => void = console.warn): string {
  if (value === undefined || value.trim() === '') return DEFAULT_SOURCE_URL;
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* Fall back below. */ }
  warn('LF_SOURCE_URL must be a valid HTTPS URL without credentials; using the release source URL.');
  return DEFAULT_SOURCE_URL;
}

export function withSourceUrl<T>(url: string, fn: () => T): T { return sourceUrl.run(url, fn); }
export function currentSourceUrl(): string { return sourceUrl.getStore() ?? DEFAULT_SOURCE_URL; }
