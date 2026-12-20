import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { credential, storeSocialPage } from './store.ts';
import { Bluesky } from './bluesky.ts';
import { Mastodon } from './mastodon.ts';
import { SocialDeferredError, SocialError, type SocialDeps } from './http.ts';
import type { SocialFeed } from './types.ts';

export interface SocialResult { feedId:string; stored:number; received:number; skipped?:boolean; error?:string }
/** One conditional claim, committed before network I/O. Used by UI and CLI alike. */
export async function pollSocialFeed(db: Kysely<Database>, workspaceId: string, id: string, deps: SocialDeps = {}): Promise<SocialResult> {
  await deps.check?.();
  const result:SocialResult={feedId:id,stored:0,received:0};
  const feed=(await sql<SocialFeed>`update social_feed f set last_claim_at=now()
    where f.id::text=${id} and f.workspace_id=${workspaceId} and f.enabled
      and (f.last_claim_at is null or f.last_claim_at<=now()-interval '5 minutes')
      and (f.next_allowed_at is null or f.next_allowed_at<=now())
      and exists(select 1 from source_credential c where c.id=f.credential_id and c.disconnected_at is null
        and (c.next_allowed_at is null or c.next_allowed_at<=now()))
    returning f.*`.execute(db)).rows[0];
  if(!feed) return {...result,skipped:true};
  try {
    const account=await credential(db,workspaceId,feed.credential_id);
    const client=account.network==='bluesky'?new Bluesky(deps):new Mastodon(deps);
    const page=await client.fetch(db,account,feed);
    await deps.check?.();
    result.received=page.received;
    result.error=page.error;
    result.stored=await db.transaction().execute(trx=>storeSocialPage(trx,feed,page.posts,page.state));
    await sql`update source_credential set last_used_at=now(),last_error=${page.error??null},
      next_allowed_at=${client.http.nextAllowed??null} where id=${account.id} and disconnected_at is null`.execute(db);
    await sql`update social_feed set last_error=${page.error??null},next_allowed_at=${client.http.nextAllowed??null} where id=${feed.id}`.execute(db);
  } catch(error) {
    if (error instanceof SocialDeferredError) {
      result.skipped=true;
      await sql`update social_feed set next_allowed_at=${error.retryAt} where id=${feed.id}`.execute(db);
      await sql`update source_credential set next_allowed_at=${error.retryAt}
        where id=${feed.credential_id} and disconnected_at is null`.execute(db);
      return result;
    }
    const safe=error instanceof SocialError?error:new SocialError();
    result.error=safe.message;
    await sql`update social_feed set last_error=${safe.message},next_allowed_at=${safe.retryAt} where id=${feed.id}`.execute(db);
    await sql`update source_credential set last_error=${safe.message},next_allowed_at=${safe.retryAt}
      where id=${feed.credential_id} and disconnected_at is null`.execute(db);
  }
  return result;
}
export async function fetchSocial(db: Kysely<Database>, workspaceId: string, options: {feedId?:string;accountId?:string} = {}, deps:SocialDeps = {}): Promise<SocialResult[]> {
  const feeds=(await sql<{id:string;credential_id:string}>`select id,credential_id from social_feed where workspace_id=${workspaceId}
    and (${options.feedId??null}::text is null or id::text=${options.feedId??null})
    and (${options.accountId??null}::text is null or credential_id::text=${options.accountId??null}) order by id`.execute(db)).rows;
  const results:SocialResult[]=[];
  for(const accountId of new Set(feeds.map(f=>f.credential_id))) {
    await deps.check?.();
    const claimed=(await sql`update source_credential set last_fetch_at=now()
      where id=${accountId} and workspace_id=${workspaceId} and disconnected_at is null
      and (last_fetch_at is null or last_fetch_at<=now()-interval '5 minutes')
      and (next_allowed_at is null or next_allowed_at<=now()) returning id`.execute(db)).rows.length>0;
    for(const feed of feeds.filter(f=>f.credential_id===accountId)) results.push(claimed?
      await pollSocialFeed(db,workspaceId,feed.id,deps):{feedId:feed.id,stored:0,received:0,skipped:true});
  }
  return results;
}
