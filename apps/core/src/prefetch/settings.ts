import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { configureBackgroundModelLimits, DEFAULT_BACKGROUND_MODEL_LIMITS, type BackgroundModelLimits } from '../models/concurrency.ts';

/**
 * Operator settings for the shared-sources background job. The feature switch is in
 * `instance/features.ts` (`shared_prefetch`, LF_SHARED_PREFETCH); these three settings tune how
 * much of the model endpoints it may use. Environment variables override saved values, as with
 * the other instance features.
 */
export const PREFETCH_KEYS = ['prefetch.model_share_percent', 'prefetch.chat_rpm', 'prefetch.embedding_rpm'] as const;
export type PrefetchSettingKey = typeof PREFETCH_KEYS[number];
export interface PrefetchSettings {
  modelSharePercent: number;
  chatRpm: number;
  embeddingRpm: number;
}
export const PREFETCH_DEFAULTS: PrefetchSettings = {
  modelSharePercent: DEFAULT_BACKGROUND_MODEL_LIMITS.sharePercent,
  chatRpm: DEFAULT_BACKGROUND_MODEL_LIMITS.rpmChat,
  embeddingRpm: DEFAULT_BACKGROUND_MODEL_LIMITS.rpmEmbedding,
};
export const PREFETCH_LIMITS: Record<keyof PrefetchSettings, number> = {
  modelSharePercent: 100,
  chatRpm: 1_000_000,
  embeddingRpm: 1_000_000,
};
export const PREFETCH_ENV: Record<keyof PrefetchSettings, string> = {
  modelSharePercent: 'LF_PREFETCH_MODEL_SHARE',
  chatRpm: 'LF_PREFETCH_CHAT_RPM',
  embeddingRpm: 'LF_PREFETCH_EMBEDDING_RPM',
};
export const PREFETCH_KEY_BY_FIELD: Record<keyof PrefetchSettings, PrefetchSettingKey> = {
  modelSharePercent: 'prefetch.model_share_percent',
  chatRpm: 'prefetch.chat_rpm',
  embeddingRpm: 'prefetch.embedding_rpm',
};
const FIELD_BY_KEY: Record<PrefetchSettingKey, keyof PrefetchSettings> = {
  'prefetch.model_share_percent': 'modelSharePercent',
  'prefetch.chat_rpm': 'chatRpm',
  'prefetch.embedding_rpm': 'embeddingRpm',
};
const LABELS: Record<keyof PrefetchSettings, string> = {
  modelSharePercent: 'Model slot share (percent)',
  chatRpm: 'Chat requests per minute',
  embeddingRpm: 'Embedding requests per minute',
};

function clean(settings: PrefetchSettings): PrefetchSettings {
  const out = { ...PREFETCH_DEFAULTS };
  for (const field of Object.keys(PREFETCH_KEY_BY_FIELD) as Array<keyof PrefetchSettings>) {
    const value = settings[field];
    if (Number.isInteger(value) && value >= 0 && value <= PREFETCH_LIMITS[field]) out[field] = value;
  }
  return out;
}

export function validatePrefetchSettings(input: PrefetchSettings):
  { ok: true; value: PrefetchSettings } | { ok: false; error: string; field: keyof PrefetchSettings } {
  for (const field of Object.keys(PREFETCH_KEY_BY_FIELD) as Array<keyof PrefetchSettings>) {
    const value = input[field];
    if (!Number.isInteger(value) || value < 0 || value > PREFETCH_LIMITS[field]) {
      return { ok: false, error: `${LABELS[field]} must be a whole number from 0 to ${PREFETCH_LIMITS[field]}.`, field };
    }
  }
  return { ok: true, value: clean(input) };
}

