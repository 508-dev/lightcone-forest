import { sql, type Kysely } from 'kysely';
import { ingestItemSchema } from '@lightcone-forest/schema';
import type { Database } from '../db/types.ts';
import { upsertItem } from '../ingest.ts';
import type { SocialFeed, SocialPost, CursorState } from './types.ts';
import type { Credential } from './credentials.ts';
import { SocialError } from './http.ts';

export async function addSocialFeed(db: Kysely<Database>, account: Credential, kind: SocialFeed['kind'], externalId: string, title: string): Promise<string> {
  const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
    values ('capture',${account.network},${`social:${account.id}`},'personal',${account.workspace_id},'{}')
    on conflict (owner_workspace_id,key) where scope='personal' do update set updated_at=now() returning id`.execute(db)).rows[0]!;
  return (await sql<{id:string}>`insert into social_feed(workspace_id,credential_id,source_id,kind,external_id,title)
    values (${account.workspace_id},${account.id},${source.id},${kind},${externalId},${title.slice(0,500)})
    on conflict (credential_id,kind,external_id) do update set title=excluded.title returning id`.execute(db)).rows[0]!.id;
}
export async function credential(db: Kysely<Database>, workspaceId: string, id: string): Promise<Credential> {
  const row = (await sql<Credential>`select * from source_credential
    where id::text=${id} and workspace_id=${workspaceId} and disconnected_at is null`.execute(db)).rows[0];
  if (!row) throw new Error('Account unavailable');
  if (row.next_allowed_at && row.next_allowed_at.getTime()>Date.now()) throw new SocialError(429,row.next_allowed_at);
  return row;
}
/** Call inside a short transaction after network I/O; disconnect wins before any writes. */
export async function storeSocialPage(db: Kysely<Database>, feed: SocialFeed, posts: SocialPost[], state: CursorState): Promise<number> {
  const active = (await sql`select id from source_credential where id=${feed.credential_id}
    and workspace_id=${feed.workspace_id} and disconnected_at is null for update`.execute(db)).rows[0];
  if (!active) return 0;
  let count = 0;
  for (const post of posts) {
    // One post that doesn't fit the item schema (say, an overlong remote URI) is skipped, not the page.
    const parsed = ingestItemSchema.safeParse({...post.item,raw:{social:post.data}});
    if (!parsed.success) continue;
    const item = parsed.data;
    await upsertItem(db,feed.source_id,feed.workspace_id,item,item);
    const row = (await sql<{id:string}>`select id from item where source_id=${feed.source_id} and source_item_id=${item.sourceId}`.execute(db)).rows[0]!;
    await sql`insert into item_appearance(workspace_id,item_id,social_feed_id,appearance_key,reposted_by,position)
      values (${feed.workspace_id},${row.id},${feed.id},${post.appearanceKey},${post.repostedBy?JSON.stringify(post.repostedBy):null},${post.position})
      on conflict (social_feed_id,item_id,appearance_key) do update set seen_at=now(),position=excluded.position`.execute(db);
    count++;
  }
  await sql`update social_feed set cursor_state=${JSON.stringify(state)},last_fetch_at=now(),last_error=null where id=${feed.id}`.execute(db);
  return count;
}
