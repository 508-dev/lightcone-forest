import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Rewrite stored `edition.timezone` values into canonical IANA names.
 *
 * Older writes accepted any string Intl understood, including aliases, wrong casing, POSIX-style
 * names and numeric offsets. Reads now resolve legacy values tolerantly too, but rewriting them
 * once keeps schedules, settings forms and SQL day windows on canonical names.
 *
 * - Aliases and casing map through the runtime's IANA list (Asia/Calcutta -> Asia/Kolkata,
 *   europe/london -> Europe/London, EST5EDT -> America/New_York, GMT -> UTC).
 * - Offset strings such as `+05:00` meant UTC+5 to the reader. Postgres's Etc/GMT names invert the
 *   sign, so UTC+5 is `Etc/GMT-5` and UTC-5 is `Etc/GMT+5`. Offsets with non-zero minutes, more
 *   than 14 hours east, or more than 12 hours west (where Postgres has no Etc zone) become UTC.
 * - Anything else unmappable becomes UTC.
 *
 * workspace_setting has forced row-level security, so lift it for the update and restore it.
 * The migration is idempotent: canonical values are left as they are.
 */
const NODE_TIMEZONES = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);
const OLD_ZONE_NAMES: Record<string, string> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};
const SAFE_ZONE_NAME = /^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/;
const ETC_FIXED_ZONE = /^Etc\/GMT(?:-(?:[0-9]|1[0-4])|\+(?:[0-9]|1[0-2]))$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function canonical(value: string): string | null {
  if (!value || value.length > 100 || CONTROL_CHARS.test(value)) return null;
  if (value === 'UTC') return 'UTC';
  if (NODE_TIMEZONES.has(value)) return OLD_ZONE_NAMES[value] ?? value;
  if (!SAFE_ZONE_NAME.test(value)) return null;
  try {
    const resolved = new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
    if (ETC_FIXED_ZONE.test(value) && resolved === value) return value;
    if (!NODE_TIMEZONES.has(resolved)) return null;
    return OLD_ZONE_NAMES[resolved] ?? resolved;
  } catch { return null; }
}

function rewrite(value: unknown): string {
  if (typeof value !== 'string') return 'UTC';
  const raw = value.trim();
  const offset = /^([+-])(\d{1,2}):(\d{2})$/.exec(raw);
  if (offset) {
    if (offset[3] !== '00') return 'UTC';
    const hours = Number(offset[2]);
    if (hours === 0) return 'UTC';
    if (hours > (offset[1] === '-' ? 12 : 14)) return 'UTC';
    return `Etc/GMT${offset[1] === '+' ? '-' : '+'}${hours}`;
  }
  const strict = canonical(raw);
  if (strict) return strict;
  try {
    const resolved = new Intl.DateTimeFormat('en', { timeZone: raw }).resolvedOptions().timeZone;
    const mapped = canonical(resolved);
    if (mapped) return mapped;
  } catch { /* fall through to UTC */ }
  return 'UTC';
}

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table workspace_setting no force row level security`.execute(db);
  try {
    const rows = (await sql<{ workspace_id: string; value: unknown }>`select workspace_id, value
      from workspace_setting where key = 'edition.timezone'`.execute(db)).rows;
    for (const row of rows) {
      const next = rewrite(row.value);
      if (typeof row.value === 'string' && next === row.value) continue;
      await sql`update workspace_setting set value = ${JSON.stringify(next)}::jsonb
        where workspace_id = ${row.workspace_id} and key = 'edition.timezone'`.execute(db);
    }
  } finally {
    await sql`alter table workspace_setting force row level security`.execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  throw new Error('The time zone backfill migration is forward-only');
}
