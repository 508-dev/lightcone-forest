import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { decryptSecret, encryptSecret, secretsKey } from './crypto.ts';
import { storeCredential, type Credential } from './credentials.ts';
import { credential, addSocialFeed } from './store.ts';
import { endpoint, serverUrl, SocialDeferredError, SocialError, SocialInputError, SocialHttp, type SocialDeps } from './http.ts';
import type { SocialActor, SocialData, SocialFeed, SocialPage, SocialPost } from './types.ts';
import { FIRST_FETCH_LOOKBACK_MS, CUSTOM_FEED_CAP, FEED_CAP, staleCursorReset } from './paging.ts';
import { httpUrl } from '../feeds/sanitize.ts';

interface Actor { did: string; handle: string; displayName?: string; viewer?: Viewer; labels?: Label[] }
interface Viewer { muted?: boolean; blockedBy?: boolean; blocking?: string; hidden?: boolean; filtered?: boolean }
interface Label { val: string; src?:string; viewer?: {hide?:boolean} }
interface LabelPreference {label:string;labelerDid?:string;visibility:string;$type:string}
interface Ref { uri: string; cid?: string }
interface Embed { external?: {uri:string;title:string;description:string}; images?: Array<{alt?:string}>;
  record?: Ref | {record?: Ref}; media?: Embed }
/** The hydrated quote in a post view: app.bsky.embed.record#viewRecord, directly or inside recordWithMedia#view. */
interface ViewRecord { $type?: string; uri?: string; author?: Actor; labels?: Label[];
  value?: {text?: unknown; facets?: Facet[]}; embeds?: Embed[] }
interface Facet { features?: Array<{$type:string;uri?:string}> }
interface ViewEmbed { record?: ViewRecord & {record?: ViewRecord}; media?: Embed }
interface FeedEntry { post: {uri:string;cid:string;author:Actor;record:{text:string;createdAt:string;langs?:string[];
  facets?:Facet[];reply?:{parent:Ref;root:Ref};embed?:Embed};
  embed?: Embed & ViewEmbed; indexedAt:string;likeCount?:number;repostCount?:number;replyCount?:number;quoteCount?:number;
  labels?:Label[];viewer?:Viewer}; reason?:{$type:string;by:Actor;indexedAt:string} }
interface Tokens { did: string; handle: string; accessJwt: string; refreshJwt: string }
export interface FeedChoice { id:string; title:string }
const adult = new Set(['porn','sexual','nudity','graphic-media','!hide']);
function hidden(viewer?: Viewer): boolean { return !!(viewer?.muted || viewer?.blockedBy || viewer?.blocking || viewer?.hidden || viewer?.filtered); }
function actor(a: Actor): SocialActor { return {id:a.did,handle:a.handle,name:a.displayName}; }
/** A bsky.app path segment: percent-encoded, except `:`, which a DID keeps literally (bsky.app errors on `did%3Aplc%3A…`). */
export function bskyPathSegment(value: string): string { return encodeURIComponent(value).replace(/%3A/gi, ':'); }
function facetLinks(facets: Facet[] | undefined): string[] {
  return (facets??[]).flatMap(f=>(f.features??[]).filter(x=>x.$type==='app.bsky.richtext.facet#link').map(x=>httpUrl(x.uri??''))).filter((x):x is string=>!!x);
}
const QUOTED_TEXT_MAX = 2000;
/**
 * The quoted post's text and links, from the view only (the record holds just a strong ref). A quote of a
 * link post is about that link, so v6 matching can use them. Skipped for a hidden or labelled quoted post.
 */
