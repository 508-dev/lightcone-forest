import { z } from 'zod';

export const EXPORT_FORMAT = 'lightcone-forest-export';
export const EXPORT_VERSION = 1;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string().max(5 * 1024 * 1024),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(jsonValueSchema).max(10_000),
  z.record(z.string().max(200), jsonValueSchema).refine(v => Object.keys(v).length <= 5_000, 'Too many JSON keys.'),
]));

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch { return false; }
}
const optionalHttpUrl = z.string().max(20_000).refine(isHttpUrl, 'URLs must be HTTP or HTTPS.').nullable().optional();

const isoDate = z.string().max(100);
const nullableDate = isoDate.nullable().optional();
const shortText = z.string().max(2_000);
const nullableShort = shortText.nullable().optional();
const realNumber = z.number().finite().min(-3.4e38).max(3.4e38);

export const manifestSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.literal(EXPORT_VERSION),
  exportedAt: z.iso.datetime(),
  workspace: z.object({ name: shortText }).optional(),
});

export const voteItemSchema = z.object({
  url: optionalHttpUrl,
  canonicalUrl: optionalHttpUrl,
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
  topicEmbedding: z.array(realNumber).max(20_000).nullable().optional(),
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
    centroid: z.array(realNumber).max(20_000),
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
  id: z.string().uuid().optional(),
  sourceKey: z.string().max(500).optional(),
  sourcePlatform: z.string().max(100),
  sourceTitle: z.string().max(1_000).nullable().optional(),
  sourceItemId: z.string().max(1_000),
  type: z.string().max(100),
  url: optionalHttpUrl,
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
    url: optionalHttpUrl,
    siteUrl: optionalHttpUrl,
    folder: z.string().max(1_000).nullable().optional(),
    folderOrder: z.number().int().optional(),
  })).max(10_000),
});

export const consentFileSchema = z.object({
  records: z.array(z.object({
    document: z.enum(['terms', 'privacy']),
    version: z.string().min(1).max(100),
    acceptedAt: isoDate,
  })).max(10_000),
});

export const billingFileSchema = z.object({
  billing: z.object({
    state: z.string().max(50),
    word: z.string().max(100).optional(),
    plan: z.string().max(100),
    comped: z.boolean(),
    customerId: z.string().max(255).nullable().optional(),
    subscriptionId: z.string().max(255).nullable().optional(),
    subscriptionStatus: z.string().max(50).nullable().optional(),
    currentPeriodEnd: nullableDate,
    cancelAtPeriodEnd: z.boolean().optional(),
    graceEndsAt: nullableDate,
    pausedAt: nullableDate,
    deletionWarnedAt: nullableDate,
    deletionDueAt: nullableDate,
    trialEndsAt: nullableDate,
    freeUntil: z.string().max(20).nullable().optional(),
  }).nullable(),
});

export const usageFileSchema = z.object({
  usage: z.array(z.object({
    feature: z.string().max(100),
    model: z.string().max(200),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative().nullable(),
    estimated: z.boolean().optional(),
    createdAt: nullableDate,
  })).max(1_000_000),
});

