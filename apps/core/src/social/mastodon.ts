import { JSDOM } from 'jsdom';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { htmlToText, httpUrl } from '../feeds/sanitize.ts';
import { decryptSecret, secretsKey } from './crypto.ts';
import { storeCredential, type Credential } from './credentials.ts';
import { credential, addSocialFeed } from './store.ts';
import { endpoint, mastodonServerUrl, SocialDeferredError, SocialError, SocialInputError, SocialHttp, type SocialDeps } from './http.ts';
import type { SocialActor, SocialData, SocialFeed, SocialPage, SocialPost } from './types.ts';
import type { FeedChoice } from './bluesky.ts';
import { FIRST_FETCH_LOOKBACK_MS, FEED_CAP, staleCursorReset } from './paging.ts';

interface Account {id:string;acct:string;display_name:string}
interface Status {
  id:string;uri:string;url:string|null;account:Account;content:string;created_at:string;
  reblog?:Status|null;in_reply_to_id?:string|null;
  quote?:{quoted_status?:Status|null;quoted_status_id?:string|null};quote_id?:string|null;
  card?:{url:string;title:string;description:string}|null;
  media_attachments?:Array<{description?:string|null}>;language?:string|null;
  favourites_count:number;reblogs_count:number;replies_count:number;
  sensitive:boolean;spoiler_text:string;visibility:string;
}
function actor(a: Account): SocialActor { return {id:a.id,handle:a.acct,name:a.display_name}; }
function statusId(value:string): string { if(typeof value!=='string'||!/^\d+$/.test(value)) throw new SocialError(); return value; }
function validId(value:unknown): string|undefined { return typeof value==='string'&&/^\d+$/.test(value)?value:undefined; }
/** ISO time, or undefined for a missing or unparseable value. */
function date(value:unknown): string|undefined {
  if(typeof value!=='string') return;
  const d=new Date(value); return Number.isFinite(d.getTime())?d.toISOString():undefined;
}
export function normalizeHashtag(value:string):string {
  const tag=value.trim().replace(/^#/,'').normalize('NFKC').toLowerCase();
  if(!/^[\p{L}\p{M}\p{N}_]{1,100}$/u.test(tag)||!/[\p{L}_]/u.test(tag)) throw new SocialInputError();
  return tag;
}
/** Inert DOM only: no scripts, images, linked resources or status links are fetched. */
export function mastodonContent(content:string):{text:string;links:string[]} {
  const dom=new JSDOM(content);
  try {
    const doc=dom.window.document;
    doc.querySelectorAll('script,style,template,noscript,iframe,object,embed,img,svg,[hidden],[aria-hidden="true"]').forEach(el=>el.remove());
    // Mentions and hashtags are profile/tag pages on the author's server, not shared links.
    const links=[...doc.querySelectorAll('a[href]:not(.mention):not(.hashtag)')].map(el=>httpUrl(el.getAttribute('href')??'')).filter((s):s is string=>!!s);
    return {text:htmlToText(doc.body.innerHTML),links:[...new Set(links)]};
  } finally { dom.window.close(); }
}
/** Null means skip: a direct post, or one status whose shape is wrong (remote servers control it). */
export function mastodonPost(outer: Status, position:number, server:string):SocialPost|null {
  try { return parseStatus(outer,position,server); } catch { return null; }
}
function parseStatus(outer: Status, position:number, server:string):SocialPost|null {
  const s=outer.reblog??outer;
  if(outer.visibility==='direct'||s.visibility==='direct') return null;
  if(!['public','unlisted','private'].includes(s.visibility)) return null;
  const published=date(s.created_at);
  if(typeof s.uri!=='string' || !s.uri || typeof s.content!=='string' || !published || !s.account || typeof s.account.acct!=='string') return null;
  const content=mastodonContent(s.content);
  const cardUrl=s.card&&httpUrl(s.card.url);
  const reply=s.in_reply_to_id?endpoint(server,`/api/v1/statuses/${statusId(s.in_reply_to_id)}`):undefined;
  const quoteId=s.quote?.quoted_status_id??s.quote_id;
  const quoteUri=s.quote?.quoted_status?.uri??(quoteId?endpoint(server,`/api/v1/statuses/${statusId(quoteId)}`):undefined);
  const data:SocialData={uri:s.uri,localId:statusId(s.id),server,links:[...new Set([...content.links,...(cardUrl?[cardUrl]:[])])],
    external:s.card&&cardUrl?{url:cardUrl,title:s.card.title,description:s.card.description}:undefined,
    quote:quoteUri?{uri:quoteUri}:undefined,reply:reply?{parent:reply}:undefined,
    mediaDescriptions:(s.media_attachments??[]).map(m=>m.description??''),languages:s.language?[s.language]:[],
    labels:[],visibility:s.visibility,sensitive:s.sensitive,spoilerText:htmlToText(s.spoiler_text??'')};
  return {item:{sourcePlatform:'mastodon',sourceId:s.uri,type:'note',url:httpUrl(s.url??s.uri),
    content:content.text,actor:{...actor(s.account)},published,
    thread:reply?{parent:reply}:undefined,
    engagement:{favourites:s.favourites_count,reblogs:s.reblogs_count,replies:s.replies_count,asOf:new Date().toISOString()}},
    data,repostedBy:outer.reblog?actor(outer.account):undefined,
    appearanceKey:outer.reblog?outer.uri:'original',position};
}
export class Mastodon {
  http:SocialHttp;
  constructor(deps:SocialDeps={}) { this.http=new SocialHttp(deps); }
  async connect(db:Kysely<Database>,workspaceId:string,userId:string,serverInput:string,token:string):Promise<string> {
    secretsKey(); const server=mastodonServerUrl(serverInput);
    if(!token||token.length>4096) throw new SocialError();
    const account=await this.http.request<Account>(endpoint(server,'/api/v1/accounts/verify_credentials'),token);
    statusId(account.id); if(!account.acct) throw new SocialError();
    return db.transaction().execute(async trx=> {
      const id=await storeCredential(trx,{workspaceId,userId,network:'mastodon',accountId:account.id,handle:account.acct,server,secret:token});
      await addSocialFeed(trx,await credential(trx,workspaceId,id),'home','home','Home');
      return id;
    });
  }
  async request<T>(account:Credential,path:string,query:Record<string,string|undefined>={}):Promise<T> {
    if(!account.secret||account.disconnected_at) throw new SocialError(401);
    const token=decryptSecret(account.secret,{workspaceId:account.workspace_id,network:account.network,id:account.id});
    return this.http.request<T>(endpoint(account.server,path,query),token);
  }
  async lists(_db:Kysely<Database>,account:Credential):Promise<FeedChoice[]> {
    const lists=await this.request<Array<{id:string;title:string}>>(account,'/api/v1/lists');
    return lists.map(l=>({id:statusId(l.id),title:l.title}));
  }
  async addFeed(db:Kysely<Database>,account:Credential,input:string,list=false):Promise<string> {
    if(!list) { const tag=normalizeHashtag(input); return addSocialFeed(db,account,'hashtag',tag,`#${tag}`); }
    const chosen=(await this.lists(db,account)).find(l=>l.id===input);
    if(!chosen) throw new SocialError();
    return addSocialFeed(db,account,'list',chosen.id,chosen.title);
  }
  async fetch(db:Kysely<Database>,account:Credential,feed:SocialFeed):Promise<SocialPage> {
    const path=feed.kind==='home'?'/api/v1/timelines/home':feed.kind==='list'?`/api/v1/timelines/list/${statusId(feed.external_id)}`:
      `/api/v1/timelines/tag/${encodeURIComponent(normalizeHashtag(feed.external_id))}`;
    const saved=feed.cursor_state.highWater,resumed=feed.cursor_state.cursor;
    // With no high-water id yet, stop at a page whose statuses (boost time for boosts) are all past the lookback.
    const floor=saved?undefined:new Date(Date.now()-FIRST_FETCH_LOOKBACK_MS).toISOString();
    let maxId=resumed,newest=feed.cursor_state.pendingHighWater,received=0,complete=false;
    const posts:SocialPost[]=[];
    for(let page=0;page<100&&received<FEED_CAP;page++) {
      let statuses:Status[];
      try {
        await credential(db,account.workspace_id,account.id);
        statuses=await this.request<Status[]>(account,path,{limit:String(Math.min(40,FEED_CAP-received)),since_id:saved,max_id:maxId});
      }
      catch(error) {
        if(error instanceof SocialDeferredError) throw error;
        if(!received) {
          const reset=staleCursorReset(error,resumed!==undefined&&maxId===resumed,saved);
          if(reset) return reset;
          throw error;
        }
        const safe=error instanceof SocialError?error:new SocialError();this.http.nextAllowed=safe.retryAt;
        return {posts,received,state:{highWater:saved,pendingHighWater:newest,cursor:maxId},error:safe.message};
      }
      if(!Array.isArray(statuses)) throw new SocialError();
      if(!statuses.length) {complete=true;break;}
      let oldest:string|undefined,allOld=true;
      for(const [position,s] of statuses.slice(0,FEED_CAP-received).entries()) {
        received++;
        // A status without a usable id can't take part in paging; skip it like any malformed entry.
        const id=validId(s?.id); if(!id) continue;
        newest=!newest||BigInt(id)>BigInt(newest)?id:newest;
        oldest=!oldest||BigInt(id)<BigInt(oldest)?id:oldest;
        if(saved&&BigInt(id)<=BigInt(saved)) {complete=true;continue;}
        const time=date(s.created_at);
        if(!floor||(time&&time>floor)) allOld=false;
        const post=mastodonPost(s,position,account.server);if(post) posts.push(post);
      }
      if(complete||(floor&&allOld)) {complete=true;break;}
      // No usable id, or a server that doesn't move backwards: nothing further can be paged.
      if(!oldest||(maxId&&BigInt(oldest)>=BigInt(maxId))) {complete=true;break;}
      maxId=oldest;
    }
    return {posts,received,state:complete?{highWater:newest??saved}:
      {highWater:saved,pendingHighWater:newest,cursor:maxId}};
  }
}
