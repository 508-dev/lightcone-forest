import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { resolveStoredTimezone, validateDay } from '../edition/window.ts';
import { canonicalUrl } from '../feeds/canonical.ts';
import { SOCIAL_PLATFORMS, type SocialActor, type SocialData, type SocialFeed, type SocialPlatform } from './types.ts';
export interface SocialAppearance {
  id:string;itemId:string;seenAt:string;firstSeenAt:string;repostedBy:SocialActor|null;position:number;
  feed:{id:string;credentialId:string;title:string;kind:SocialFeed['kind'];externalId:string;enabled:boolean};
}
export interface SocialWindowPost {
  id:string;itemIds:string[];sourceId:string;network:SocialPlatform;uri:string;url:string|null;text:string;
  firstSeenAt:Date;publishedAt:Date|null;author:SocialActor;links:string[];
  engagement:Record<string,unknown>;data:SocialData;appearances:SocialAppearance[];
  flags:{sensitive:boolean;private:boolean;quote:boolean;reply:boolean};
}
/** First seen within the workspace, deduplicated across feeds and connected accounts. */
export async function loadSocialWindow(db:Kysely<Database>,workspaceId:string,day:string,tz:string):Promise<SocialWindowPost[]> {
  validateDay(day);const zone=resolveStoredTimezone(tz).timezone;
  const rows=(await sql<{id:string;source_id:string;source_platform:SocialPlatform;source_item_id:string;url:string|null;
    content_text:string;actor:SocialActor;engagement:Record<string,unknown>;raw:{social:SocialData};first_seen:Date;published_at:Date|null}>`
    with owned as (select i.*,min(i.created_at) over(partition by i.source_platform,i.source_item_id) as first_seen
      from item i join source s on s.id=i.source_id
      where i.owner_workspace_id=${workspaceId} and s.owner_workspace_id=${workspaceId} and s.scope='personal'
        and i.source_platform = any(${[...SOCIAL_PLATFORMS]}::text[]) and i.raw->'social' is not null
        and (i.source_platform <> 'instagram' or (s.kind='capture' and s.key='capture:instagram'))
        and not exists (select 1 from quota_exclusion q where q.workspace_id=${workspaceId} and q.item_id=i.id
          and q.reason in ('newsletters','captures') and q.day=${day}::date))
    select * from owned where (first_seen at time zone ${zone})::date=${day}::date order by first_seen,updated_at desc,id`.execute(db)).rows;
  if(!rows.length)return [];
  const appearances=(await sql<SocialAppearance>`select a.id,a.item_id as "itemId",a.seen_at::text as "seenAt",
    a.first_seen_at::text as "firstSeenAt",a.reposted_by as "repostedBy",a.position,
    jsonb_build_object('id',f.id,'credentialId',f.credential_id,'title',f.title,'kind',f.kind,'externalId',f.external_id,'enabled',f.enabled) as feed
    from item_appearance a join social_feed f on f.id=a.social_feed_id and f.workspace_id=a.workspace_id
    where a.workspace_id=${workspaceId} and a.item_id=any(${rows.map(r=>r.id)}::uuid[]) order by a.first_seen_at,a.id`.execute(db)).rows;
  const posts=new Map<string,SocialWindowPost>();
  for(const row of rows) {
    const data=row.raw.social,key=`${row.source_platform}:${row.source_item_id}`;
    const handle=row.source_platform==='instagram'?row.actor.handle.toLowerCase():row.actor.handle;
    const authorId=row.source_platform==='instagram'?`instagram:${handle}`:(row.actor.id ?? handle);
    const post=posts.get(key)??{id:row.id,itemIds:[],sourceId:row.source_id,network:row.source_platform,uri:row.source_item_id,
      url:row.url,text:row.content_text,firstSeenAt:row.first_seen,publishedAt:row.published_at,
      author:{...row.actor,handle,id:authorId},
      links:[],engagement:row.engagement,data,appearances:[],flags:{sensitive:false,private:false,quote:false,reply:false}};
    post.itemIds.push(row.id);
    post.links=[...new Set([...post.links,...data.links.map(canonicalUrl).filter((v):v is string=>!!v)])];
    post.appearances.push(...appearances.filter(a=>a.itemId===row.id));
    post.flags.sensitive ||= data.sensitive||!!data.spoilerText;
    post.flags.private ||= data.visibility==='private';
    post.flags.quote ||= !!data.quote;
    post.flags.reply ||= !!data.reply;
    posts.set(key,post);
  }
  return [...posts.values()];
}
