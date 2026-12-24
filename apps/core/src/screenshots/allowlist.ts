import { readFileSync } from 'node:fs';
import type { AllowlistEntry } from './decision.ts';

export const DEFAULT_ALLOWLIST_URL = new URL('./a11y-allowlist.json', import.meta.url);

/** Read and validate the committed accessibility allowlist. Each entry needs a one-line reason. */
export function loadAllowlist(url: URL | string = DEFAULT_ALLOWLIST_URL): AllowlistEntry[] {
  const raw = JSON.parse(readFileSync(url, 'utf8')) as unknown;
  if (!Array.isArray(raw)) throw new Error('The accessibility allowlist must be a JSON array.');
  const entries: AllowlistEntry[] = [];
  for (const [index, value] of raw.entries()) {
    if (!value || typeof value !== 'object') throw new Error(`Accessibility allowlist entry ${index} must be an object.`);
    const entry = value as Record<string, unknown>;
    for (const field of ['page', 'state', 'issue', 'reason']) {
      if (typeof entry[field] !== 'string' || !(entry[field] as string).trim()) {
        throw new Error(`Accessibility allowlist entry ${index} needs a non-empty "${field}".`);
      }
    }
    entries.push({
      page: entry.page as string,
      state: entry.state as string,
      issue: entry.issue as string,
      reason: (entry.reason as string).trim(),
    });
  }
  return entries;
}
