import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { DEFAULT_TIME, latestPastSlot } from '../schedule.ts';
import { quotasFeatureValue } from '../quotas.ts';
import { resolveMailSettings } from '../mail/settings.ts';
import { resolveStoredTimezone } from '../edition/window.ts';

export const FEATURE_KEYS = ['signup', 'billing', 'quotas', 'reader_schedules', 'packs', 'shared_prefetch', 'search_indexing', 'edition_mail'] as const;
export type FeatureKey = typeof FEATURE_KEYS[number];
export type SearchIndexing = 'off' | 'demo' | 'all';
export interface Features { signup: 'closed' | 'waitlist' | 'open'; billing: boolean; quotas: boolean; reader_schedules: boolean; packs: boolean; shared_prefetch: boolean; search_indexing: SearchIndexing; edition_mail: boolean }
export const FEATURE_DEFAULTS: Features = { signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: 'off', edition_mail: true };
export const FEATURE_ENV: Record<FeatureKey, string> = {
  signup: 'LF_SIGNUP', billing: 'LF_BILLING', quotas: 'LF_QUOTAS', reader_schedules: 'LF_READER_SCHEDULES', packs: 'LF_PACKS', shared_prefetch: 'LF_SHARED_PREFETCH', search_indexing: 'LF_SEARCH_INDEXING', edition_mail: 'LF_EDITION_MAIL',
};

