import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { wallClock } from '../local-time.ts';
export function validTimezone(value: string): boolean {
  try { new Intl.DateTimeFormat('en',{timeZone:value}).format(); return true; } catch { return false; }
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
  if (!validTimezone(timezone)) throw new Error('invalid timezone');
  const hideHeld = opts.quotasOn === true && opts.includeHeld !== true;
  const currentDay = opts.currentDay ?? wallClock(new Date(), timezone).date;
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
            and (q.created_at at time zone ${timezone})::date=${currentDay}::date)))` : sql``}
      and ((s.kind='rss' and sub.id is not null and sub.ended_at is null
        and (s.scope='shared' or s.owner_workspace_id=${workspaceId}))
        or (s.kind='capture' and s.platform='reddit' and s.scope='personal' and s.owner_workspace_id=${workspaceId}
          and i.raw->'capture'->>'kind'='post')
        or (s.platform='email' and s.scope='personal' and s.owner_workspace_id=${workspaceId}
          and (sub.id is null or sub.ended_at is null)))
      and ((case when i.source_platform='reddit' then i.created_at else coalesce(i.published_at,i.fetched_at,i.created_at) end) at time zone ${timezone})::date=${day}::date
    order by sub.folder_order,sub.created_at,i.id`.execute(db)).rows;
}