function quotedView(embed: ViewEmbed | undefined, uri: string, preferences: LabelPreference[]): {text?:string;links?:string[]} {
  const view = embed?.record?.$type==='app.bsky.embed.record#viewRecord' ? embed.record :
    embed?.record?.record?.$type==='app.bsky.embed.record#viewRecord' ? embed.record.record : undefined;
  if (!view || view.uri!==uri || !view.author || hidden(view.author.viewer) || labelHidden([...(view.labels??[]),...(view.author.labels??[])],preferences)) return {};
  const text = typeof view.value?.text==='string' ? view.value.text.slice(0,QUOTED_TEXT_MAX) : undefined;
  const external = (view.embeds??[]).map(e=>e?.external??e?.media?.external).filter(e=>!!e).map(e=>httpUrl(e!.uri));
  const links = [...new Set([...facetLinks(view.value?.facets),...external.filter((x):x is string=>!!x)])];
  return {...(text?{text}:{}),...(links.length?{links}:{})};
}
function labelHidden(labels: Label[], preferences: LabelPreference[]): boolean {
  return labels.some(l=>adult.has(l.val)||l.viewer?.hide||preferences.some(pref=>pref.visibility==='hide'&&pref.label===l.val&&(!pref.labelerDid||pref.labelerDid===l.src)));
}
/** ISO time, or undefined for a missing or unparseable value. */
function date(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const d = new Date(value); return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}
/**
 * The paging key: the feed item's indexedAt (the repost's for reposts). AppView sorts by
 * min(createdAt, indexedAt), which is never later than this key, so a page only counts as old when it is.
 */
function entryTime(entry: FeedEntry): string | undefined {
  try { return date(entry.reason?.indexedAt ?? entry.post.indexedAt); } catch { return; }
}