function fromEnv(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Saved values, with environment overrides. Invalid saved or env values fall back to defaults. */
export async function prefetchSettings(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<{
  values: PrefetchSettings; environment: Array<keyof PrefetchSettings>;
}> {
  const rows = (await sql<{ key: PrefetchSettingKey; value: unknown }>`
    select key, value from instance_setting where key = any(${PREFETCH_KEYS as unknown as string[]}::text[])
  `.execute(db)).rows;
  const values = { ...PREFETCH_DEFAULTS };
  for (const row of rows) {
    const field = FIELD_BY_KEY[row.key];
    if (!field) continue;
    if (typeof row.value === 'number' && Number.isInteger(row.value) && row.value >= 0 && row.value <= PREFETCH_LIMITS[field]) {
      values[field] = row.value;
    }
  }
  const environment: Array<keyof PrefetchSettings> = [];
  for (const field of Object.keys(PREFETCH_KEY_BY_FIELD) as Array<keyof PrefetchSettings>) {
    const raw = env[PREFETCH_ENV[field]];
    if (raw === undefined || raw.trim() === '') continue;
    environment.push(field);
    const parsed = fromEnv(raw);
    if (parsed !== undefined && parsed <= PREFETCH_LIMITS[field]) values[field] = parsed;
    else values[field] = PREFETCH_DEFAULTS[field];
  }
  return { values, environment };
}

export async function savePrefetchSettings(db: Kysely<Database>, input: PrefetchSettings, userId: string | null, env: NodeJS.ProcessEnv = process.env): Promise<PrefetchSettings> {
  const checked = validatePrefetchSettings(input);
  if (!checked.ok) throw new Error(checked.error);
  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 11)`.execute(trx);
    for (const field of Object.keys(PREFETCH_KEY_BY_FIELD) as Array<keyof PrefetchSettings>) {
      if (env[PREFETCH_ENV[field]] !== undefined) continue;
      const key = PREFETCH_KEY_BY_FIELD[field];
      const value = checked.value[field];
      const old = (await sql<{ value: unknown }>`select value from instance_setting where key = ${key}`.execute(trx)).rows[0]?.value;
      if (old === value) continue;
      await sql`insert into instance_setting(key,value) values (${key},${JSON.stringify(value)}::jsonb)
        on conflict (key) do update set value=excluded.value,updated_at=now()`.execute(trx);
      await sql`insert into instance_setting_change(user_id,key,old_value,new_value)
        values (${userId},${key},${JSON.stringify(old ?? null)}::jsonb,${JSON.stringify(value)}::jsonb)`.execute(trx);
    }
  });
  return checked.value;
}

export function toBackgroundLimits(settings: PrefetchSettings): BackgroundModelLimits {
  return { sharePercent: settings.modelSharePercent, rpmChat: settings.chatRpm, rpmEmbedding: settings.embeddingRpm };
}

/** Read settings for this process and apply them to the process-wide model slot/budget limiter. */
export async function applyPrefetchModelLimits(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<PrefetchSettings> {
  const { values } = await prefetchSettings(db, env);
  configureBackgroundModelLimits(toBackgroundLimits(values));
  return values;
}

export interface PrefetchState {
  lastRunAt: string;
  lastOutcome: 'done' | 'idle' | 'deferred' | 'models-unset' | 'error' | 'stopped';
  counts?: Record<string, number>;
}
/** Same-outcome status writes are throttled to this interval (a changed outcome writes at once). */
export const PREFETCH_STATE_THROTTLE_MS = 10_000;
const STATE_KEY = 'prefetch.state';

export async function loadPrefetchState(db: Kysely<Database>): Promise<PrefetchState | null> {
  const value = (await sql<{ value: unknown }>`select value from instance_setting where key = ${STATE_KEY}`.execute(db)).rows[0]?.value;
  if (!value || typeof value !== 'object') return null;
  const state = value as Partial<PrefetchState>;
  if (typeof state.lastRunAt !== 'string' || typeof state.lastOutcome !== 'string') return null;
  const outcomes = new Set(['done', 'idle', 'deferred', 'models-unset', 'error', 'stopped']);
  if (!outcomes.has(state.lastOutcome)) return null;
  const counts: Record<string, number> = {};
  if (state.counts && typeof state.counts === 'object') {
    for (const [key, count] of Object.entries(state.counts)) {
      if (typeof count === 'number' && Number.isFinite(count) && !key.includes('title') && !key.includes('url')) counts[key] = count;
    }
  }
  return { lastRunAt: state.lastRunAt, lastOutcome: state.lastOutcome as PrefetchState['lastOutcome'], counts };
}

export async function savePrefetchState(db: Kysely<Database>, state: PrefetchState, opts: { force?: boolean } = {}): Promise<void> {
  if (!opts.force) {
    const existing = (await sql<{ outcome: string | null; fresh: boolean }>`
      select value->>'lastOutcome' as outcome, updated_at > now() - (${PREFETCH_STATE_THROTTLE_MS} * interval '1 millisecond') as fresh
      from instance_setting where key = ${STATE_KEY}`.execute(db)).rows[0];
    if (existing?.fresh && existing.outcome === state.lastOutcome) return;
  }
  await sql`insert into instance_setting(key,value) values (${STATE_KEY},${JSON.stringify(state)}::jsonb)
    on conflict (key) do update set value=excluded.value,updated_at=now()`.execute(db);
}
