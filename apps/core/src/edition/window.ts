import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { wallClock } from '../local-time.ts';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// The ICU build behind Node can list older IANA names that current Postgres tzdata no longer
// accepts (for example Asia/Calcutta), so store and offer the modern canonical names instead.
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
export const IANA_TIMEZONES: readonly string[] = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone').map(zone => OLD_ZONE_NAMES[zone] ?? zone)])].sort();
// Postgres tzdata has Etc/GMT-0..-14 and Etc/GMT+0..+12, but not Etc/GMT+13/+14.
const ETC_ZONES = [
  ...Array.from({ length: 13 }, (_, hours) => `Etc/GMT+${hours}`),
  ...Array.from({ length: 15 }, (_, hours) => `Etc/GMT-${hours}`),
];
/** Every canonical name the strict writer or tolerant read resolver can return. */
export const CANONICAL_TIMEZONES: readonly string[] = [...new Set([
  'UTC', ...IANA_TIMEZONES, ...Object.values(OLD_ZONE_NAMES), ...ETC_ZONES,
])].sort();
const SAFE_ZONE_NAME = /^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/;
// Fixed-offset IANA Etc zones are accepted by Postgres and Intl, though this ICU's
// supportedValuesOf list omits them. Used by the +HH:MM migration mapping.
const ETC_FIXED_ZONE = /^Etc\/GMT(?:-(?:[0-9]|1[0-4])|\+(?:[0-9]|1[0-2]))$/;

/**
 * Return the canonical IANA zone name, or null when the value is not an IANA zone.
 * Only names in the runtime's IANA list (plus UTC and the fixed-offset Etc/GMT±N zones)
 * are accepted. A correctly-cased legacy IANA alias maps to its modern canonical name;
 * offsets, lowercase names and POSIX names are rejected.
 */
export function canonicalTimezone(value: string): string | null {
  if (typeof value !== 'string' || !value || value.length > 100 || CONTROL_CHARS.test(value)) return null;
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

/** Whether a stored or posted value is a canonical IANA zone name. */
export function validTimezone(value: string): boolean {
  return canonicalTimezone(value) !== null;
}

/**
 * Resolve a legacy stored time zone if Intl understands it, or return null when it is not a
 * time zone at all. Used for filter imports, which accept old aliases/casing but still refuse
 * nonsense values (unlike stored reads, which fall back to UTC).
 */
export function resolveLegacyTimezone(value: unknown): string | null {
  const strict = typeof value === 'string' ? canonicalTimezone(value.trim()) : null;
  if (strict) return strict;
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || CONTROL_CHARS.test(value)) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value.trim() }).format();
  } catch { return null; }
  return resolveStoredTimezone(value).timezone;
}

/**
 * Read-side resolver for a stored `edition.timezone`. Legacy aliases and casing are
 * canonicalised where Intl resolves them; anything else falls back to UTC and reports
 * `fellBack` so the caller can record one operator event for the workspace.
 */
export function resolveStoredTimezone(value: unknown): { timezone: string; fellBack: boolean } {
  const strict = typeof value === 'string' ? canonicalTimezone(value.trim()) : null;
  if (strict) return { timezone: strict, fellBack: false };
  if (typeof value === 'string' && value.trim() && value.length <= 100 && !CONTROL_CHARS.test(value)) {
    try {
      const resolved = new Intl.DateTimeFormat('en', { timeZone: value.trim() }).resolvedOptions().timeZone;
      const canonical = canonicalTimezone(resolved);
      if (canonical) return { timezone: canonical, fellBack: false };
    } catch { /* fall back to UTC below */ }
  }
  return { timezone: 'UTC', fellBack: true };
}
export function validateDay(day: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0,10) !== day) throw new Error('invalid day');
}
export interface WindowItem {
  id: string; source_id: string; source_item_id: string; source_platform: string;
  title: string | null; url: string | null; type: string; published_at: Date;
  points: number; comments: number; permalink: string | null; source_title: string; folder: string | null; folder_order: number; scope: string;
  /** M8: one source for coverage. A newsletter is its sender, not the shared mailbox. */
  source_key: string; source_name: string;
}
/** Explicit workspace predicate is required even on the worker's system handle. With quotas on, active
 * daily holds are left out; the edition build asks for them so it can list them in "What was left out". */
export async function loadWindowItems(db: Kysely<Database>, workspaceId: string, day: string, timezone: string,
  opts: { includeHeld?: boolean; quotasOn?: boolean; currentDay?: string } = {}): Promise<WindowItem[]> {
  validateDay(day);
  const zone = resolveStoredTimezone(timezone).timezone;
  const hideHeld = opts.quotasOn === true && opts.includeHeld !== true;
  const currentDay = opts.currentDay ?? wallClock(new Date(), zone).date;
  return (await sql<WindowItem>`select i.id,i.source_id,i.source_item_id,i.source_platform,i.title,case when i.source_platform='reddit' then coalesce(i.raw->'capture'->>'outboundUrl',i.url) else i.url end as url,i.url as permalink,i.type,
    coalesce((i.engagement->>'score')::int,0) as points,coalesce((i.engagement->>'comments')::int,0) as comments,
    (case when i.source_platform='reddit' then i.created_at else coalesce(i.published_at,i.fetched_at,i.created_at) end) as published_at,
    coalesce(s.config->>'title',case when s.platform='reddit' then 'Reddit' when s.platform='email' then 'Newsletters' else s.key end) as source_title,
    sub.folder,coalesce(sub.folder_order,0) as folder_order,s.scope,
    case when i.source_platform='email' and i.actor->>'handle' is not null then 'email:'||lower(i.actor->>'handle') else s.id::text end as source_key,
    case when i.source_platform='email' then coalesce(nullif(i.actor->>'name',''),i.actor->>'handle','Newsletters')
      else coalesce(s.config->>'title',case when s.platform='reddit' then 'Reddit' else s.key end) end as source_name
    from item i join source s on s.id=i.source_id
    left join subscription sub on sub.source_id=s.id and sub.workspace_id=${workspaceId}
    where i.thread_parent is null
      -- A newsletter issue split into its entries (M7) is represented by them, not by itself.
      and not (i.source_platform='email' and coalesce(i.raw->'digest'->>'split','false')='true')
      and i.source_platform not in ('bluesky','mastodon')
      ${hideHeld ? sql`and not exists (select 1 from quota_exclusion q where q.item_id=i.id and q.workspace_id=${workspaceId}
        and ((q.reason in ('newsletters','captures') and q.day=${day}::date)
          or (q.reason='model_tokens' and q.day=${day}::date
            and (q.created_at at time zone ${zone})::date=${currentDay}::date)))` : sql``}
      and ((s.kind='rss' and sub.id is not null and sub.ended_at is null
        and (s.scope='shared' or s.owner_workspace_id=${workspaceId}))
        or (s.kind='capture' and s.platform='reddit' and s.scope='personal' and s.owner_workspace_id=${workspaceId}
          and i.raw->'capture'->>'kind'='post')
        or (s.platform='email' and s.scope='personal' and s.owner_workspace_id=${workspaceId}
          and (sub.id is null or sub.ended_at is null)))
      and ((case when i.source_platform='reddit' then i.created_at else coalesce(i.published_at,i.fetched_at,i.created_at) end) at time zone ${zone})::date=${day}::date
    order by sub.folder_order,sub.created_at,i.id`.execute(db)).rows;
}