/** Null means skip: a hidden post, or one entry whose shape is wrong (a feed generator controls it). */
export function blueskyPost(entry: FeedEntry, position: number, preferences:LabelPreference[]=[]): SocialPost | null {
  try { return parsePost(entry,position,preferences); } catch { return null; }
}
/** Labels the reader's own content-label preferences set to "warn": kept, but marked as a content warning. */
function labelWarned(labels: Label[], preferences: LabelPreference[]): string[] {
  return [...new Set(labels.filter(l=>preferences.some(pref=>pref.visibility==='warn'&&pref.label===l.val&&(!pref.labelerDid||pref.labelerDid===l.src))).map(l=>l.val))];
}
function parsePost(entry: FeedEntry, position: number, preferences:LabelPreference[]): SocialPost | null {
  const p = entry.post, record = p.record;
  const labels = [...(p.labels??[]),...(p.author.labels??[])];
  if (labelHidden(labels,preferences) || hidden(p.viewer) || hidden(p.author.viewer)) return null;
  if (typeof p.uri !== 'string' || !/^at:\/\/did:[^/]+\/app\.bsky\.feed\.post\/[^/?#]+$/.test(p.uri) || typeof record.text !== 'string'
    || typeof p.author.did !== 'string' || typeof p.author.handle !== 'string') return null;
  const indexedAt = date(p.indexedAt), published = date(record.createdAt);
  if (!indexedAt || !published) return null;
  const links = facetLinks(record.facets);
  const embed = record.embed ?? p.embed;
  const external = embed?.external ?? embed?.media?.external;
  const externalUrl = external && httpUrl(external.uri);
  const quote = embed?.record && ('uri' in embed.record ? embed.record : embed.record.record);
  const data: SocialData = {uri:p.uri,cid:p.cid,links:[...new Set([...links,...(externalUrl?[externalUrl]:[])])],
    external:external && externalUrl ? {url:externalUrl,title:external.title,description:external.description}:undefined,
    quote:quote?.uri?{uri:quote.uri,...(quote.cid?{cid:quote.cid}:{}),...quotedView(p.embed,quote.uri,preferences)}:undefined,reply:record.reply?{parent:record.reply.parent.uri,root:record.reply.root.uri}:undefined,
    mediaDescriptions:[...(embed?.images??[]),...(embed?.media?.images??[])].map(i=>i.alt??''),
    languages:record.langs??[],labels:labels.map(l=>l.val),indexedAt,
    visibility:'public',sensitive:false,spoilerText:''};
  const warned = labelWarned(labels,preferences);
  if (warned.length) data.warnLabels = warned;
  const repost = entry.reason?.$type==='app.bsky.feed.defs#reasonRepost'?entry.reason:undefined;
  return {item:{sourcePlatform:'bluesky',sourceId:p.uri,type:'note',
    url:`https://bsky.app/profile/${bskyPathSegment(p.author.did)}/post/${bskyPathSegment(p.uri.split('/').at(-1)!)}`,
    content:record.text,actor:{...actor(p.author)},published,
    thread:record.reply?{parent:record.reply.parent.uri,root:record.reply.root.uri}:undefined,
    engagement:{likes:p.likeCount??0,reposts:p.repostCount??0,replies:p.replyCount??0,quotes:p.quoteCount??0,asOf:new Date().toISOString()}},
    data,repostedBy:repost?actor(repost.by):undefined,
    appearanceKey:repost?`${repost.by.did}:${repost.indexedAt}`:'original',position};
}

export class Bluesky {
  http: SocialHttp;
  constructor(deps: SocialDeps = {}) { this.http = new SocialHttp(deps); }
  async resolveHandle(handle: string): Promise<string> {
    if (!/^(?=.{3,253}$)[a-zA-Z0-9][a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(handle)) throw new SocialError();
    const result = await this.http.request<{did:string}>(endpoint(this.http.deps.identityOrigin??'https://public.api.bsky.app','/xrpc/com.atproto.identity.resolveHandle',{handle}));
    if (!/^did:(plc|web):[^/?#]+$/.test(result.did)) throw new SocialError();
    return result.did;
  }
  async resolvePds(did: string): Promise<string> {
    let url: string;
    if (/^did:plc:[a-z0-9]+$/.test(did)) url=endpoint(this.http.deps.plcOrigin??'https://plc.directory',`/${did}`);
    else if (/^did:web:[a-zA-Z0-9.-]+$/.test(did)) url=`https://${did.slice(8)}/.well-known/did.json`;
    else throw new SocialError();
    const doc=await this.http.request<{id:string;service?:Array<{id:string;type:string;serviceEndpoint:string}>}>(url);
    const pds=doc.service?.find(s=>(s.id==='#atproto_pds'||s.id===`${did}#atproto_pds`)&&s.type==='AtprotoPersonalDataServer');
    if (doc.id!==did || !pds) throw new SocialError();
    return serverUrl(pds.serviceEndpoint);
  }
  async connect(db: Kysely<Database>, workspaceId: string, userId: string, handle: string, password: string): Promise<string> {
    secretsKey();
    if (!password || password.length>1024) throw new SocialError();
    const did=await this.resolveHandle(handle.trim().replace(/^@/,''));
    const server=await this.resolvePds(did);
    const tokens=await this.http.request<Tokens>(endpoint(server,'/xrpc/com.atproto.server.createSession'),undefined,{identifier:did,password});
    this.validateTokens(tokens,did);
    return db.transaction().execute(async trx=> {
      const id=await storeCredential(trx,{workspaceId,userId,network:'bluesky',accountId:did,handle:tokens.handle,server,secret:password,tokens});
      await addSocialFeed(trx,await credential(trx,workspaceId,id),'following','following','Following');
      return id;
    });
  }
  validateTokens(tokens: Tokens, did: string): void {
    if (tokens.did!==did || !tokens.accessJwt || !tokens.refreshJwt || !tokens.handle) throw new SocialError();
  }
  async request<T>(db: Kysely<Database>, account: Credential, method: string, query: Record<string,string|undefined> = {}): Promise<T> {
    // Recheck between pages: a concurrent disconnect also stops subsequent requests.
    await credential(db,account.workspace_id,account.id);
    if (!account.secret || !account.session_tokens || account.disconnected_at) throw new SocialError(401);
    const context={id:account.id,workspaceId:account.workspace_id,network:account.network};
    let tokens=JSON.parse(decryptSecret(account.session_tokens,context)) as Tokens;
    const url=endpoint(account.server,`/xrpc/${method}`,query);
    try { return await this.http.request<T>(url,tokens.accessJwt); }
    catch(error) { if (!(error instanceof SocialError) || error.status!==401) throw error; }
    try {
      tokens=await this.http.request<Tokens>(endpoint(account.server,'/xrpc/com.atproto.server.refreshSession'),tokens.refreshJwt,{});
      this.validateTokens(tokens,account.account_id);
    } catch(error) {
      // Never turn a rate limit or transport failure into another login attempt.
      if (!(error instanceof SocialError) || ![400,401,403].includes(error.status)) throw error;
      tokens=await this.http.request<Tokens>(endpoint(account.server,'/xrpc/com.atproto.server.createSession'),undefined,
        {identifier:account.account_id,password:decryptSecret(account.secret,context)});
      this.validateTokens(tokens,account.account_id);
    }
    account.session_tokens=encryptSecret(JSON.stringify(tokens),context);
    const saved=await sql`update source_credential set session_tokens=${account.session_tokens}
      where id=${account.id} and workspace_id=${account.workspace_id} and disconnected_at is null returning id`.execute(db);
    if (!saved.rows.length) throw new SocialError(401);
    return this.http.request<T>(url,tokens.accessJwt);
  }
  async feedUri(input: string, list = false): Promise<string> {
    const collection=list?'app.bsky.graph.list':'app.bsky.feed.generator';
    let authority:string, rkey:string;
    const text=input.trim();
    if (text.startsWith('at://')) {
      const match=/^at:\/\/([^/]+)\/([^/]+)\/([^/?#]+)$/.exec(text);
      if (!match || match[2]!==collection) throw new SocialInputError();
      authority=match[1]!;rkey=match[3]!;
    } else {
      // Accept what a browser's address bar or a share sheet gives: with or without https://,
      // www., a trailing slash, or ?ref=… and #… (only the path names the feed).
      let u:URL;
      try { u=new URL(/^[a-z][a-z0-9+.-]*:/i.test(text)?text:`https://${text}`); } catch { throw new SocialInputError(); }
      const match=new RegExp(`^/profile/([^/]+)/${list?'lists':'feed'}/([^/]+)/?$`).exec(u.pathname);
      if (u.protocol!=='https:'||!['bsky.app','www.bsky.app'].includes(u.hostname)||u.port||u.username||u.password||!match)
        throw new SocialInputError();
      try { authority=decodeURIComponent(match[1]!); } catch { throw new SocialInputError(); }
      rkey=match[2]!;
    }
    if (!/^[A-Za-z0-9._~:-]+$/.test(rkey)) throw new SocialInputError();
    if (!authority.startsWith('did:') && !/^(?=.{3,253}$)[a-zA-Z0-9][a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(authority.replace(/^@/,'')))
      throw new SocialInputError();
    const did=authority.startsWith('did:')?authority:await this.resolveHandle(authority.replace(/^@/,''));
    if (!/^did:(plc|web):[^/?#]+$/.test(did)) throw new SocialInputError();
    return `at://${did}/${collection}/${rkey}`;
  }
  async addFeed(db: Kysely<Database>, account: Credential, input: string, list = false): Promise<string> {
    const uri=await this.feedUri(input,list);
    let title: string;
    if (list) {
      const result=await this.request<{list:{uri:string;name:string;creator:Actor}}>(db,account,'app.bsky.graph.getList',{list:uri,limit:'1'});
      if (result.list.uri!==uri) throw new SocialError();
      title=`${result.list.name} · @${result.list.creator.handle}`;
    } else {
      const result=await this.request<{view:{uri:string;displayName:string;creator:Actor}}>(db,account,'app.bsky.feed.getFeedGenerator',{feed:uri});
      if (result.view.uri!==uri) throw new SocialError();
      title=`${result.view.displayName} · @${result.view.creator.handle}`;
    }
    return addSocialFeed(db,account,list?'list':'custom',uri,title);
  }
  async lists(db: Kysely<Database>, account: Credential): Promise<FeedChoice[]> {
    const choices:FeedChoice[]=[]; let cursor:string|undefined;
    for(let page=0;page<10;page++) {
      const result=await this.request<{lists:Array<{uri:string;name:string}>;cursor?:string}>(db,account,'app.bsky.graph.getLists',{actor:account.account_id,limit:'100',cursor});
      choices.push(...result.lists.map(l=>({id:l.uri,title:l.name})));
      if (!result.cursor || result.cursor===cursor) break; cursor=result.cursor;
    }
    return choices;
  }
  async fetch(db: Kysely<Database>, account: Credential, feed: SocialFeed): Promise<SocialPage> {
    const prefs=await this.request<{preferences:LabelPreference[]}>(db,account,'app.bsky.actor.getPreferences');
    const preferences=prefs.preferences.filter(p=>p.$type==='app.bsky.actor.defs#contentLabelPref');
    const method=feed.kind==='following'?'app.bsky.feed.getTimeline':feed.kind==='custom'?'app.bsky.feed.getFeed':'app.bsky.feed.getListFeed';
    // Custom feeds are often algorithmic and endless, and their cursors are session-bound:
    // read a fresh snapshot from the top every time and never save a cursor.
    const custom=feed.kind==='custom', cap=custom?CUSTOM_FEED_CAP:FEED_CAP;
    const saved=feed.cursor_state.highWater;
    // An algorithmic feed isn't ordered by time, so only the lookback floor can end it early.
    const floor=(custom?undefined:saved) ?? new Date(Date.now()-FIRST_FETCH_LOOKBACK_MS).toISOString();
    const resumed=custom?undefined:feed.cursor_state.cursor;
    let cursor=resumed, newest=custom?undefined:feed.cursor_state.pendingHighWater, received=0;
    const posts:SocialPost[]=[]; let complete=false;
    const cursors=new Set<string>();
    const done=()=>({highWater:newest && (!saved || newest>saved) ? newest : saved});
    for(let page=0;page<100 && received<cap;page++) {
      let result:{feed:FeedEntry[];cursor?:string};
      try { result=await this.request(db,account,method,{
        limit:String(Math.min(100,cap-received)),cursor,
        ...(feed.kind==='custom'?{feed:feed.external_id}:feed.kind==='list'?{list:feed.external_id}:{})}); }
      catch(error) {
        if(error instanceof SocialDeferredError) throw error;
        if(!received) {
          const reset=staleCursorReset(error,resumed!==undefined&&cursor===resumed,saved);
          if(reset) return reset;
          throw error;
        }
        const safe=error instanceof SocialError?error:new SocialError();this.http.nextAllowed=safe.retryAt;
        return {posts,received,state:custom?done():{highWater:saved,pendingHighWater:newest,cursor},error:safe.message};
      }
      if (!result || !Array.isArray(result.feed)) throw new SocialError();
      let allOld=true;
      for(const [position,entry] of result.feed.slice(0,cap-received).entries()) {
        received++;
        const time=entryTime(entry);
        if(time) { newest=!newest||time>newest?time:newest; if(time>floor) allOld=false; }
        // Every entry on a page read is stored, the boundary post included, to refresh its engagement snapshot.
        const post=blueskyPost(entry,position,preferences); if(post) posts.push(post);
      }
      if(allOld || !result.cursor || !result.feed.length) { complete=true; break; }
      // A repeating or malformed cursor (feed generators control it) ends the read; keep what arrived.
      if(typeof result.cursor!=='string' || cursors.has(result.cursor)||cursor===result.cursor) { complete=true; break; }
      cursors.add(result.cursor);cursor=result.cursor;
    }
    return {posts,received,state:complete||custom?done():{highWater:saved,pendingHighWater:newest,cursor}};
  }
}