/** Whether search engines and crawlers may index this instance, and what they may index. Off by default. */
export async function searchIndexingEnabled(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<SearchIndexing> {
  return (await features(db, env)).values.search_indexing;
}

function valid(key: FeatureKey, value: unknown): boolean {
  if (key === 'search_indexing') return value === 'off' || value === 'demo' || value === 'all';
  return key === 'signup' ? value === 'closed' || value === 'waitlist' || value === 'open' : typeof value === 'boolean';
}

/** Saved before the setting had three values: true meant everything was indexable, false meant nothing. */
function normalizeSearchIndexing(value: unknown): unknown {
  if (value === true || value === 'on' || value === 'true') return 'all';
  if (value === false || value === 'off' || value === 'false') return 'off';
  if (value === 'demo' || value === 'all') return value;
  return value;
}

function flagValue(raw: string): boolean | undefined {
  return raw === 'on' || raw === 'true' || raw === '1' ? true : raw === 'off' || raw === 'false' || raw === '0' ? false : undefined;
}

function searchIndexingValue(raw: string): SearchIndexing | undefined {
  if (raw === 'demo') return 'demo';
  if (raw === 'all') return 'all';
  const flag = flagValue(raw);
  return flag === true ? 'all' : flag === false ? 'off' : undefined;
}

export const SEARCH_INDEXING_TTL_MS = 30_000;
let searchIndexingCache: { value: SearchIndexing; expiresAt: number } | null = null;
let searchIndexingLoad: { generation: number; promise: Promise<void> } | null = null;
let searchIndexingGeneration = 0;

function envSearchIndexing(env: NodeJS.ProcessEnv): SearchIndexing | undefined {
  const raw = env[FEATURE_ENV.search_indexing];
  if (raw === undefined) return undefined;
  // A set but unrecognised value (including an empty string) fails closed to off.
  return searchIndexingValue(raw) ?? 'off';
}

/** Cached answer for the request path, without reading the database. Environment wins; otherwise off. */
export function cachedSearchIndexing(env: NodeJS.ProcessEnv = process.env): SearchIndexing {
  const fromEnv = envSearchIndexing(env);
  if (fromEnv !== undefined) return fromEnv;
  return searchIndexingCache?.value ?? 'off';
}

/** Refresh the cached value in the background when missing or past its TTL; never waits. */
export function refreshSearchIndexing(load: () => Promise<SearchIndexing>, options: { env?: NodeJS.ProcessEnv; now?: number } = {}): void {
  const env = options.env ?? process.env;
  if (envSearchIndexing(env) !== undefined) return;
  const now = options.now ?? Date.now();
  if (searchIndexingCache && searchIndexingCache.expiresAt > now) return;
  if (searchIndexingLoad && searchIndexingLoad.generation === searchIndexingGeneration) return;
  const generation = searchIndexingGeneration;
  let promise: Promise<void>;
  promise = Promise.resolve().then(load).then(value => {
    if (generation !== searchIndexingGeneration) return;
    searchIndexingCache = { value, expiresAt: Date.now() + SEARCH_INDEXING_TTL_MS };
  }, () => {
    if (generation !== searchIndexingGeneration) return;
    searchIndexingCache = { value: 'off', expiresAt: Date.now() + SEARCH_INDEXING_TTL_MS };
  }).finally(() => {
    if (searchIndexingLoad?.promise === promise) searchIndexingLoad = null;
  });
  searchIndexingLoad = { generation, promise };
}

/** Update the cache after saving the setting so the next request sees it at once. */
export function setSearchIndexingCache(value: SearchIndexing): void {
  searchIndexingGeneration++;
  searchIndexingCache = { value, expiresAt: Date.now() + SEARCH_INDEXING_TTL_MS };
  searchIndexingLoad = null;
}

export function invalidateSearchIndexingCache(): void {
  searchIndexingGeneration++;
  searchIndexingCache = null;
  searchIndexingLoad = null;
}

/** The one feature flag the feeds step and prefetch runner need, without reading every feature. */
export async function sharedPrefetchEnabled(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const raw = env[FEATURE_ENV.shared_prefetch];
  if (raw !== undefined) return raw === 'on' || raw === 'true' || raw === '1';
  const value = (await sql<{ value: unknown }>`select value from instance_setting where key = 'feature.shared_prefetch'`.execute(db)).rows[0]?.value;
  return value === true;

}

/** Environment overrides saved values. Invalid values fail closed. */
export async function features(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<{ values: Features; environment: FeatureKey[] }> {
  const rows = (await sql<{ key: string; value: unknown }>`select key,value from instance_setting where key = any(${FEATURE_KEYS.map(k => `feature.${k}`)}::text[])`.execute(db)).rows;
  const values = { ...FEATURE_DEFAULTS };
  const environment: FeatureKey[] = [];
  for (const key of FEATURE_KEYS) {
    const raw = env[FEATURE_ENV[key]];
    let value: unknown = key === 'quotas'
      ? quotasFeatureValue(rows.find(row => row.key === `feature.${key}`)?.value, env)
      : rows.find(row => row.key === `feature.${key}`)?.value;
    if (key === 'search_indexing') value = normalizeSearchIndexing(value);
    if (raw !== undefined) {
      environment.push(key);
      if (key === 'quotas') value = quotasFeatureValue(undefined, env);
      else if (key === 'signup') value = raw;
      else if (key === 'search_indexing') value = searchIndexingValue(raw);
      else {
        const parsed = flagValue(raw);
        value = parsed === undefined && key === 'packs' ? false : parsed;
      }
    }
    if (valid(key, value)) (values as unknown as Record<string, unknown>)[key] = value;
  }
  return { values, environment };
}

export async function saveFeatures(db: Kysely<Database>, input: Features, userId: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const normalized = { ...FEATURE_DEFAULTS, ...input };
  for (const key of FEATURE_KEYS) if (!valid(key, normalized[key])) throw new Error('Choose a valid setting.');
  // Opening signup or the waitlist needs an instance admin and mail.
  if (env[FEATURE_ENV.signup] === undefined && normalized.signup !== 'closed') {
    const admin = (await sql<{ ok: boolean }>`select exists (select 1 from app_user where is_admin) as ok`.execute(db)).rows[0]?.ok === true;
    if (!admin) throw new Error('Set up the first instance admin before opening signup or the waitlist.');
    const mail = await resolveMailSettings(db, env);
    if (!mail.config) throw new Error('Set up mail before opening signup or the waitlist.');
  }
  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 8)`.execute(trx);
    for (const key of FEATURE_KEYS) {
      if (env[FEATURE_ENV[key]] !== undefined) continue;
      const name = `feature.${key}`;
      const old = (await sql<{ value: unknown }>`select value from instance_setting where key=${name}`.execute(trx)).rows[0]?.value;
      if (old === normalized[key]) continue;
      await sql`insert into instance_setting(key,value) values (${name},${JSON.stringify(normalized[key])}::jsonb)
        on conflict (key) do update set value=excluded.value,updated_at=now()`.execute(trx);
      await sql`insert into instance_setting_change(user_id,key,old_value,new_value)
        values (${userId},${name},${JSON.stringify(old ?? null)}::jsonb,${JSON.stringify(normalized[key])}::jsonb)`.execute(trx);
    }
  });
  if (env[FEATURE_ENV.search_indexing] !== undefined) invalidateSearchIndexingCache();
  else setSearchIndexingCache(normalized.search_indexing);
}

/** Called only for newly created workspaces, not when the feature is later enabled. */
export async function initializeSchedule(db: Kysely<Database>, workspaceId: string, now = new Date()): Promise<void> {
  if ((await features(db)).values.reader_schedules) {
    const stored = (await sql<{timezone:string}>`select coalesce((select value #>> '{}' from workspace_setting
      where workspace_id=${workspaceId} and key='edition.timezone'),'UTC') as timezone`.execute(db)).rows[0]!.timezone;
    const timezone = resolveStoredTimezone(stored).timezone;
    const last = latestPastSlot(now, DEFAULT_TIME, timezone);
    await sql`insert into edition_schedule(workspace_id,enabled,local_time,last_day) values (${workspaceId},true,${DEFAULT_TIME},${last})`.execute(db);
  }
}
