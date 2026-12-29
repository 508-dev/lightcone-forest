import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import { readConfig } from '../src/config.ts';
import { createSystemActions } from '../src/server/ui/system-actions.ts';
import { generateSecretsKey, decryptSecret } from '../src/social/crypto.ts';
import { FakeSocial, APP_PASSWORD, MASTODON_TOKEN, FEED_URI } from './social-fixtures.ts';
import { Browser, field } from './ui-helpers.ts';
import type { SocialDeps } from '../src/social/http.ts';
import { JSDOM } from 'jsdom';
let t:TestDb,fake:FakeSocial;
const previous=process.env.LF_SECRETS_KEY;
before(async()=>{t=await setupTestDb();fake=await new FakeSocial().start();process.env.LF_SECRETS_KEY=generateSecretsKey();});
after(async()=>{if(fake)await fake.close();if(t)await teardownTestDb(t);if(previous===undefined)delete process.env.LF_SECRETS_KEY;else process.env.LF_SECRETS_KEY=previous;});
async function fixture(name:string,deps:SocialDeps=fake.deps) {
  const ws=await createWorkspaceUser(t.systemDb,name,'reader');
  const setup=await withSystem(t.systemDb,db=>inviteUser(db,ws.slug,`${ws.slug}@example.test`));
  const login=await createLoginAuth(t.systemDb).finishSetup(setup,'synthetic social UI password');
  if(typeof login==='string')throw new Error(login);
  const browser=new Browser(createApp({config:readConfig(),appDb:t.appDb,systemDb:t.systemDb},deps));
  browser.cookies.set('lf_session',login.token);
  return {...ws,browser,session:login.session,actions:createSystemActions(t.appDb,t.systemDb,deps)};
}
test('connect forms, PRG, CSRF, escaping and secrets absent from pages and captured logs',async()=> {
  const a=await fixture('Social UI connect');
  let body=await a.browser.get('/sources/social');const csrf=field(body,'csrf');
  assert.match(body,/without direct-message access/);assert.match(body,/read:statuses, read:lists, and read:accounts/);
  const logs:string[]=[];const original={log:console.log,warn:console.warn,error:console.error};
  console.log=console.warn=console.error=(...args:unknown[])=>{logs.push(args.map(String).join(' '));};
  try {
    assert.equal((await a.browser.post('/social/connect/bluesky',{identity:'alice.example.test',secret:APP_PASSWORD},'bad')).status,403);
    for(const network of ['bluesky','mastodon']) {
      const response=await a.browser.post(`/social/connect/${network}`,{identity:network==='bluesky'?'alice.example.test':'https://social.example.test',secret:network==='bluesky'?APP_PASSWORD:MASTODON_TOKEN},csrf);
      assert.equal(response.status,303);assert.equal(response.headers.get('location'),'/sources/social');
    }
    const accounts=(await a.actions.socialList(a.session)).accounts;assert.equal(accounts.length,2);
    const bsky=accounts.find(a=>a.network==='bluesky')!;
    assert.equal((await a.browser.post(`/social/${bsky.id}/add`,{input:FEED_URI,kind:'custom'},csrf)).status,303);
    body=await a.browser.get('/sources/social');assert.match(body,/Personal &lt;feed&gt;/);
    const lists=await a.browser.get(`/social/${bsky.id}/lists`);assert.match(lists,/Science &lt;list&gt;/);
    for(const account of accounts) {
      assert.equal((await a.browser.post(`/social/${account.id}/fetch`,{},csrf)).status,303);
    }
    body+=await a.browser.get('/sources/social');assert.match(body,/post appearances stored/);
    fake.timelineStatus=401;
    await sql`update social_feed set last_claim_at=null where workspace_id=${a.workspaceId}`.execute(t.systemDb);
    await sql`update source_credential set last_fetch_at=null where workspace_id=${a.workspaceId}`.execute(t.systemDb);
    const mastodon=accounts.find(a=>a.network==='mastodon')!;
    await a.browser.post(`/social/${mastodon.id}/fetch`,{},csrf);body+=await a.browser.get('/sources/social');
    assert.match(body,/Account authorization failed/);
    assert.equal((await a.browser.request('/sources')).headers.get('content-security-policy')?.includes("default-src 'none'"),true);
    assert.doesNotMatch(body,/<script(?! type="module" src="\/static\/app.js")/);
    const serialized=JSON.stringify(await a.actions.socialList(a.session));
    for(const secret of [APP_PASSWORD,MASTODON_TOKEN,'invented-access-','invented-refresh-',process.env.LF_SECRETS_KEY!]) {
      assert.ok(!body.includes(secret));assert.ok(!lists.includes(secret));assert.ok(!serialized.includes(secret));assert.ok(!logs.join('\n').includes(secret));
    }
  } finally {Object.assign(console,original);fake.timelineStatus=200;}
});
test('connect trims leading and trailing whitespace and zero-width characters from Mastodon tokens and Bluesky app passwords',async()=> {
  const a=await fixture('Trimmed social credentials');
  const csrf=field(await a.browser.get('/sources/social'),'csrf');
  assert.equal((await a.browser.post('/social/connect/mastodon',{identity:'https://social.example.test',secret:`\u200B ${MASTODON_TOKEN} \u00A0`},csrf)).status,303);
  assert.equal((await a.browser.post('/social/connect/bluesky',{identity:'alice.example.test',secret:`\t ${APP_PASSWORD}  `},csrf)).status,303);
  const accounts=(await a.actions.socialList(a.session)).accounts;
  assert.equal(accounts.length,2);
  const expected: Array<{network:'mastodon'|'bluesky';secret:string}>=[{network:'mastodon',secret:MASTODON_TOKEN},{network:'bluesky',secret:APP_PASSWORD}];
  for(const item of expected) {
    const account=accounts.find(a=>a.network===item.network)!;
    const stored=(await sql<{secret:string|null}>`select secret from source_credential where id=${account.id}`.execute(t.systemDb)).rows[0]!;
    assert.equal(decryptSecret(stored.secret!,{workspaceId:a.workspaceId,id:account.id,network:item.network}),item.secret);
  }
});
test('a 403 from the fake Mastodon server explains the missing scopes',async()=> {
  const a=await fixture('Mastodon forbidden scopes');
  const csrf=field(await a.browser.get('/sources/social'),'csrf');
  fake.mastodonForbidden=true;
  try {
    assert.equal((await a.browser.post('/social/connect/mastodon',{identity:'https://social.example.test',secret:MASTODON_TOKEN},csrf)).status,303);
    const doc=new JSDOM(await a.browser.get('/sources/social')).window.document;
    assert.equal(doc.getElementById('mastodon-token-error')?.textContent,"That token can't read your account. Create the application again with read:statuses, read:lists, and read:accounts ticked, and copy its access token.");
    assert.equal((await a.actions.socialList(a.session)).accounts.length,0);
  } finally {fake.mastodonForbidden=false;}
});
test('missing key disables forms and refuses storing or contacting a network',async()=> {
  const a=await fixture('Missing social key');const key=process.env.LF_SECRETS_KEY;delete process.env.LF_SECRETS_KEY;
  try {
    const page=await a.browser.get('/sources/social');assert.match(page,/Set LF_SECRETS_KEY to connect accounts/);assert.doesNotMatch(page,/action="\/social\/connect/);
    const count=fake.requests.length;
    const response=await a.browser.post('/social/connect/bluesky',{identity:'alice.example.test',secret:APP_PASSWORD},field(await a.browser.get('/account'),'csrf'));
    assert.equal(response.status,303);assert.equal(fake.requests.length,count);
    assert.equal((await a.actions.socialList(a.session)).accounts.length,0);
  } finally {process.env.LF_SECRETS_KEY=key;}
});
test('workspace B cannot see fetch toggle disconnect add to or list workspace A social accounts',async()=> {
  const a=await fixture('Social owner A'),b=await fixture('Social outsider B');
  const id=await a.actions.socialConnect(a.session,'bluesky','alice.example.test',APP_PASSWORD);
  const feed=(await a.actions.socialList(a.session)).feeds[0]!;
  const page=await b.browser.get('/sources/social'),csrf=field(page,'csrf'),start=fake.requests.length;
  assert.ok(!page.includes(id));assert.ok(!page.includes('alice.example.test on'));
  for(const path of [`/social/${id}/fetch`,`/social/${id}/disconnect`,`/social/feeds/${feed.id}/toggle`,`/social/${id}/add`]) {
    assert.equal((await b.browser.post(path,{enabled:'0',input:FEED_URI,kind:'custom',workspace:a.workspaceId},csrf)).status,404);
  }
  assert.equal((await b.browser.request(`/social/${id}/disconnect`)).status,404);
  assert.equal((await b.browser.request(`/social/${id}/lists`)).status,404);
  assert.equal(fake.requests.length,start);
  assert.equal((await withUserScope(t.appDb,b.userId,b.workspaceId,db=>sql`select * from social_feed`.execute(db))).rows.length,0);
  assert.equal((await withUserScope(t.appDb,b.userId,b.workspaceId,db=>sql`select * from item_appearance`.execute(db))).rows.length,0);
  assert.equal((await a.actions.socialList(a.session)).feeds[0]!.enabled,true);
});
test('toggles, confirmation disconnect, account rate limits and per-feed five-minute claims',async()=> {
  const a=await fixture('Social controls');const id=await a.actions.socialConnect(a.session,'mastodon','https://social.example.test',MASTODON_TOKEN);
  const feed=(await a.actions.socialList(a.session)).feeds[0]!;const csrf=field(await a.browser.get('/sources/social'),'csrf');
  await a.browser.post(`/social/feeds/${feed.id}/toggle`,{enabled:'0'},csrf);
  const before=fake.requests.length;await a.browser.post(`/social/${id}/fetch`,{},csrf);assert.equal(fake.requests.length,before);
  await a.browser.post(`/social/feeds/${feed.id}/toggle`,{enabled:'1'},csrf);
  await sql`update source_credential set last_fetch_at=null where id=${id}`.execute(t.systemDb);
  await a.browser.post(`/social/${id}/fetch`,{},csrf);const fetched=fake.requests.length;assert.ok(fetched>before);
  await a.browser.post(`/social/${id}/fetch`,{},csrf);assert.equal(fake.requests.length,fetched);
  const disconnect = await a.browser.get(`/social/${id}/disconnect`);
  assert.match(disconnect, /<h1 class="page-title">Disconnect this Mastodon account\?<\/h1>/);
  assert.match(disconnect, /<dt>Mastodon account<\/dt><dd>@alice\.example\.test<\/dd>/);
  assert.match(disconnect, /Confirm disconnect/);
  assert.match(disconnect, /<nav class="nav"[\s\S]*?href="\/sources" aria-current="page"/);
  assert.equal((await a.actions.socialList(a.session)).accounts[0]!.disconnected_at,null);
  await a.browser.post(`/social/${id}/disconnect`,{},csrf);assert.ok((await a.actions.socialList(a.session)).accounts[0]!.disconnected_at);
  for(let i=0;i<7;i++)await a.browser.post(`/social/${id}/fetch`,{},csrf);
  assert.equal((await a.browser.post(`/social/${id}/fetch`,{},csrf)).status,429);
});
test('a blocked social request holds no database lock and disconnect wins before ingest',async()=> {
  const a=await fixture('Social concurrent disconnect');const id=await a.actions.socialConnect(a.session,'bluesky','alice.example.test',APP_PASSWORD);
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{entered=r;}),wait=new Promise<void>(r=>{release=r;});
  const actions=createSystemActions(t.appDb,t.systemDb,{...fake.deps,fetchFn:async(url,init)=>{
    if(url.includes('getTimeline')) {entered();await wait;}return fake.deps.fetchFn!(url,init);
  }});
  const polling=actions.socialFetch(a.session,id);
  await started;
  try {
    await t.systemDb.transaction().execute(async db=> {
      await sql`set local lock_timeout='250ms'`.execute(db);
      await sql`update source_credential set secret=null,session_tokens=null,disconnected_at=now() where id=${id}`.execute(db);
    });
  } finally {release();}
  await polling;
  assert.equal((await sql`select id from item where owner_workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length,0);
  assert.equal((await sql<{secret:null}>`select secret from source_credential where id=${id}`.execute(t.systemDb)).rows[0]!.secret,null);
});
test('Bluesky feed links from an address bar or share sheet are accepted; a malformed link is not an account error',async()=> {
  fake.resetPosts();const a=await fixture('Feed link forms');
  let page=await a.browser.get('/sources/social');const csrf=field(page,'csrf');
  await a.browser.post('/social/connect/bluesky',{identity:'alice.example.test',secret:APP_PASSWORD},csrf);
  const bsky=(await a.actions.socialList(a.session)).accounts[0]!;
  // No scheme, www., a trailing slash, a share query and a fragment all name the same feed.
  for(const input of ['bsky.app/profile/did:plc:alicefixture/feed/personal',' https://www.bsky.app/profile/alice.example.test/feed/personal/ ',
    'https://bsky.app/profile/did:plc:alicefixture/feed/personal?ref=share#top']) {
    assert.equal((await a.browser.post(`/social/${bsky.id}/add`,{input,kind:'custom'},csrf)).status,303);
    page=await a.browser.get('/sources/social');assert.doesNotMatch(page,/isn’t a feed link/,input);
  }
  const feeds=(await a.actions.socialList(a.session)).feeds.filter(f=>f.kind==='custom');
  assert.equal(feeds.length,1);assert.equal(feeds[0]!.external_id,FEED_URI);
  const sent=fake.requests.length;
  for(const input of ['https://evil.example.test/profile/did:plc:alicefixture/feed/personal','http://bsky.app/profile/did:plc:alicefixture/feed/personal',
    'https://bsky.app:444/profile/did:plc:alicefixture/feed/personal','https://bsky.app/profile/did:plc:alicefixture/lists/personal','bsky.app/profile/%E0%A4%A/feed/x','not a link']) {
    assert.equal((await a.browser.post(`/social/${bsky.id}/add`,{input,kind:'custom'},csrf)).status,303);
    page=await a.browser.get('/sources/social');assert.match(page,/isn’t a feed link/,input);
  }
  assert.equal(fake.requests.length,sent,'a malformed link contacts no server');
  const account=(await a.actions.socialList(a.session)).accounts[0]!;assert.equal(account.last_error,null);
});

test('the Mastodon form is labelled, described, and tuned for typing a server',async()=> {
  const a=await fixture('Mastodon form markup');
  const doc=new JSDOM(await a.browser.get('/sources/social')).window.document;
  const input=doc.getElementById('mastodon-server') as HTMLInputElement;
  assert.equal(doc.querySelector('label[for="mastodon-server"]')?.textContent,'Your Mastodon server');
  for(const [name,value] of Object.entries({type:'text',inputmode:'url',autocomplete:'off',spellcheck:'false',placeholder:'mastodon.social',name:'identity'})) assert.equal(input.getAttribute(name),value,name);
  assert.equal(input.getAttribute('aria-describedby'),'mastodon-server-hint');
  assert.equal(doc.getElementById('mastodon-server-hint')?.textContent,'The part after the second @ in your handle, for example mastodon.social for @alice@mastodon.social.');
});
test('every way to type a Mastodon server connects and stores only the https origin',async()=> {
  const a=await fixture('Mastodon typed forms');const csrf=field(await a.browser.get('/sources/social'),'csrf');
  for(const identity of ['social.example.test','https://social.example.test/','@alice@social.example.test','alice@social.example.test','https://social.example.test/@alice']) {
    const response=await a.browser.post('/social/connect/mastodon',{identity,secret:MASTODON_TOKEN},csrf);
    assert.equal(response.status,303,identity);
    const rows=(await sql<{server:string}>`select server from source_credential where workspace_id=${a.workspaceId} and network='mastodon' and disconnected_at is null`.execute(t.systemDb)).rows;
    assert.ok(rows.length>0&&rows.every(r=>r.server==='https://social.example.test'),`${identity}: ${rows.map(r=>r.server)}`);
  }
});
test('each Mastodon connection error comes through the real form and echoes nothing',async()=> {
  const secret='invented-typed-token-9f3c2b',body='{"error":"server said leaked-body-7d41 for token invented-typed-token-9f3c2b"}';
  const calls:string[]=[];let mode:'401'|'403'|'500'|'network'='401';
  const deps:SocialDeps={resolveFn:async host=>[{address:host.startsWith('internal.')?'10.0.0.8':'93.184.216.34',family:4}],
    fetchFn:async url=> {
      calls.push(url);
      if(mode==='network') throw new Error(`connect ECONNREFUSED internal-host-3e8a ${secret}`);
      return new Response(body,{status:Number(mode),headers:{'content-type':'application/json'}});
    }};
  const logs:string[]=[];const original={log:console.log,warn:console.warn,error:console.error};
  console.log=console.warn=console.error=(...args:unknown[])=>{logs.push(args.map(String).join(' '));};
  // A fresh reader (and so a fresh connect rate limit) for each attempt.
  const attempt=async(identity:string,expectCalls:boolean)=> {
    const a=await fixture('Mastodon connect errors',deps);
    const csrf=field(await a.browser.get('/sources/social'),'csrf'),before=calls.length;
    assert.equal((await a.browser.post('/social/connect/mastodon',{identity,secret},csrf)).status,303);
    assert.equal(calls.length>before,expectCalls,`${identity}: ${calls.length-before} requests`);
    const page=await a.browser.get('/sources/social');
    for(const leak of [secret,'leaked-body-7d41','internal-host-3e8a','ECONNREFUSED']) assert.ok(!page.includes(leak),`${identity}: page leaks ${leak}`);
    assert.equal((await a.actions.socialList(a.session)).accounts.length,0,`${identity}: nothing stored`);
    return new JSDOM(page).window.document;
  };
  const errorOf=(doc:Document,id:string)=> {
    const message=doc.getElementById(`${id}-error`);
    assert.ok(message,`${id}-error`);
    const input=doc.getElementById(id)!;
    assert.equal(input.getAttribute('aria-invalid'),'true');
    assert.ok(input.getAttribute('aria-describedby')!.split(' ').includes(`${id}-error`));
    return message!.textContent;
  };
  try {
    // Malformed: nothing is sent.
    assert.equal(errorOf(await attempt('not a server!',false),'mastodon-server'),"Enter your server's address, like mastodon.social.");
    // Addresses the SSRF guard refuses on the real request: no fetch happens.
    for(const identity of ['10.0.0.5','https://192.168.1.10','169.254.169.254','https://[::1]','http://127.0.0.1','internal.example.test']) {
      assert.equal(errorOf(await attempt(identity,false),'mastodon-server'),"We couldn't reach that server.",identity);
    }
    mode='401';
    assert.equal(errorOf(await attempt('https://social.example.test',true),'mastodon-token'),"That server didn't accept the access token. Copy “Your access token”, not the client key or client secret.");
    mode='403';
    assert.equal(errorOf(await attempt('https://social.example.test',true),'mastodon-token'),"That token can't read your account. Create the application again with read:statuses, read:lists, and read:accounts ticked, and copy its access token.");
    for(const failing of ['500','network'] as const) {
      mode=failing;
      assert.equal(errorOf(await attempt('social.example.test',true),'mastodon-server'),"We couldn't reach that server.",failing);
    }
    assert.ok(!logs.join('\n').includes(secret));
  } finally {Object.assign(console,original);}
});
