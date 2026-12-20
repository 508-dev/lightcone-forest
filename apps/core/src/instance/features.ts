import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

export const FEATURE_KEYS = ['signup', 'billing', 'quotas', 'reader_schedules'] as const;
export type FeatureKey = typeof FEATURE_KEYS[number];
export interface Features { signup: 'closed' | 'waitlist' | 'open'; billing: boolean; quotas: boolean; reader_schedules: boolean }
export const FEATURE_DEFAULTS: Features = { signup: 'closed', billing: false, quotas: false, reader_schedules: false };
export const FEATURE_ENV: Record<FeatureKey, string> = {
  signup: 'LF_SIGNUP', billing: 'LF_BILLING', quotas: 'LF_QUOTAS', reader_schedules: 'LF_READER_SCHEDULES',
};

function valid(key: FeatureKey, value: unknown): boolean {
  return key === 'signup' ? value === 'closed' || value === 'waitlist' || value === 'open' : typeof value === 'boolean';
}

/** Environment overrides saved values. Invalid values fail closed. */
export async function features(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<{ values: Features; environment: FeatureKey[] }> {
  const rows = (await sql<{ key: string; value: unknown }>`select key,value from instance_setting where key = any(${FEATURE_KEYS.map(k => `feature.${k}`)}::text[])`.execute(db)).rows;
  const values = { ...FEATURE_DEFAULTS };
  const environment: FeatureKey[] = [];
  for (const key of FEATURE_KEYS) {
    const raw = env[FEATURE_ENV[key]];
    let value: unknown = rows.find(row => row.key === `feature.${key}`)?.value;
    if (raw !== undefined) {
      environment.push(key);
      value = key === 'signup' ? raw : raw === 'on' || raw === 'true' || raw === '1' ? true : raw === 'off' || raw === 'false' || raw === '0' ? false : undefined;
    }
    if (valid(key, value)) (values as unknown as Record<string, unknown>)[key] = value;
  }
  return { values, environment };
}

export async function saveFeatures(db: Kysely<Database>, input: Features, userId: string): Promise<void> {
  for (const key of FEATURE_KEYS) if (!valid(key, input[key])) throw new Error('Choose a valid setting.');
  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 8)`.execute(trx);
    for (const key of FEATURE_KEYS) {
      if (process.env[FEATURE_ENV[key]] !== undefined) continue;
      const name = `feature.${key}`;
      const old = (await sql<{ value: unknown }>`select value from instance_setting where key=${name}`.execute(trx)).rows[0]?.value;
      if (old === input[key]) continue;
      await sql`insert into instance_setting(key,value) values (${name},${JSON.stringify(input[key])}::jsonb)
        on conflict (key) do update set value=excluded.value,updated_at=now()`.execute(trx);
      await sql`insert into instance_setting_change(user_id,key,old_value,new_value)
        values (${userId},${name},${JSON.stringify(old ?? null)}::jsonb,${JSON.stringify(input[key])}::jsonb)`.execute(trx);
    }
  });
}

/** Called only for newly created workspaces, not when the feature is later enabled. */
export async function initializeSchedule(db: Kysely<Database>, workspaceId: string): Promise<void> {
  if ((await features(db)).values.reader_schedules) {
    await sql`insert into edition_schedule(workspace_id,enabled,local_time) values (${workspaceId},true,'06:00')`.execute(db);
  }
}
