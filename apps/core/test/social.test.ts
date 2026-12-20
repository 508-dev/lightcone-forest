import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { withUserScope } from '../src/db/scope.ts';
import { Bluesky, bskyPathSegment } from '../src/social/bluesky.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { up as repairBlueskyUrls } from '../src/db/migrations/0020_bluesky_post_urls.ts';
import { Mastodon, mastodonContent, normalizeHashtag } from '../src/social/mastodon.ts';
import { credential } from '../src/social/store.ts';
import { storeCredential, disconnectCredential } from '../src/social/credentials.ts';
import { generateSecretsKey, decryptSecret } from '../src/social/crypto.ts';
import { fetchSocial, pollSocialFeed } from '../src/social/poll.ts';
import { loadSocialWindow } from '../src/social/window.ts';
import { listSocial } from '../src/social/list.ts';
import { FakeSocial, APP_PASSWORD, MASTODON_TOKEN, FEED_URI, LIST_URI, bskyEntry, mastodonStatus } from './social-fixtures.ts';
import { CUSTOM_FEED_CAP, FIRST_FETCH_LOOKBACK_MS } from '../src/social/paging.ts';
let t:TestDb,fake:FakeSocial;
const previousKey=process.env.LF_SECRETS_KEY;
before(async()=>{process.env.LF_SECRETS_KEY=generateSecretsKey();t=await setupTestDb();fake=await new FakeSocial().start();});
after(async()=>{if(fake)await fake.close();if(t)await teardownTestDb(t);if(previousKey===undefined)delete process.env.LF_SECRETS_KEY;else process.env.LF_SECRETS_KEY=previousKey;});
async function connect(name:string,network='bluesky',handle='alice.example.test') {
  const ws=await createWorkspaceUser(t.systemDb,name,'reader');
  const id=network==='bluesky'?await new Bluesky(fake.deps).connect(t.systemDb,ws.workspaceId,ws.userId,handle,APP_PASSWORD):
    await new Mastodon(fake.deps).connect(t.systemDb,ws.workspaceId,ws.userId,'https://social.example.test',MASTODON_TOKEN);
  return {...ws,id,account:await credential(t.systemDb,ws.workspaceId,id)};
}
test('credentials are system-only, missing key writes nothing, disconnect clears secrets and stops fetch',async()=> {
  const a=await connect('Credential storage');
  assert.notEqual(a.account.secret,APP_PASSWORD);
  assert.equal(decryptSecret(a.account.secret!,{workspaceId:a.workspaceId,id:a.id,network:'bluesky'}),APP_PASSWORD);
  await assert.rejects(withUserScope(t.appDb,a.userId,a.workspaceId,db=>sql`select * from source_credential`.execute(db)),/permission denied/);
  const key=process.env.LF_SECRETS_KEY;delete process.env.LF_SECRETS_KEY;
  const before=(await sql`select id from source_credential`.execute(t.systemDb)).rows.length;
  try {await assert.rejects(storeCredential(t.systemDb,{workspaceId:a.workspaceId,userId:a.userId,network:'bluesky',accountId:'invented',handle:'alice.example.test',server:'https://pds.example.test',secret:APP_PASSWORD}),/LF_SECRETS_KEY/);}
  finally {process.env.LF_SECRETS_KEY=key;}
  assert.equal((await sql`select id from source_credential`.execute(t.systemDb)).rows.length,before);
  await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);
  const count=(await sql`select id from item where owner_workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length;
  assert.ok(count>0);
  await disconnectCredential(t.systemDb,a.workspaceId,a.id);
  const cleared=(await sql<{secret:null;session_tokens:null;disconnected_at:Date}>`select secret,session_tokens,disconnected_at from source_credential where id=${a.id}`.execute(t.systemDb)).rows[0]!;
  assert.equal(cleared.secret,null);assert.equal(cleared.session_tokens,null);assert.ok(cleared.disconnected_at);
  const requests=fake.requests.length;assert.ok((await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps)).every(r=>r.skipped));assert.equal(fake.requests.length,requests);
  assert.equal((await sql`select id from item where owner_workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,count);
});
test('Bluesky resolves identity, reuses session, refreshes then recreates only after refresh rejection',async()=> {
  const a=await connect('Bluesky session');const client=new Bluesky(fake.deps);
  const initial=fake.creates;
  await client.lists(t.systemDb,a.account);assert.equal(fake.creates,initial);
  fake.expireAccess=true;const refreshes=fake.refreshes;
  await client.lists(t.systemDb,a.account);assert.equal(fake.refreshes,refreshes+1);assert.equal(fake.creates,initial);
  fake.expireAccess=true;fake.failRefresh=true;
  await client.lists(t.systemDb,a.account);assert.equal(fake.refreshes,refreshes+2);assert.equal(fake.creates,initial+1);
  fake.failRefresh=false;
  assert.ok(fake.requests.some(r=>r.path==='/xrpc/com.atproto.identity.resolveHandle'));
  assert.ok(fake.requests.some(r=>r.path.startsWith('/did:plc:')));
});
test('Bluesky timeline custom/list paging stores facets embeds replies quotes labels and repost appearances',async()=> {
  fake.resetPosts();const a=await connect('Bluesky feeds');const client=new Bluesky(fake.deps);
  await client.addFeed(t.systemDb,a.account,'https://bsky.app/profile/alice.example.test/feed/personal');
  await client.addFeed(t.systemDb,a.account,LIST_URI,true);
  const result=await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);
  assert.equal(result.length,3);assert.ok(result.every(r=>r.received===5&&!r.error),JSON.stringify(result));
  const rows=(await sql<{id:string;raw:{social:{cid:string;links:string[];quote:unknown;reply:unknown;mediaDescriptions:string[]}};created_at:Date}>`select * from item where owner_workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows;
  assert.equal(rows.length,2);assert.ok(rows.every(r=>r.raw.social.cid&&r.raw.social.reply));
  assert.ok(rows.some(r=>r.raw.social.quote));assert.ok(rows.every(r=>r.raw.social.links.length>0));
  assert.deepEqual(rows[0]!.raw.social.mediaDescriptions,['A sample diagram']);
  const appearances=(await sql<{reposted_by:{handle:string}|null}>`select * from item_appearance where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows;
  assert.equal(appearances.length,9);assert.equal(appearances.filter(r=>r.reposted_by?.handle==='bob.example.test').length,3);
  const firstSeen=rows[0]!.created_at.toISOString();
  fake.bsky[0]!.post.likeCount=99;
  await sql`update social_feed set last_claim_at=null where workspace_id=${a.workspaceId}`.execute(t.systemDb);
  await sql`update source_credential set last_fetch_at=null where id=${a.id}`.execute(t.systemDb);
  await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);
  assert.equal((await sql<{created_at:Date}>`select created_at from item where id=${rows[0]!.id}`.execute(t.systemDb)).rows[0]!.created_at.toISOString(),firstSeen);
  assert.equal((await sql`select * from item_appearance where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,9);
  const window=await loadSocialWindow(t.systemDb,a.workspaceId,new Date().toISOString().slice(0,10),'UTC');
  assert.equal(window.length,2);assert.equal(window.reduce((n,p)=>n+p.appearances.length,0),9);
  assert.ok(window.every(p=>p.links.includes('https://article.example.test/story')));
  assert.equal(fake.unexpected.length,0);assert.ok(!fake.requests.some(r=>/chat|message/i.test(r.path)));
});
test('Bluesky post links keep the DID readable for bsky.app, and stored encoded links are repaired',async()=> {
  assert.equal(bskyPathSegment('did:plc:abc234'),'did:plc:abc234');
  assert.equal(bskyPathSegment('did:web:host.example.test%3A8080'),'did:web:host.example.test%253A8080');
  assert.equal(bskyPathSegment('a/b?c#d'),'a%2Fb%3Fc%23d');
  fake.resetPosts();const a=await connect('Bluesky post links');const client=new Bluesky(fake.deps);
  await client.addFeed(t.systemDb,a.account,'https://bsky.app/profile/alice.example.test/feed/personal');
  await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);
  const items=(await sql<{id:string;url:string}>`select id,url from item where owner_workspace_id=${a.workspaceId} order by id`.execute(t.systemDb)).rows;
  assert.ok(items.length>=2);
  for(const item of items) assert.match(item.url,/^https:\/\/bsky\.app\/profile\/did:plc:[a-z0-9]+\/post\/[A-Za-z0-9._~-]+$/);
  // Links stored before the fix: the DID's colons percent-encoded, and a did:web whose port is itself escaped.
  const [plc,web]=items as [{id:string;url:string},{id:string;url:string}];
  const webUrl='https://bsky.app/profile/did%3Aweb%3Ahost.example.test%253A8080/post/3kweb';
  await sql`update item set url=replace(url,'did:plc:','did%3Aplc%3A') where id=${plc.id}`.execute(t.systemDb);
  await sql`update item set url=${webUrl} where id=${web.id}`.execute(t.systemDb);
  const ownerPool=createPool(t.config,t.config.owner);
  try { await repairBlueskyUrls(createKysely(ownerPool)); } finally { await ownerPool.end(); }
  const after=new Map((await sql<{id:string;url:string}>`select id,url from item where id in (${plc.id},${web.id})`.execute(t.systemDb)).rows.map(r=>[r.id,r.url]));
  assert.equal(after.get(plc.id),plc.url);
  assert.equal(after.get(web.id),'https://bsky.app/profile/did:web:host.example.test%253A8080/post/3kweb');
  assert.equal((await sql<{forced:boolean}>`select relforcerowsecurity as forced from pg_class where oid='lf.item'::regclass`.execute(t.systemDb)).rows[0]!.forced,true);
});
test('personalized feed authenticates the actual viewer',async()=> {
  const a=await connect('Personalized Alice');const b=await connect('Personalized Bob','bluesky','bob.example.test');
  for(const person of [a,b]) {
    const client=new Bluesky(fake.deps);const id=await client.addFeed(t.systemDb,person.account,FEED_URI);
    const result=await pollSocialFeed(t.systemDb,person.workspaceId,id,fake.deps);assert.ok(!result.error);
    const texts=(await sql<{content_text:string}>`select content_text from item where owner_workspace_id=${person.workspaceId}`.execute(t.systemDb)).rows;
    assert.ok(texts.every(r=>r.content_text===`Personalized for ${person===a?'alice':'bob'}`));
  }
});
test('Bluesky caps at 1000 and resumes; conditional claims prevent duplicate fetch',async()=> {
  fake.bsky=Array.from({length:1005},(_,i)=>bskyEntry(i));fake.pageSize=100;
  const a=await connect('Bluesky cap');const feed=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;
  const first=await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps);assert.equal(first.received,1000);assert.equal(first.stored,1000);
  const capped=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;assert.equal(capped.cursor_state.cursor,'1000');assert.equal(capped.cursor_state.highWater,undefined);
  await sql`update social_feed set last_claim_at=null where id=${feed.id}`.execute(t.systemDb);
  assert.equal((await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps)).received,5);
  assert.equal((await listSocial(t.systemDb,a.workspaceId)).feeds[0]!.cursor_state.cursor,undefined);
  const stored=(await sql<{n:number;d:number}>`select count(*)::int as n,count(distinct source_item_id)::int as d from item where owner_workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(stored,{n:1005,d:1005});
  assert.equal((await sql<{n:number}>`select count(*)::int as n from item_appearance where social_feed_id=${feed.id}`.execute(t.systemDb)).rows[0]!.n,1005);
  fake.resetPosts();fake.pageSize=2;
  const c=await connect('Atomic claims');const id=(await listSocial(t.systemDb,c.workspaceId)).feeds[0]!.id;
  const concurrent=await Promise.all([pollSocialFeed(t.systemDb,c.workspaceId,id,fake.deps),pollSocialFeed(t.systemDb,c.workspaceId,id,fake.deps)]);
  assert.equal(concurrent.filter(r=>r.skipped).length,1);
});
test('Mastodon verifies, pages home/list/hashtag, skips direct, preserves private and boosts',async()=> {
  const a=await connect('Mastodon feeds','mastodon');const client=new Mastodon(fake.deps);
  assert.deepEqual(await client.lists(t.systemDb,a.account),[{id:'7',title:'Science <list>'}]);
  await client.addFeed(t.systemDb,a.account,'7',true);await client.addFeed(t.systemDb,a.account,' #Science ');
  const result=await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);
  assert.equal(result.length,3);assert.ok(result.every(r=>r.received===5&&!r.error),JSON.stringify(result));
  const window=await loadSocialWindow(t.systemDb,a.workspaceId,new Date().toISOString().slice(0,10),'UTC');
  assert.equal(window.length,3);assert.ok(window.some(p=>p.flags.private&&p.flags.sensitive));
  assert.ok(window.every(p=>!p.text.includes('secretScript')&&!p.text.includes('<p>')));
  assert.ok(window.some(p=>p.appearances.some(a=>a.repostedBy)));
  assert.equal(window.reduce((n,p)=>n+p.appearances.length,0),12);
  await sql`update source_credential set last_fetch_at=null where id=${a.id}`.execute(t.systemDb);
  await sql`update social_feed set last_claim_at=null where workspace_id=${a.workspaceId}`.execute(t.systemDb);
  const again=await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);assert.ok(again.every(r=>r.received===0));
  assert.ok(fake.requests.some(r=>r.path==='/api/v1/timelines/home'&&r.query.includes('since_id=100')));
  assert.ok(fake.requests.some(r=>r.path==='/api/v1/timelines/list/7'&&r.query.includes('max_id=')));
  assert.ok(fake.requests.some(r=>r.path==='/api/v1/timelines/tag/science'));
});
test('Mastodon cap, numeric IDs without precision loss, and rate-limit reset headers',async()=> {
  const a=await connect('Mastodon cap','mastodon');const feed=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;
  fake.mastodon=Array.from({length:1005},(_,i)=>({...mastodonStatus(i),id:String(999999999999999999n-BigInt(i))}));fake.pageSize=100;
  assert.equal((await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps)).received,1000);
  await sql`update social_feed set last_claim_at=null where id=${feed.id}`.execute(t.systemDb);
  assert.equal((await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps)).received,5);
  assert.equal((await listSocial(t.systemDb,a.workspaceId)).feeds[0]!.cursor_state.highWater,'999999999999999999');
  fake.resetPosts();fake.pageSize=100;fake.exhaustRate=true;
  const b=await connect('Mastodon exhausted','mastodon');const id=(await listSocial(t.systemDb,b.workspaceId)).feeds[0]!.id;
  await pollSocialFeed(t.systemDb,b.workspaceId,id,fake.deps);
  const stored=(await listSocial(t.systemDb,b.workspaceId)).feeds[0]!;assert.ok(stored.next_allowed_at!.getTime()>Date.now());
  assert.equal((await sql`select id from item where owner_workspace_id=${b.workspaceId}`.execute(t.systemDb)).rows.length,3);
  assert.ok(stored.cursor_state.cursor);assert.match(stored.last_error!,/Rate limited/);
  fake.exhaustRate=false;fake.pageSize=2;
});
test('HTML extraction is inert and hashtag validation rejects paths',()=> {
  assert.deepEqual(mastodonContent('<p>&lt;script&gt; &amp; <a href="javascript:bad()">no</a><a href="https://example.test/story">yes</a></p><script>bad()</script>'),
    {text:'<script> & noyes',links:['https://example.test/story']});
  assert.deepEqual(mastodonContent('<p><span class="h-card"><a href="https://social.example.test/@bob" class="u-url mention">@<span>bob</span></a></span> see <a href="https://social.example.test/tags/science" class="mention hashtag" rel="tag">#<span>science</span></a> <a href="https://article.example.test/story">article</a></p>'),
    {text:'@bob see #science article',links:['https://article.example.test/story']});
  assert.equal(normalizeHashtag('#Ｓcience'),'science');
  for(const tag of ['../bad','x/y','','123'])assert.throws(()=>normalizeHashtag(tag));
});
test('reader hidden-label preferences are applied to posts and account labels',async()=> {
  fake.resetPosts();fake.hiddenLabels=['invented-hidden'];
  fake.bsky[0]!.post.labels=[{val:'invented-hidden'}];fake.bsky[1]!.post.labels=[{val:'invented-hidden'}];
  const a=await connect('Reader moderation');const result=await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);
  assert.equal(result[0]!.stored,1);
  fake.hiddenLabels=[];fake.resetPosts();
});
test('private DNS, private literals, unsafe schemes and API redirects are refused without secret disclosure',async()=> {
  const ws=await createWorkspaceUser(t.systemDb,'Social SSRF','reader');let calls=0;
  const deps={...fake.deps,resolveFn:async()=>[{address:'192.168.1.9',family:4}],fetchFn:async()=>{calls++;return new Response('{}');}};
  await assert.rejects(new Mastodon(deps).connect(t.systemDb,ws.workspaceId,ws.userId,'https://social.example.test',MASTODON_TOKEN));
  await assert.rejects(new Mastodon(fake.deps).connect(t.systemDb,ws.workspaceId,ws.userId,'https://127.0.0.1',MASTODON_TOKEN));
  await assert.rejects(new Mastodon(fake.deps).connect(t.systemDb,ws.workspaceId,ws.userId,'http://social.example.test',MASTODON_TOKEN));
  assert.equal(calls,0);
  fake.pds='https://192.168.1.9';await assert.rejects(new Bluesky(fake.deps).connect(t.systemDb,ws.workspaceId,ws.userId,'alice.example.test',APP_PASSWORD));fake.pds='https://pds.example.test';
  const redirects={...fake.deps,fetchFn:async()=>{calls++;return new Response(null,{status:307,headers:{location:'https://other.example.test/'}});}};
  await assert.rejects(new Mastodon(redirects).connect(t.systemDb,ws.workspaceId,ws.userId,'https://social.example.test',MASTODON_TOKEN),error=>!String(error).includes(MASTODON_TOKEN));
  assert.equal(calls,1);assert.equal(fake.unexpected.length,0);
});
const aged=(entry:ReturnType<typeof bskyEntry>,ms:number)=>{const at=new Date(Date.now()-ms).toISOString();return {...entry,post:{...entry.post,indexedAt:at,record:{...entry.post.record,createdAt:at}}};};
const itemCount=async(workspaceId:string)=>(await sql<{n:number}>`select count(*)::int as n from item where owner_workspace_id=${workspaceId}`.execute(t.systemDb)).rows[0]!.n;
const feedPaths=(start:number,suffix:string)=>fake.requests.slice(start).filter(r=>r.path.endsWith(suffix));
test('a malformed entry is skipped and the rest of the page is stored on both networks',async()=> {
  fake.pageSize=10;
  const bad=bskyEntry(2);
  fake.bsky=[bskyEntry(1),{...bad,post:{...bad.post,uri:'not-an-at-uri'}},bskyEntry(3),{post:null} as never,
    {...bskyEntry(5),post:{...bskyEntry(5).post,indexedAt:'not a date'}},{...bskyEntry(6),post:{...bskyEntry(6).post,record:{...bskyEntry(6).post.record,text:42 as never}}},bskyEntry(7)];
  const a=await connect('Malformed Bluesky');const feed=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;
  const result=await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps);
  assert.equal(result.error,undefined);assert.equal(result.received,7);assert.equal(result.stored,3);
  assert.equal(await itemCount(a.workspaceId),3);
  assert.equal((await listSocial(t.systemDb,a.workspaceId)).feeds[0]!.last_error,null);
  fake.resetPosts();
  fake.mastodon=[mastodonStatus(100),{...mastodonStatus(99),content:42 as never},{...mastodonStatus(98),created_at:'not a date'},
    {...mastodonStatus(97),uri:`https://social.example.test/${'x'.repeat(600)}`},{...mastodonStatus(96),id:'not-numeric'},mastodonStatus(95)];
  const m=await connect('Malformed Mastodon','mastodon');const home=(await listSocial(t.systemDb,m.workspaceId)).feeds[0]!;
  const mastodon=await pollSocialFeed(t.systemDb,m.workspaceId,home.id,fake.deps);
  assert.equal(mastodon.error,undefined);assert.equal(mastodon.stored,2);assert.equal(await itemCount(m.workspaceId),2);
  assert.equal((await listSocial(t.systemDb,m.workspaceId)).feeds[0]!.last_error,null);
  fake.resetPosts();fake.pageSize=2;
});
test('the first fetch stops at a page older than the lookback on both networks',async()=> {
  const day=24*60*60_000;fake.pageSize=3;
  fake.bsky=[bskyEntry(1),bskyEntry(2),aged(bskyEntry(3),day),aged(bskyEntry(4),3*day),aged(bskyEntry(5),3*day),aged(bskyEntry(6),3*day),aged(bskyEntry(7),4*day),aged(bskyEntry(8),4*day)];
  const a=await connect('Lookback Bluesky');const feed=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;let start=fake.requests.length;
  const result=await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps);
  assert.equal(result.received,6);assert.equal(feedPaths(start,'getTimeline').length,2);
  const state=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!.cursor_state;
  assert.deepEqual(state,{highWater:bskyEntry(1).post.indexedAt});
  const hours=(n:number)=>new Date(Date.now()-n*60*60_000).toISOString();
  fake.mastodon=[mastodonStatus(100),{...mastodonStatus(99),created_at:hours(30)},{...mastodonStatus(98),created_at:hours(47)},
    ...[97,96,95,94,93].map(n=>({...mastodonStatus(n),created_at:hours(72)}))];
  const m=await connect('Lookback Mastodon','mastodon');const home=(await listSocial(t.systemDb,m.workspaceId)).feeds[0]!;start=fake.requests.length;
  const mastodon=await pollSocialFeed(t.systemDb,m.workspaceId,home.id,fake.deps);
  assert.equal(mastodon.received,6);assert.equal(feedPaths(start,'/timelines/home').length,2);
  assert.deepEqual((await listSocial(t.systemDb,m.workspaceId)).feeds[0]!.cursor_state,{highWater:'100'});
  fake.resetPosts();fake.pageSize=2;
});
test('a custom feed that never completes is read from the top each time and never saves a cursor',async()=> {
  fake.bsky=Array.from({length:2000},(_,i)=>bskyEntry(i));fake.pageSize=100;
  const a=await connect('Endless custom feed');const id=await new Bluesky(fake.deps).addFeed(t.systemDb,a.account,FEED_URI);
  for(let round=0;round<2;round++) {
    await sql`update social_feed set last_claim_at=null where id=${id}`.execute(t.systemDb);
    const start=fake.requests.length;
    const result=await pollSocialFeed(t.systemDb,a.workspaceId,id,fake.deps);
    assert.equal(result.error,undefined);assert.equal(result.received,CUSTOM_FEED_CAP);
    const calls=feedPaths(start,'getFeed');
    assert.equal(calls.length,3);assert.ok(!calls[0]!.query.includes('cursor='));
    const state=(await listSocial(t.systemDb,a.workspaceId)).feeds.find(f=>f.id===id)!.cursor_state;
    assert.deepEqual(state,{highWater:bskyEntry(0).post.indexedAt});
  }
  assert.equal(await itemCount(a.workspaceId),CUSTOM_FEED_CAP);
  fake.resetPosts();fake.pageSize=2;
});
test('a stale resume cursor is dropped so the next fetch starts from the top',async()=> {
  for(const network of ['bluesky','mastodon']) {
    const a=await connect(`Stale cursor ${network}`,network);const feed=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;
    const highWater=network==='bluesky'?new Date(Date.now()-2*60*60_000).toISOString():'50';
    await sql`update social_feed set cursor_state=${JSON.stringify({highWater,cursor:network==='bluesky'?'4':'98',pendingHighWater:network==='bluesky'?bskyEntry(1).post.indexedAt:'100'})} where id=${feed.id}`.execute(t.systemDb);
    fake.staleCursor=true;
    try {
      const failed=await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps);
      assert.equal(failed.received,0);assert.match(failed.error!,/could not complete the request/);
      const reset=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;
      assert.deepEqual(reset.cursor_state,{highWater});assert.match(reset.last_error!,/could not complete the request/);
      assert.ok(!reset.last_error!.includes('expired')&&!reset.last_error!.includes('not found'));
      await sql`update social_feed set last_claim_at=null where id=${feed.id}`.execute(t.systemDb);
      fake.staleCursor=false;const start=fake.requests.length;
      const again=await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps);
      assert.equal(again.error,undefined);assert.ok(again.received>0);
      const first=fake.requests.slice(start).find(r=>r.path.endsWith('getTimeline')||r.path.endsWith('timelines/home'))!;
      assert.doesNotMatch(first.query,/cursor=|max_id=/);
      assert.equal((await listSocial(t.systemDb,a.workspaceId)).feeds[0]!.last_error,null);
    } finally {fake.staleCursor=false;}
  }
});
test('a paused social host skips the poll without an account error',async()=> {
  const { noteHostResponse } = await import('../src/enrich/host-limit.ts');
  for(const [network,server] of [['bluesky','https://paused-pds.example.test'],['mastodon','https://paused-mastodon.example.test']] as const) {
    const a=await connect(`Paused social ${network}`,network);
    await sql`update source_credential set server=${server} where id=${a.id}`.execute(t.systemDb);
    const feed=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;
    noteHostResponse(new URL(server).hostname,429,'1800');
    const requests=fake.requests.length;
    const result=await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps);
    assert.equal(result.skipped,true);
    assert.equal(result.error,undefined);
    assert.equal(result.stored,0);
    assert.equal(fake.requests.length,requests);
    const listed=await listSocial(t.systemDb,a.workspaceId);
    assert.equal(listed.feeds[0]!.last_error,null);
    assert.equal(listed.accounts[0]!.last_error,null);
    assert.ok(listed.feeds[0]!.next_allowed_at!.getTime()>Date.now()+1_000_000);
    const credentialRow=(await sql<{next_allowed_at:Date|null;last_error:string|null}>`select next_allowed_at,last_error from source_credential where id=${a.id}`.execute(t.systemDb)).rows[0]!;
    assert.equal(credentialRow.last_error,null);
    assert.ok(credentialRow.next_allowed_at!.getTime()>Date.now()+1_000_000);
    const skipped=await fetchSocial(t.systemDb,a.workspaceId,{},fake.deps);
    assert.ok(skipped.length>0&&skipped.every(r=>r.skipped&&!r.error));
  }
});
test('a 429 persists social feed backoff',async()=> {
  const a=await connect('Rate limited feed');const feed=(await listSocial(t.systemDb,a.workspaceId)).feeds[0]!;
  fake.timelineStatus=429;
  try {
    const limited=await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps);assert.match(limited.error!,/Rate limited/);
    const count=fake.requests.length;
    await sql`update social_feed set last_claim_at=null where id=${feed.id}`.execute(t.systemDb);
    assert.equal((await pollSocialFeed(t.systemDb,a.workspaceId,feed.id,fake.deps)).skipped,true);assert.equal(fake.requests.length,count);
  } finally { fake.timelineStatus=200; }
});
test('no direct-message endpoint is ever called or referenced on either network',async()=> {
  // Runs last: covers every request the fakes recorded across this file.
  const dm=/chat\.bsky\.|\/xrpc\/chat\.|\/api\/v1\/conversations|\/api\/v1\/notifications/i;
  assert.ok(fake.requests.length>0);
  assert.ok(fake.requests.some(r=>r.path.startsWith('/xrpc/'))&&fake.requests.some(r=>r.path.startsWith('/api/v1/')));
  assert.deepEqual(fake.requests.filter(r=>dm.test(r.path)),[]);
  assert.deepEqual(fake.unexpected,[]);
  const dir=new URL('../src/social/',import.meta.url);
  for(const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(new URL(name,dir),'utf8'),dm,name);
});
