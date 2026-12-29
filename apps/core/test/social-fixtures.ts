import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { SocialDeps } from '../src/social/http.ts';
export const APP_PASSWORD='invented-app-password-fixture';
export const MASTODON_TOKEN='invented-mastodon-token-fixture';
export const DID='did:plc:alicefixture';
export const FEED_URI=`at://${DID}/app.bsky.feed.generator/personal`;
export const LIST_URI=`at://${DID}/app.bsky.graph.list/science`;
const author={did:DID,handle:'alice.example.test',displayName:'Alice <fixture>'};
/** Relative to now: paging stops at pages older than the first-fetch lookback. */
export const FIXTURE_TIME=Date.now()-60*60_000;
export function bskyEntry(n:number) {
  return {post:{uri:`at://${DID}/app.bsky.feed.post/post${n}`,cid:`invented-cid-${n}`,author,
    record:{text:`Invented post ${n}`,createdAt:new Date(FIXTURE_TIME-n*1000).toISOString(),langs:['en'],
      facets:[{index:{byteStart:0,byteEnd:8},features:[{$type:'app.bsky.richtext.facet#link',uri:'https://article.example.test/story/?utm_source=fixture'}]}],
      embed:{external:{uri:'https://article.example.test/story',title:'Invented article title',description:'Invented description'},images:[{alt:'A sample diagram'}]},
      reply:{root:{uri:`at://${DID}/app.bsky.feed.post/root`},parent:{uri:`at://${DID}/app.bsky.feed.post/parent`}}},
    indexedAt:new Date(FIXTURE_TIME-n*1000).toISOString(),likeCount:3,repostCount:2,replyCount:1,quoteCount:1,
    labels:[] as Array<{val:string}>,viewer:{} as {muted?:boolean}}};
}
export function mastodonStatus(n:number) {
  return {id:String(n),uri:`https://social.example.test/users/alice/statuses/${n}`,url:`https://social.example.test/@alice/${n}`,
    account:{id:'1',acct:'alice.example.test',display_name:'Alice <fixture>'},
    content:`<p>Invented status ${n} &amp; friends <a href="https://article.example.test/story?utm_source=fixture">article</a></p><script>secretScript()</script><img src="https://image.example.test/track">`,
    created_at:new Date(FIXTURE_TIME-n*1000).toISOString(),favourites_count:4,reblogs_count:2,replies_count:1,
    sensitive:false,spoiler_text:'',visibility:'public',language:'en',media_attachments:[{description:'A sample image'}],
    card:{url:'https://article.example.test/story',title:'Invented article title',description:'Invented description'},
    in_reply_to_id:'2',quote:{quoted_status_id:'3'}};
}
type BskyEntry=ReturnType<typeof bskyEntry>&{reason?:{$type:string;by:typeof author;indexedAt:string}};
type MastoStatus=ReturnType<typeof mastodonStatus>&{reblog?:ReturnType<typeof mastodonStatus>};
export class FakeSocial {
  servers:Server[]=[];
  requests:Array<{path:string;query:string;method:string;viewer:string}>=[];
  unexpected:string[]=[];
  bsky:BskyEntry[]=[];
  mastodon:MastoStatus[]=[];
  pageSize=2;
  expireAccess=false;
  failRefresh=false;
  creates=0;refreshes=0;
  timelineStatus=200;
  mastodonForbidden=false;
  exhaustRate=false;
  hiddenLabels:string[]=[];
  /** Reject any request that carries a resume cursor (Bluesky cursor, Mastodon max_id). */
  staleCursor=false;
  pds='https://pds.example.test';
  deps!:SocialDeps;
  resetPosts() {
    const repost=bskyEntry(1);
    this.bsky=[bskyEntry(1),{...repost,reason:{$type:'app.bsky.feed.defs#reasonRepost',by:{...author,did:'did:plc:bobfixture',handle:'bob.example.test'},indexedAt:new Date(FIXTURE_TIME+1000).toISOString()}},
      {...bskyEntry(2),post:{...bskyEntry(2).post,labels:[{val:'porn'}]}},
      {...bskyEntry(3),post:{...bskyEntry(3).post,viewer:{muted:true}}},bskyEntry(4)];
    // A quote with an external embed, represented by recordWithMedia.
    Object.assign(this.bsky[4]!.post.record.embed,{record:{uri:`at://${DID}/app.bsky.feed.post/quoted`,cid:'invented-quoted-cid'}});
    this.mastodon=[mastodonStatus(100),{...mastodonStatus(99),reblog:mastodonStatus(100)},
      {...mastodonStatus(98),visibility:'direct'}, {...mastodonStatus(97),visibility:'private',sensitive:true,spoiler_text:'A warning'},mastodonStatus(96)];
  }
  async start():Promise<this> {
    this.resetPosts();
    for(const network of ['bluesky','mastodon']) {
      const server=createServer((req,res)=>void this.handle(network,req,res).catch(()=>{res.writeHead(500);res.end('{}');}));
      await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));this.servers.push(server);
    }
    this.deps={identityOrigin:'https://identity.example.test',plcOrigin:'https://plc.example.test',
      resolveFn:async()=>[{address:'93.184.216.34',family:4}],
      fetchFn:async(input,init)=> {
        const url=new URL(input);
        if(!['identity.example.test','plc.example.test','pds.example.test','social.example.test'].includes(url.hostname)) {
          this.unexpected.push(input);throw new Error('Unexpected fixture destination');
        }
        const server=this.servers[url.hostname==='social.example.test'?1:0]!;
        return fetch(`http://127.0.0.1:${(server.address() as {port:number}).port}${url.pathname}${url.search}`,init);
      }};
    return this;
  }
  async close() { for(const server of this.servers) {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));} }
  async handle(network:string,req:IncomingMessage,res:ServerResponse) {
    const u=new URL(req.url!,'http://fixture.example.test'),path=u.pathname;
    let body='';for await(const chunk of req)body+=chunk;
    const token=req.headers.authorization??'';
    const viewer=token.includes('bobfixture')?'bob':'alice';
    this.requests.push({path,query:u.search,method:req.method??'GET',viewer});
    const send=(value:unknown,status=200,headers:Record<string,string>={})=> {res.writeHead(status,{'content-type':'application/json',...headers});res.end(JSON.stringify(value));};
    if(network==='bluesky') {
      const method=path.split('/').at(-1);
      if(method==='com.atproto.identity.resolveHandle')return send({did:u.searchParams.get('handle')==='bob.example.test'?'did:plc:bobfixture':DID});
      if(path.startsWith('/did:'))return send({id:path.slice(1),service:[{id:'#atproto_pds',type:'AtprotoPersonalDataServer',serviceEndpoint:this.pds}]});
      if(method==='com.atproto.server.createSession') {
        this.expireAccess=false;
        this.creates++;const data=JSON.parse(body);
        if(data.password!==APP_PASSWORD)return send({error:APP_PASSWORD},401);
        const did=data.identifier;
        return send({did,handle:did===DID?'alice.example.test':'bob.example.test',accessJwt:`invented-access-${did}-${this.creates}`,refreshJwt:`invented-refresh-${did}`});
      }
      if(method==='com.atproto.server.refreshSession') {
        this.refreshes++;if(this.failRefresh)return send({error:APP_PASSWORD},401);
        this.expireAccess=false;
        return send({did:DID,handle:'alice.example.test',accessJwt:`invented-access-${DID}-refreshed`,refreshJwt:`invented-refresh-${DID}`});
      }
      if(!token.startsWith('Bearer invented-access-'))return send({error:'Unauthorized'},401);
      if(this.expireAccess) return send({error:'ExpiredToken'},400);
      if(method==='app.bsky.actor.getPreferences')return send({preferences:this.hiddenLabels.map(label=>({$type:'app.bsky.actor.defs#contentLabelPref',label,visibility:'hide'}))});
      if(method==='app.bsky.feed.getFeedGenerator')return send({view:{uri:u.searchParams.get('feed'),displayName:'Personal <feed>',creator:author}});
      if(method==='app.bsky.graph.getLists')return send({lists:[{uri:LIST_URI,name:'Science <list>'}]});
      if(method==='app.bsky.graph.getList')return send({list:{uri:LIST_URI,name:'Science <list>',creator:author}});
      if(['app.bsky.feed.getTimeline','app.bsky.feed.getFeed','app.bsky.feed.getListFeed'].includes(method??'')) {
        if(this.timelineStatus!==200)return send({error:APP_PASSWORD},this.timelineStatus,{'retry-after':'600','ratelimit-remaining':'0','ratelimit-reset':String(Math.floor(Date.now()/1000)+600)});
        if(this.staleCursor&&u.searchParams.has('cursor'))return send({error:'InvalidRequest',message:'Cursor expired'},400);
        const start=Number(u.searchParams.get('cursor')??0),limit=Math.min(this.pageSize,Number(u.searchParams.get('limit')));
        let feed=this.bsky.slice(start,start+limit);
        if(method==='app.bsky.feed.getFeed') feed=feed.map(e=>({...e,post:{...e.post,record:{...e.post.record,text:`Personalized for ${viewer}`}}}));
        return send({feed,cursor:start+limit<this.bsky.length?String(start+limit):undefined},200,this.exhaustRate?{'ratelimit-remaining':'0','ratelimit-reset':String(Math.floor(Date.now()/1000)+600)}:{});
      }
    } else {
      if(token!==`Bearer ${MASTODON_TOKEN}`)return send({error:MASTODON_TOKEN},401);
      if(path==='/api/v1/accounts/verify_credentials')return this.mastodonForbidden?
        send({error:'This action is outside the authorized scopes'},403):send({id:'1',acct:'alice.example.test',display_name:'Alice'});
      if(path==='/api/v1/lists')return send([{id:'7',title:'Science <list>'}]);
      if(path.startsWith('/api/v1/timelines/')) {
        if(this.timelineStatus!==200)return send({error:MASTODON_TOKEN},this.timelineStatus,{'retry-after':'600','x-ratelimit-remaining':'0','x-ratelimit-reset':new Date(Date.now()+600_000).toISOString()});
        const since=u.searchParams.get('since_id'),max=u.searchParams.get('max_id');
        if(this.staleCursor&&max)return send({error:'Record not found'},404);
        // Malformed (non-numeric) ids pass through, as a misbehaving server might send them.
        const statuses=this.mastodon.filter(s=>!/^\d+$/.test(s.id)||((!since||BigInt(s.id)>BigInt(since))&&(!max||BigInt(s.id)<BigInt(max))));
        return send(statuses.slice(0,Math.min(this.pageSize,Number(u.searchParams.get('limit')))),200,this.exhaustRate?
          {'x-ratelimit-remaining':'0','x-ratelimit-reset':new Date(Date.now()+600_000).toISOString()}:{});
      }
    }
    this.unexpected.push(path);send({error:'Unknown fixture endpoint'},404);
  }
}
