import { z } from 'zod';

export const EXPORT_FORMAT = 'lightcone-forest-export';
export const EXPORT_VERSION = 1;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(jsonValueSchema).max(10_000),
  z.record(z.string().max(200), jsonValueSchema),
]));

const isoDate = z.string().max(100);
const nullableDate = isoDate.nullable().optional();
const shortText = z.string().max(2_000);
const nullableShort = shortText.nullable().optional();

export const manifestSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.literal(EXPORT_VERSION),
  exportedAt: z.iso.datetime(),
  workspace: z.object({ name: shortText }).optional(),
});

export const voteItemSchema = z.object({
  url: z.string().max(20_000).nullable().optional(),
  canonicalUrl: z.string().max(20_000).nullable().optional(),
  title: nullableShort,
  sourcePlatform: z.string().max(100).nullable().optional(),
  sourceItemId: z.string().max(500).nullable().optional(),
  type: z.string().max(100).nullable().optional(),
  publishedAt: nullableDate,
});

export const voteSchema = z.object({
  kind: z.enum(['like_story', 'less_story', 'like_theme', 'less_theme', 'like_topic', 'less_topic', 'mute_topic']),
  origin: z.enum(['edition', 'left_out']).optional(),
  createdAt: isoDate.optional(),
  undoneAt: nullableDate,
  themeText: nullableShort,
  topicEmbedding: z.array(z.number().finite()).max(20_000).nullable().optional(),
  embeddingModel: z.string().max(200).nullable().optional(),
  interestId: z.string().uuid().nullable().optional(),
  item: voteItemSchema.nullable().optional(),
});

export const votesFileSchema = z.object({
  votes: z.array(voteSchema).max(100_000),
});

export const interestsFileSchema = z.object({
  interests: z.array(z.object({
    id: z.string().uuid(),
    text: z.string().max(500),
    note: z.string().max(5_000).nullable().optional(),
    direction: z.enum(['more', 'less']),
    weight: z.number(),
    examples: jsonValueSchema.optional(),
    origin: z.string().max(50),
    status: z.string().max(50),
    revision: z.number().int().nonnegative().optional(),
    createdAt: nullableDate,
    updatedAt: nullableDate,
  })).max(100_000),
  proposals: z.array(z.object({
    id: z.string().uuid(),
    text: z.string().max(500),
    note: z.string().max(5_000).nullable().optional(),
    direction: z.enum(['more', 'less']),
    weight: z.number(),
    kind: z.string().max(50),
    status: z.string().max(50),
    support: jsonValueSchema.optional(),
    centroid: z.array(z.number().finite()).max(20_000),
    flags: z.array(z.string().max(500)).max(100).optional(),
    targetId: z.string().uuid().nullable().optional(),
    targetRevision: z.number().int().nullable().optional(),
    interestId: z.string().uuid().nullable().optional(),
    promptVersion: z.string().max(200).optional(),
    createdAt: nullableDate,
    updatedAt: nullableDate,
  })).max(100_000),
  textMutes: z.array(z.object({
    id: z.string().uuid(),
    text: z.string().max(2_000),
    createdAt: nullableDate,
    retiredAt: nullableDate,
  })).max(100_000),
});

export const exportedItemSchema = z.object({
  sourceKey: z.string().max(500).optional(),
  sourcePlatform: z.string().max(100),
  sourceTitle: z.string().max(1_000).nullable().optional(),
  sourceItemId: z.string().max(1_000),
  type: z.string().max(100),
  url: z.string().max(20_000).nullable().optional(),
  title: z.string().max(2_000).nullable().optional(),
  contentText: z.string().max(5 * 1024 * 1024).nullable().optional(),
  contentHtml: z.string().max(5 * 1024 * 1024).nullable().optional(),
  actor: jsonValueSchema.optional(),
  publishedAt: nullableDate,
  fetchedAt: nullableDate,
  threadRoot: z.string().max(1_000).nullable().optional(),
  threadParent: z.string().max(1_000).nullable().optional(),
  engagement: jsonValueSchema.optional(),
  provenance: jsonValueSchema.optional(),
  raw: jsonValueSchema.optional(),
  createdAt: nullableDate,
  updatedAt: nullableDate,
});

export const capturesFileSchema = z.object({
  items: z.array(exportedItemSchema).max(200_000),
  appearances: z.array(z.object({
    itemId: z.string().uuid(),
    appearanceKey: z.string().max(2_000).optional(),
    seenAt: nullableDate,
    firstSeenAt: nullableDate,
    repostedBy: jsonValueSchema.optional(),
    position: z.number().int().nonnegative(),
  })).max(500_000),
});

export const newslettersFileSchema = z.object({
  connection: z.object({
    settings: jsonValueSchema,
    updatedAt: nullableDate,
  }).nullable().optional(),
  items: z.array(exportedItemSchema).max(200_000),
});

export const socialFileSchema = z.object({
  accounts: z.array(z.object({
    network: z.string().max(50),
    accountId: z.string().max(500),
    handle: z.string().max(500),
    server: z.string().max(500),
    createdAt: nullableDate,
    lastUsedAt: nullableDate,
    lastError: z.string().max(500).nullable().optional(),
    disconnectedAt: nullableDate,
  })).max(1_000),
  feeds: z.array(z.object({
    network: z.string().max(50),
    accountHandle: z.string().max(500),
    accountServer: z.string().max(500),
    kind: z.string().max(50),
    externalId: z.string().max(2_000),
    title: z.string().max(500),
    enabled: z.boolean(),
    lastError: z.string().max(500).nullable().optional(),
  })).max(10_000),
});

export const settingsFileSchema = z.object({
  settings: z.record(z.string().max(200), jsonValueSchema).refine(v => Object.keys(v).length <= 500, 'Too many settings.'),
  history: z.array(z.object({
    key: z.string().max(200),
    oldValue: jsonValueSchema.optional(),
    newValue: jsonValueSchema.optional(),
    createdAt: nullableDate,
    reason: z.string().max(2_000).nullable().optional(),
  })).max(100_000),
});

export const schedulesFileSchema = z.object({
  schedule: z.object({
    enabled: z.boolean(),
    localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    lastDay: z.string().max(20).nullable().optional(),
    lastOutcome: z.string().max(50).nullable().optional(),
    lastMessage: z.string().max(2_000).nullable().optional(),
    lastAt: nullableDate,
    updatedAt: nullableDate,
  }).nullable(),
});

export const sourcesFileSchema = z.object({
  subscriptions: z.array(z.object({
    kind: z.string().max(50),
    platform: z.string().max(50),
    sourceKey: z.string().max(500).nullable().optional(),
    scope: z.enum(['shared', 'personal']),
    title: z.string().max(1_000).nullable().optional(),
    url: z.string().max(20_000).nullable().optional(),
    siteUrl: z.string().max(20_000).nullable().optional(),
    folder: z.string().max(1_000).nullable().optional(),
    folderOrder: z.number().int().optional(),
  })).max(10_000),
});

export const usageFileSchema = z.object({
  usage: z.array(z.object({
    feature: z.string().max(100),
    model: z.string().max(200),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative().nullable(),
    createdAt: nullableDate,
  })).max(1_000_000),
});

export const editionFileSchema = z.object({
  kind: z.string().max(100),
  period: z.string().max(100),
  title: z.string().max(1_000).nullable().optional(),
  html: z.string().max(32 * 1024 * 1024).nullable().optional(),
  trace: jsonValueSchema.optional(),
  createdAt: nullableDate,
  updatedAt: nullableDate,
});
export type EditionFile = z.infer<typeof editionFileSchema>;
