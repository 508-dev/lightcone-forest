import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { normalizeFeedUrl, isPersonalFeed, type FeedConfig } from './detect.ts';
import { checkFeedAllowed } from '../quotas.ts';

export async function workspaceId(db: Kysely<Database>, value: string): Promise<string> {
  const row = (await sql<{id:string}>`select id from workspace where slug=${value} or id::text=${value}`.execute(db)).rows[0];
  if (!row) throw new Error('workspace not found');
  return row.id;
}
export async function addFeed(db: Kysely<Database>, workspace: string, value: string, opts: {personal?: boolean; folder?: string | null; folderOrder?: number; title?: string; siteUrl?: string} = {}): Promise<string> {
  const url = normalizeFeedUrl(value);
  const personal = isPersonalFeed(url,opts.personal);
  const key = `rss:${createHash('sha256').update(url).digest('hex')}`;
  const config: FeedConfig = {url,title:opts.title ?? new URL(url).hostname,siteUrl:opts.siteUrl,consecutiveErrors:0};
  const existingSource = (await sql<{id:string}>`select id from source where key=${key}
    and scope=${personal ? 'personal' : 'shared'} and owner_workspace_id is not distinct from ${personal ? workspace : null}::uuid`.execute(db)).rows[0];
  const existingSubscription = existingSource ? (await sql<{ended_at:Date|null}>`select ended_at from subscription
    where workspace_id=${workspace} and source_id=${existingSource.id}`.execute(db)).rows[0] : undefined;
  // Re-adding a feed already subscribed is an update, not a new subscription; an ended one counts again.
  if (!existingSubscription || existingSubscription.ended_at !== null) await checkFeedAllowed(db, workspace);
  if (personal) {
    await sql`insert into source (kind,platform,key,scope,owner_workspace_id,config)
      values ('rss','rss',${key},'personal',${workspace},${JSON.stringify(config)})
      on conflict (owner_workspace_id,key) where scope='personal' do nothing`.execute(db);
  } else {
    await sql`insert into source (kind,platform,key,scope,config)
      values ('rss','rss',${key},'shared',${JSON.stringify(config)})
      on conflict (key) where scope='shared' do nothing`.execute(db);
  }
  const row = (await sql<{id:string}>`select id from source where key=${key}
    and scope=${personal ? 'personal' : 'shared'} and owner_workspace_id is not distinct from ${personal ? workspace : null}::uuid`.execute(db)).rows[0]!;
  await sql`insert into subscription (workspace_id,source_id,folder,folder_order)
    values (${workspace},${row.id},${opts.folder ?? null},${opts.folderOrder ?? 0})
    on conflict (workspace_id,source_id) do update set ended_at=null,folder=excluded.folder,folder_order=excluded.folder_order,
      added_at=case when subscription.ended_at is not null then now() else subscription.added_at end`.execute(db);
  return row.id;
}
export async function listFeeds(db: Kysely<Database>, workspace: string) {
  return (await sql`select s.id,s.scope,s.config->>'title' as title,sub.folder,sub.ended_at,
    s.config->>'lastStatus' as last_status,s.config->>'dead' as dead
    from source s join subscription sub on sub.source_id=s.id
    where sub.workspace_id=${workspace} and s.kind='rss'
    order by sub.folder_order,sub.created_at,s.id`.execute(db)).rows;
}
export async function unsubscribeFeed(db: Kysely<Database>, workspace: string, source: string): Promise<boolean> {
  const r = await sql`update subscription set ended_at=coalesce(ended_at,now()) where workspace_id=${workspace} and source_id=${source} returning id`.execute(db);
  return r.rows.length > 0;
}
