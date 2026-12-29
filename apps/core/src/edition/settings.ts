import { canonicalTimezone, resolveStoredTimezone } from './window.ts';
import { recordTimezoneFallback } from './timezone-record.ts';
import { z, type ZodType } from 'zod';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { DEFAULT_WEIGHTS, DEFAULT_MIN_SIMILARITY, type ScoreWeights } from './score.ts';
import { MUTE_THRESHOLD, TEXT_MUTE_THRESHOLD } from '../signals/mutes.ts';
import type { GroupingSettings } from './group.ts';
import type { SocialPlatform } from '../social/types.ts';

/**
 * M8 story grouping defaults, chosen for precision on real data (Dec 2026): a wrong merge hides a story, a
 * missed one only repeats it. Similarities are day-centred cosines, not raw ones.
 */
export const GROUPING_DEFAULTS: GroupingSettings = { titleOverlap: 0.8, meaningThreshold: 0.75, meaningBand: 0.2, maxHours: 72, modelChecks: 20 };

const SETTING_SCHEMAS: Record<string, ZodType> = {
  'interests.min_support': z.number().int().min(2).max(100),
  'interests.cluster_threshold': z.number().min(0).max(1),
  'interests.grounding_floor': z.number().min(0).max(1),
  'interests.match_threshold': z.number().min(0).max(1),
  'scoring.min_similarity': z.number().min(0).max(1),
  'edition.section_weights': z.record(z.string(), z.number().min(0)),
  'edition.section_order': z.array(z.string().min(1)),
  'scoring.coverage': z.number().min(0),
  'edition.timezone': z.string().refine(value => canonicalTimezone(value) !== null, 'must be an IANA time zone')
    .transform(value => canonicalTimezone(value)!),
  'edition.word_budget': z.number().int().min(50),
  'edition.min_leads': z.number().int().min(1),
  'edition.max_leads': z.number().int().min(1),
  'edition.style': z.enum(['editorial', 'bullets']),
  'edition.show_theme_links': z.boolean(),
  'edition.weight.engagement': z.number().min(0),
  'edition.weight.story': z.number().min(0),
  'edition.weight.theme': z.number().min(0),
  // v6 social signals.
  'social.bluesky': z.boolean(),
  'social.mastodon': z.boolean(),
  'social.instagram': z.boolean(),
  'social.feed_kind_weights': z.object({following:z.number().min(0).max(10),home:z.number().min(0).max(10),list:z.number().min(0).max(10),custom:z.number().min(0).max(10),hashtag:z.number().min(0).max(10)}).strict(),
  'social.feed_weights': z.record(z.string().uuid(), z.number().min(0).max(10)),
  'social.match_threshold': z.number().min(0).max(1),
  'social.match_band': z.number().min(0).max(1),
  'social.cluster_threshold': z.number().min(0).max(1),
  'social.min_cluster_authors': z.number().int().min(1).max(100),
  'social.mute_threshold': z.number().min(0).max(1),
  'social.text_mute_threshold': z.number().min(0).max(1),
  'edition.social_topics_max': z.number().int().min(0).max(10),
  'edition.summary': z.boolean(),
  'edition.summary_words': z.number().int().min(20).max(400),
  'scoring.social': z.number().min(0),
  // M8 story grouping.
  'grouping.title_overlap': z.number().min(0.5).max(1),
  'grouping.meaning_threshold': z.number().min(0).max(1),
  'grouping.meaning_band': z.number().min(0).max(1),
  'grouping.max_hours': z.number().min(1).max(24 * 14),
  'grouping.model_checks': z.number().int().min(0).max(200),
  'edition.widely_covered': z.number().int().min(2).max(50),
};