const tracePostSchema = z.object({
  id: z.string().max(500).nullable().optional(), network: z.string().max(100).nullable().optional(),
  handle: z.string().max(500).nullable().optional(),
  text: z.string().max(20_000).nullable().optional(), url: z.string().max(20_000).nullable().optional(),
}).catchall(jsonValueSchema);
const traceSentenceSchema = z.object({
  ok: z.boolean().nullable().optional(), text: z.string().max(20_000).nullable().optional(),
  reasons: z.array(z.string().max(500)).max(100).nullable().optional(),
}).catchall(jsonValueSchema);
const traceSummarySchema = z.object({
  text: z.string().max(50_000).nullable().optional(), fallback: z.boolean().nullable().optional(),
  sentences: z.array(traceSentenceSchema).max(10_000).nullable().optional(), trace: jsonValueSchema.optional(),
}).catchall(jsonValueSchema);
const traceFeedSchema = z.object({
  title: z.string().max(1_000).nullable().optional(), network: z.string().max(100).nullable().optional(),
  kind: z.string().max(100).nullable().optional(), posts: z.number().nullable().optional(), weight: z.number().nullable().optional(),
}).catchall(jsonValueSchema);
const traceTopicSchema = z.object({
  id: z.string().max(500).nullable().optional(), title: z.string().max(2_000).nullable().optional(),
  summary: z.string().max(20_000).nullable().optional(), score: z.number().nullable().optional(),
  reasons: z.array(z.string().max(2_000)).max(1_000).nullable().optional(), counts: jsonValueSchema.optional(),
  trace: jsonValueSchema.optional(),
}).catchall(jsonValueSchema);
const traceMutedSchema = z.object({
  title: z.string().max(2_000).nullable().optional(), mute: z.string().max(2_000).nullable().optional(),
  similarity: z.number().nullable().optional(),
}).catchall(jsonValueSchema);
const traceClusterSchema = z.object({
  id: z.string().max(500).nullable().optional(), size: z.number().nullable().optional(),
  authors: z.number().nullable().optional(), networks: z.array(z.string().max(100)).max(100).nullable().optional(),
  engagement: z.number().nullable().optional(), centroidStory: jsonValueSchema.optional(),
  linkedStory: z.string().max(500).nullable().optional(), top: z.array(tracePostSchema).max(1_000).nullable().optional(),
}).catchall(jsonValueSchema);
const traceSocialSchema = z.object({
  builtAt: z.string().max(100).nullable().optional(), counts: jsonValueSchema.optional(),
  errors: z.array(z.string().max(2_000)).max(1_000).nullable().optional(),
  feeds: z.array(traceFeedSchema).max(10_000).nullable().optional(),
  summary: traceSummarySchema.nullable().optional(), summaryCheck: traceSummarySchema.nullable().optional(),
  topics: z.array(traceTopicSchema).max(10_000).nullable().optional(),
  muted: z.array(traceMutedSchema).max(10_000).nullable().optional(),
  clusters: z.array(traceClusterSchema).max(10_000).nullable().optional(),
  settings: jsonValueSchema.optional(), usage: jsonValueSchema.optional(),
}).catchall(jsonValueSchema);
const traceStoryReactionSchema = z.object({
  network: z.string().max(100).nullable().optional(), stance: z.string().max(1_000).nullable().optional(),
  gist: z.string().max(5_000).nullable().optional(),
}).catchall(jsonValueSchema);
const traceStoryMatchSchema = z.object({
  post: z.string().max(500).nullable().optional(), method: z.string().max(100).nullable().optional(),
  score: z.number().nullable().optional(), network: z.string().max(100).nullable().optional(),
  handle: z.string().max(500).nullable().optional(), text: z.string().max(20_000).nullable().optional(),
}).catchall(jsonValueSchema);
const traceStorySocialSchema = z.object({
  authors: z.union([z.number(), z.string()]).nullable().optional(),
  attention: z.union([z.number(), z.string()]).nullable().optional(),
  networks: z.array(z.string().max(100)).max(100).nullable().optional(),
  reactions: z.array(traceStoryReactionSchema).max(1_000).nullable().optional(),
  matches: z.array(traceStoryMatchSchema).max(10_000).nullable().optional(),
  reactionTrace: jsonValueSchema.optional(),
}).catchall(jsonValueSchema);
const traceGroupMemberSchema = z.object({
  itemId: z.string().max(500).nullable().optional(), title: z.string().max(2_000).nullable().optional(),
  source: z.string().max(1_000).nullable().optional(), url: z.string().max(20_000).nullable().optional(),
  tier: z.string().max(100).nullable().optional(), similarity: z.number().nullable().optional(),
  titleOverlap: z.number().nullable().optional(), answer: z.boolean().nullable().optional(),
  cached: z.boolean().nullable().optional(),
}).catchall(jsonValueSchema);
const traceGroupSchema = z.object({
  key: z.string().max(500).nullable().optional(), sources: z.number().nullable().optional(),
  members: z.array(traceGroupMemberSchema).max(10_000).nullable().optional(),
}).catchall(jsonValueSchema);
const traceQuestionSchema = z.object({
  a: z.string().max(500).nullable().optional(), b: z.string().max(500).nullable().optional(),
  titleA: z.string().max(2_000).nullable().optional(), titleB: z.string().max(2_000).nullable().optional(),
  similarity: z.union([z.number(), z.string(), z.null()]).optional(),
  answer: z.boolean().nullable().optional(), cached: z.boolean().nullable().optional(),
}).catchall(jsonValueSchema);
const traceGroupingSchema = z.object({
  settings: jsonValueSchema.optional(), widelyCovered: z.number().nullable().optional(),
  errors: z.array(z.string().max(2_000)).max(1_000).nullable().optional(),
  stats: z.object({
    items: z.number().nullable().optional(), atoms: z.number().nullable().optional(),
    vectors: z.number().nullable().optional(), centred: z.boolean().nullable().optional(),
    groups: z.number().nullable().optional(), grouped: z.number().nullable().optional(),
    ms: z.number().nullable().optional(), pairs: jsonValueSchema.optional(),
  }).catchall(jsonValueSchema).nullable().optional(),
  questions: z.array(traceQuestionSchema).max(10_000).nullable().optional(),
}).catchall(jsonValueSchema);
const leftOutReasonSchema = z.object({
  reason: z.string().max(100).nullable().optional(), rank: z.number().nullable().optional(),
  score: z.number().nullable().optional(), cut: z.number().nullable().optional(),
  preferences: z.array(z.string().max(2_000)).max(1_000).nullable().optional(),
  without: z.number().nullable().optional(), text: z.string().max(100).nullable().optional(),
  summary: z.string().max(100).nullable().optional(),
}).catchall(jsonValueSchema);
export const editionTraceStorySchema = z.object({
  itemId: z.string().max(500).nullable().optional(), title: z.string().max(5_000).nullable().optional(),
  decision: z.string().max(100).nullable().optional(), section: z.string().max(1_000).nullable().optional(),
  sourceTitle: z.string().max(1_000).nullable().optional(), source: z.string().max(1_000).nullable().optional(),
  url: z.string().max(20_000).nullable().optional(), gist: z.string().max(20_000).nullable().optional(),
  score: z.number().nullable().optional(), sectionRank: z.number().nullable().optional(),
  leftOut: leftOutReasonSchema.nullable().optional(), coverage: z.number().nullable().optional(),
  alsoIn: z.array(z.string().max(1_000)).max(1_000).nullable().optional(),
  reasons: z.array(z.string().max(5_000)).max(1_000).nullable().optional(),
  features: jsonValueSchema.optional(), group: traceGroupSchema.nullable().optional(),
  articleText: jsonValueSchema.optional(), articleSummary: jsonValueSchema.optional(),
  discussionSummary: jsonValueSchema.optional(), embedding: jsonValueSchema.optional(),
  social: traceStorySocialSchema.nullable().optional(),
}).catchall(jsonValueSchema);
export const editionTraceGroupedSchema = z.object({
  itemId: z.string().max(500).nullable().optional(), title: z.string().max(5_000).nullable().optional(),
  url: z.string().max(20_000).nullable().optional(), gist: z.string().max(20_000).nullable().optional(),
  source: z.string().max(1_000).nullable().optional(), section: z.string().max(1_000).nullable().optional(),
  score: z.number().nullable().optional(), groupedInto: z.string().max(500).nullable().optional(),
  groupedIntoTitle: z.string().max(5_000).nullable().optional(), groupedIntoShown: z.boolean().nullable().optional(),
  tier: z.string().max(100).nullable().optional(),
}).catchall(jsonValueSchema);
export const editionTraceSchema = z.object({
  stories: z.array(editionTraceStorySchema).max(200_000).nullable().optional(),
  grouped: z.array(editionTraceGroupedSchema).max(200_000).nullable().optional(),
  leftOutCount: z.number().int().nonnegative().nullable().optional(),
  sectionOrder: z.array(z.string().max(1_000)).max(10_000).nullable().optional(),
  social: traceSocialSchema.nullable().optional(),
  grouping: traceGroupingSchema.nullable().optional(),
}).catchall(jsonValueSchema);

export const editionFileSchema = z.object({
  kind: z.string().min(1).max(100),
  period: z.string().min(1).max(100),
  title: z.string().max(1_000).nullable().optional(),
  html: z.string().max(32 * 1024 * 1024).nullable().optional(),
  trace: editionTraceSchema.nullable().optional(),
  createdAt: nullableDate,
  updatedAt: nullableDate,
});
export type EditionFile = z.infer<typeof editionFileSchema>;
