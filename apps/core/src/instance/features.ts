import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { DEFAULT_TIME, latestPastSlot } from '../schedule.ts';
import { quotasFeatureValue } from '../quotas.ts';

export const FEATURE_KEYS = ['signup', 'billing', 'quotas', 'reader_schedules', 'packs', 'shared_prefetch', 'search_indexing'] as const;
export type FeatureKey = typeof FEATURE_KEYS[number];
export interface Features { signup: 'closed' | 'waitlist' | 'open'; billing: boolean; quotas: boolean; reader_schedules: boolean; packs: boolean; shared_prefetch: boolean; search_indexing: boolean }
export const FEATURE_DEFAULTS: Features = { signup: 'closed', billing: false, quotas: false, reader_schedules: false, packs: true, shared_prefetch: false, search_indexing: false };
export const FEATURE_ENV: Record<FeatureKey, string> = {
  signup: 'LF_SIGNUP', billing: 'LF_BILLING', quotas: 'LF_QUOTAS', reader_schedules: 'LF_READER_SCHEDULES', packs: 'LF_PACKS', shared_prefetch: 'LF_SHARED_PREFETCH', search_indexing: 'LF_SEARCH_INDEXING',

};

/** Whether search engines and crawlers may index this instance. Off (deny) by default. */
export async function searchIndexingEnabled(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return (await features(db, env)).values.search_indexing;
}

function valid(key: FeatureKey, value: unknown): boolean {
  return key === 'signup' ? value === 'closed' || value === 'waitlist' || value === 'open' : typeof value === 'boolean';
}

function flagValue(raw: string): boolean | undefined {
  return raw === 'on' || raw === 'true' || raw === '1' ? true : raw === 'off' || raw === 'false' || raw === '0' ? false : undefined;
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
    if (raw !== undefined) {
      environment.push(key);
      if (key === 'quotas') value = quotasFeatureValue(undefined, env);
      else if (key === 'signup') value = raw;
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
}

/** Called only for newly created workspaces, not when the feature is later enabled. */
export async function initializeSchedule(db: Kysely<Database>, workspaceId: string, now = new Date()): Promise<void> {
  if ((await features(db)).values.reader_schedules) {
    const timezone = (await sql<{timezone:string}>`select coalesce((select value #>> '{}' from workspace_setting
      where workspace_id=${workspaceId} and key='edition.timezone'),'UTC') as timezone`.execute(db)).rows[0]!.timezone;
    const last = latestPastSlot(now, DEFAULT_TIME, timezone);
    await sql`insert into edition_schedule(workspace_id,enabled,local_time,last_day) values (${workspaceId},true,${DEFAULT_TIME},${last})`.execute(db);
  }
}