const DEFAULTS: Record<string, unknown> = {
  'interests.min_support': 3,
  'interests.cluster_threshold': 0.35,
  'interests.grounding_floor': 0.6,
  'interests.match_threshold': 0.75,
  'scoring.min_similarity': DEFAULT_MIN_SIMILARITY,
  'scoring.coverage': 0.15,
  'edition.timezone': 'UTC',
  'edition.word_budget': 3000,
  'edition.section_weights': {},
  'edition.section_order': [],
  'edition.min_leads': 3,
  'edition.max_leads': 6,
  'edition.style': 'editorial',
  'edition.show_theme_links': true,
  'edition.weight.engagement': DEFAULT_WEIGHTS.engagement,
  'edition.weight.story': DEFAULT_WEIGHTS.storySimilarity,
  'edition.weight.theme': DEFAULT_WEIGHTS.themeSimilarity,
  'social.bluesky': true,
  'social.mastodon': true,
  'social.instagram': true,
  'social.feed_kind_weights': {following:1,home:1,list:1,custom:0.6,hashtag:0.5},
  'social.feed_weights': {},
  // Calibrated on real data, Dec 2026: accept at 0.60; 0.50–0.60 goes to a model yes/no check.
  'social.match_threshold': 0.6,
  'social.match_band': 0.1,
  // Calibrated on real data, Dec 2026: average-link cut on day-centered post embeddings.
  'social.cluster_threshold': 0.35,
  'social.min_cluster_authors': 3,
  // M7: cosine between topic centroids at or above which a mute hides a topic (see signals/mutes.ts).
  'social.mute_threshold': MUTE_THRESHOLD,
  // M9: an imported mute is only a title, embedded on the query side, so it is compared with topic centroids on
  // its own scale. Calibrated on stored vectors, Dec 2026 (scripts/text-mute-calibrate.ts): see TEXT_MUTE_THRESHOLD.
  'social.text_mute_threshold': TEXT_MUTE_THRESHOLD,
  'edition.social_topics_max': 3,
  'edition.summary': true,
  'edition.summary_words': 120,
  // A small start, comparable to two-source coverage; calibrate with more days of data.
  'scoring.social': 0.1,
  // M8: see GROUPING_DEFAULTS.
  'grouping.title_overlap': GROUPING_DEFAULTS.titleOverlap,
  'grouping.meaning_threshold': GROUPING_DEFAULTS.meaningThreshold,
  'grouping.meaning_band': GROUPING_DEFAULTS.meaningBand,
  'grouping.max_hours': GROUPING_DEFAULTS.maxHours,
  'grouping.model_checks': GROUPING_DEFAULTS.modelChecks,
  'edition.widely_covered': 3,
};

export const SETTING_KEYS = Object.keys(SETTING_SCHEMAS);

export type EditionStyle = 'editorial' | 'bullets';

export interface EditionSettings {
  wordBudget: number;
  minSimilarity: number;
  coverageWeight: number;
  timezone: string;
  sectionWeights: Record<string,number>;
  sectionOrder: string[];
  minLeads: number;
  maxLeads: number;
  style: EditionStyle;
  showThemeLinks: boolean;
  weights: ScoreWeights;
  socialWeight: number;
  social: SocialSettings;
  grouping: GroupingSettings;
  /** "Widely covered" from this many distinct sources. */
  widelyCovered: number;
}

export interface SocialSettings {
  enabled: Record<SocialPlatform, boolean>;
  feedWeights: Record<string, number>;
  feedKindWeights?: Record<string,number>;
  matchThreshold: number;
  matchBand: number;
  clusterThreshold: number;
  minClusterAuthors: number;
  /** M7: a topic this close (cosine of centroids) to a muted topic is hidden. */
  muteThreshold: number;
  textMuteThreshold: number;
  topicsMax: number;
  summary: boolean;
  summaryWords: number;
}

export function settingDefault(key: string): unknown {
  return DEFAULTS[key];
}

/** Validate a raw (JSON) value for a setting key. Returns the parsed value. */
export function validateSetting(key: string, value: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const schema = SETTING_SCHEMAS[key];
  if (!schema) return { ok: false, error: `unknown setting key: ${key}` };
  const result = schema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues.map((i) => i.message).join('; ');
    return { ok: false, error: `invalid value for ${key}: ${details}` };
  }
  return { ok: true, value: result.data };
}

