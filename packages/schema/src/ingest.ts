import { z } from 'zod';
import { isoUtcSchema } from './iso.ts';
import { instagramItemSchema } from './instagram.ts';
import { redditItemSchema } from './reddit.ts';

export const ITEM_TYPES = ['note', 'article', 'image', 'video', 'event', 'profile'] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const itemTypeSchema = z.enum(ITEM_TYPES);

export const actorSchema = z
  .object({
    name: z.string().nullish(),
    handle: z.string().nullish(),
    id: z.string().nullish(),
    url: z.string().nullish(),
    avatar: z.string().nullish(),
  })
  .passthrough();

export const threadSchema = z
  .object({
    root: z.string().nullish(),
    parent: z.string().nullish(),
  })
  .passthrough();

export const jsonObjectSchema = z.record(z.string(), z.unknown());

export const MAX_ITEMS = 500;
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * One item in an ingest batch, in an ActivityStreams 2.0-derived wire form
 * (see ARCHITECTURE.md, "The ingest contract"). Unknown fields are preserved
 * verbatim (the core stores the original object as `raw`).
 */
const generalItemSchema = z
  .object({
    sourcePlatform: z.string().trim().min(1).max(100),
    sourceId: z.string().min(1).max(512),
    type: itemTypeSchema,
    url: z.string().max(4096).nullish(),
    title: z.string().max(4096).nullish(),
    content: z.string().max(1_000_000).nullish(),
    contentHtml: z.string().max(5_000_000).nullish(),
    actor: actorSchema.nullish(),
    published: isoUtcSchema.nullish(),
    fetchedAt: isoUtcSchema.nullish(),
    thread: threadSchema.nullish(),
    engagement: jsonObjectSchema.nullish(),
    provenance: jsonObjectSchema.nullish(),
    raw: jsonObjectSchema.nullish(),
  })
  .passthrough();

/** PostgreSQL cannot store a NUL (U+0000) in text or JSON, so an item carrying one is refused up front. */
const NUL_IN_JSON = /(?:^|[^\\])(?:\\\\)*\\u0000/;
const hasNul = (value: unknown): boolean => {
  try { return NUL_IN_JSON.test(JSON.stringify(value) ?? ''); } catch { return false; }
};

export const ingestItemSchema = z.unknown().transform((value, ctx) => {
  if (hasNul(value)) { ctx.addIssue({ code: 'custom', message: 'text must not contain NUL characters' }); return z.NEVER; }
  const platform = value != null && typeof value === 'object' && 'sourcePlatform' in value && typeof value.sourcePlatform === 'string'
    ? value.sourcePlatform.trim() : '';
  const reddit = platform === 'reddit';
  const instagram = platform === 'instagram';
  const schema = instagram ? instagramItemSchema : reddit ? redditItemSchema : generalItemSchema;
  const normalized = reddit ? { ...value as Record<string, unknown>, sourcePlatform: 'reddit' }
    : instagram ? { ...value as Record<string, unknown>, sourcePlatform: 'instagram' } : value;
  const parsed = schema.safeParse(normalized);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({code:'custom',path:issue.path,message:issue.message});
    return z.NEVER;
  }
  return parsed.data as z.infer<typeof generalItemSchema>;
});

export type IngestItem = z.infer<typeof ingestItemSchema>;

export const listingEntrySchema = z.object({
  sourceId: z.string().min(1).max(512),
  rank: z.number().int().min(0),
});
export type ListingEntry = z.infer<typeof listingEntrySchema>;

export const listingSchema = z.object({
  key: z.string().trim().min(1).max(512),
  entries: z.array(listingEntrySchema).min(1).max(1000),
});
export type Listing = z.infer<typeof listingSchema>;

/**
 * The /api/v1/ingest envelope. `items` is kept as `unknown[]` at this level;
 * each item is validated individually by the core so a single bad item can be
 * rejected without dropping the whole batch.
 *
 * `source` is an optional, informational tag from the caller (e.g. the
 * browser-capture plugin sends `"browser-capture"`). It is never used for
 * authorization or ownership; the core records it in each item's provenance.
 */
export const ingestEnvelopeSchema = z.object({
  source: z.string().trim().min(1).max(100).optional(),
  items: z.array(z.unknown()).min(1).max(MAX_ITEMS),
  listings: z.array(listingSchema).max(100).optional(),
});
export type IngestEnvelope = z.infer<typeof ingestEnvelopeSchema>;
