import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { canonicalUrl } from '../feeds/canonical.ts';
import { isPersonalFeed, normalizeFeedUrl } from '../feeds/detect.ts';

const httpsUrl = z.string().min(1).max(2_048).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !isPersonalFeed(normalizeFeedUrl(value));
  } catch { return false; }
}, 'Pack feeds must be public HTTPS URLs without credentials or secrets.');

export const packFeedSchema = z.object({
  url: httpsUrl,
  title: z.string().trim().min(1).max(200),
  folder: z.string().trim().min(1).max(200),
}).strict();

export const packSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}$/, 'Pack ids are lowercase letters, digits, or hyphens.'),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(300),
  language: z.enum(['en']),
  feeds: z.array(packFeedSchema).min(6).max(12),
}).strict();

export const packsFileSchema = z.object({
  packs: z.array(packSchema).min(5),
}).strict().superRefine((value, ctx) => {
  const ids = new Set<string>();
  const canonicalPacks = new Map<string, string>();
  for (const [packIndex, pack] of value.packs.entries()) {
    if (ids.has(pack.id)) {
      ctx.addIssue({ code: 'custom', path: ['packs', packIndex, 'id'], message: `Pack id ${pack.id} is repeated.` });
    }
    ids.add(pack.id);
    const seen = new Set<string>();
    for (const [feedIndex, feed] of pack.feeds.entries()) {
      const canonical = canonicalUrl(feed.url) ?? feed.url;
      if (seen.has(canonical)) {
        ctx.addIssue({ code: 'custom', path: ['packs', packIndex, 'feeds', feedIndex, 'url'], message: `Feed URL ${feed.url} is repeated in pack ${pack.id}.` });
      }
      seen.add(canonical);
      const owner = canonicalPacks.get(canonical);
      if (owner && owner !== pack.id) {
        ctx.addIssue({ code: 'custom', path: ['packs', packIndex, 'feeds', feedIndex, 'url'],
          message: `Feed URL ${feed.url} appears in both ${owner} and ${pack.id}; a feed belongs to at most one pack.` });
      } else if (!owner) {
        canonicalPacks.set(canonical, pack.id);
      }
    }
  }
});

export type PackFeed = z.infer<typeof packFeedSchema>;
export type Pack = z.infer<typeof packSchema>;
export type PacksFile = z.infer<typeof packsFileSchema>;

export function parsePacksFile(raw: unknown): PacksFile {
  return packsFileSchema.parse(raw);
}

export function loadPacksFile(): PacksFile {
  const raw = JSON.parse(readFileSync(new URL('./packs.json', import.meta.url), 'utf8'));
  return parsePacksFile(raw);
}

/** Parsed once when the core starts; invalid pack data stops startup. */
export const PACKS_FILE = loadPacksFile();
export const PACKS: readonly Pack[] = PACKS_FILE.packs;

export function packById(id: string): Pack | undefined {
  return PACKS.find(pack => pack.id === id);
}