export async function getSetting(
  db: Kysely<Database>,
  workspaceId: string,
  key: string,
): Promise<unknown> {
  const result = await sql<{ value: unknown }>`
    select value from workspace_setting where workspace_id = ${workspaceId} and key = ${key}
  `.execute(db);
  if (key === 'edition.timezone' && result.rows[0]?.value !== undefined) {
    const resolved = resolveStoredTimezone(result.rows[0].value);
    if (resolved.fellBack) await recordTimezoneFallback(db, workspaceId);
    return resolved.timezone;
  }
  return result.rows[0]?.value ?? DEFAULTS[key];
}

export async function setSetting(
  db: Kysely<Database>,
  workspaceId: string,
  key: string,
  value: unknown,
): Promise<void> {
  const validated = validateSetting(key, value);
  if (!validated.ok) throw new Error(validated.error);
  await sql`
    insert into workspace_setting (workspace_id, key, value)
    values (${workspaceId}, ${key}, ${JSON.stringify(validated.value)}::jsonb)
    on conflict (workspace_id, key) do update set
      value = excluded.value, updated_at = now()
  `.execute(db);
}

/** Load all edition settings for a workspace, merged over the defaults. */
export async function loadEditionSettings(
  db: Kysely<Database>,
  workspaceId: string,
): Promise<EditionSettings> {
  const result = await sql<{ key: string; value: unknown }>`
    select key, value from workspace_setting where workspace_id = ${workspaceId}
  `.execute(db);
  const stored = new Map<string, unknown>();
  for (const row of result.rows) stored.set(row.key, row.value);

  const number = (key: string): number => {
    const v = stored.get(key) ?? DEFAULTS[key];
    return typeof v === 'number' ? v : Number(v);
  };

  const flag = (key: string): boolean => (stored.get(key) ?? DEFAULTS[key]) === true;
  const style = stored.get('edition.style') ?? DEFAULTS['edition.style'];
  const showThemeLinks = stored.get('edition.show_theme_links') ?? DEFAULTS['edition.show_theme_links'];
  const storedZone = stored.get('edition.timezone');
  let timezone = String(DEFAULTS['edition.timezone']);
  if (storedZone !== undefined) {
    const resolved = resolveStoredTimezone(storedZone);
    timezone = resolved.timezone;
    if (resolved.fellBack) await recordTimezoneFallback(db, workspaceId);
  }

  return {
    wordBudget: number('edition.word_budget'),
    minSimilarity: number('scoring.min_similarity'),
    coverageWeight: number('scoring.coverage'),
    timezone,
    sectionWeights: (stored.get('edition.section_weights') ?? {}) as Record<string,number>,
    sectionOrder: (stored.get('edition.section_order') ?? []) as string[],
    minLeads: number('edition.min_leads'),
    maxLeads: number('edition.max_leads'),
    style: style === 'bullets' ? 'bullets' : 'editorial',
    showThemeLinks: showThemeLinks === true,
    weights: {
      engagement: number('edition.weight.engagement'),
      storySimilarity: number('edition.weight.story'),
      themeSimilarity: number('edition.weight.theme'),
    },
    socialWeight: number('scoring.social'),
    grouping: {
      titleOverlap: number('grouping.title_overlap'),
      meaningThreshold: number('grouping.meaning_threshold'),
      meaningBand: number('grouping.meaning_band'),
      maxHours: number('grouping.max_hours'),
      modelChecks: number('grouping.model_checks'),
    },
    widelyCovered: number('edition.widely_covered'),
    social: {
      enabled: { bluesky: flag('social.bluesky'), mastodon: flag('social.mastodon'), instagram: flag('social.instagram') },
      feedWeights: (stored.get('social.feed_weights') ?? {}) as Record<string, number>,
      feedKindWeights: (stored.get('social.feed_kind_weights') ?? DEFAULTS['social.feed_kind_weights']) as Record<string, number>,
      matchThreshold: number('social.match_threshold'),
      matchBand: number('social.match_band'),
      clusterThreshold: number('social.cluster_threshold'),
      minClusterAuthors: number('social.min_cluster_authors'),
      muteThreshold: number('social.mute_threshold'),
      textMuteThreshold: number('social.text_mute_threshold'),
      topicsMax: number('edition.social_topics_max'),
      summary: flag('edition.summary'),
      summaryWords: number('edition.summary_words'),
    },
  };
}
