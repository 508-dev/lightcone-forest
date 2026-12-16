import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { Network } from './crypto.ts';
import type { SocialFeed } from './types.ts';
export interface AccountSummary {
  id:string;network:Network;handle:string;server:string;last_used_at:Date|null;
  last_error:string|null;disconnected_at:Date|null;posts:number;
}
export interface FeedSummary extends SocialFeed {posts:number}
/** Explicit allowlist: ciphertext and tokens never enter UI/CLI objects. */
export async function listSocial(db:Kysely<Database>,workspaceId:string):Promise<{accounts:AccountSummary[];feeds:FeedSummary[]}> {
  const accounts=(await sql<AccountSummary>`select c.id,c.network,c.handle,c.server,c.last_used_at,c.last_error,c.disconnected_at,
    (select count(*)::int from item i where i.owner_workspace_id=${workspaceId} and i.created_at>now()-interval '7 days'
      and exists(select 1 from social_feed f where f.source_id=i.source_id and f.credential_id=c.id)) as posts
    from source_credential c where c.workspace_id=${workspaceId} order by c.created_at,c.id`.execute(db)).rows;
  const feeds=(await sql<FeedSummary>`select f.*,(select count(distinct a.item_id)::int from item_appearance a
    where a.social_feed_id=f.id and a.workspace_id=${workspaceId} and a.first_seen_at>now()-interval '7 days') as posts
    from social_feed f where f.workspace_id=${workspaceId} order by f.title,f.id`.execute(db)).rows;
  return {accounts,feeds};
}
