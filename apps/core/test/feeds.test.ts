import { USER_AGENT } from '@lightcone-forest/schema';
import { DEFAULT_FETCH_INFO_URL } from '../src/instance/fetch-policy.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { parseFeed } from '../src/feeds/parse.ts';
import { pollSource, feedErrorWords } from '../src/feeds/poll.ts';
import { fetchGuardedRaw, type SsrfDeps } from '../src/enrich/ssrf.ts';
import type { FeedConfig } from '../src/feeds/detect.ts';
import { acquireSharedHost, noteHostResponse } from '../src/enrich/host-limit.ts';
const rss = '<rss version="2.0"><channel><title>Test</title><item><guid>001</guid><title>Title</title><link>https://example.com/story</link><description><![CDATA[<p>Hello &amp; world</p><script>bad()</script>]]></description></item></channel></rss>';
let t: TestDb; let server: Server; let port: number;
let status = 200; let seenHeaders: Record<string, string | string[] | undefined>; let location = 'http://127.0.0.1/private';
before(async () => {
  t = await setupTestDb();
  server = createServer((req, res) => { seenHeaders = req.headers; res.writeHead(status, {etag:'"v1"', 'last-modified':'Thu, 10 Dec 2026 00:00:00 GMT', 'retry-after':'120', location}); res.end(status === 200 ? rss : undefined); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as {port: number}).port;
});
after(async () => { await new Promise<void>((r) => server.close(() => r())); await teardownTestDb(t); });
const deps: SsrfDeps = {
  resolveFn: async () => [{address:'93.184.216.34',family:4}],
  // Only the test transport routes the already-checked public name to our fixture.
  fetchFn: async (_url, init) => fetch(`http://127.0.0.1:${port}/`, init),
};

test('RSS2, RDF RSS1, Atom and JSON Feed preserve IDs, HTML and sanitized text', () => {
  const xmls = [rss,
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><channel><title>Test</title></channel><item><title>T</title><link>https://example.com/a</link><description>Hello</description></item></rdf:RDF>',
    '<feed xmlns="http://www.w3.org/2005/Atom"><title>Test</title><entry><id>001</id><title>T</title><link href="https://example.com/a"/><content type="html">&lt;p&gt;Hello&lt;/p&gt;</content></entry></feed>',
    JSON.stringify({version:'https://jsonfeed.org/version/1.1',title:'Test',items:[{id:'001',title:'T',content_html:'<p>Hello</p>'}]})];
  for (const body of xmls) { const feed = parseFeed(body, 'https://example.com/feed'); assert.equal(feed.items.length, 1); assert.match(feed.items[0]!.content!, /Hello/); }
  const item = parseFeed(rss,'https://example.com/').items[0]!;
  assert.equal(item.sourceId,'001'); assert.match(item.contentHtml!, /<p>/); assert.doesNotMatch(item.content!, /bad/);
  assert.throws(() => parseFeed('<!DOCTYPE rss [<!ENTITY x "hi">]><rss/>','https://example.com'), /entities/);
});

test('plain DOCTYPE parses; entities, internal subsets and duplicates are rejected', () => {
  const rss091 = '<!DOCTYPE rss PUBLIC "-//Netscape Communications//DTD RSS 0.91//EN" "http://my.netscape.com/publish/formats/rss-0.91.dtd"><rss version="0.91"><channel><title>Test</title><link>https://example.com/</link><item><guid>091</guid><title>Story</title><link>https://example.com/story</link><description>Hello</description></item></channel></rss>';
  const feed = parseFeed(rss091, 'https://example.com/');
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0]!.sourceId, '091');

  // An HTML-style DOCTYPE on a non-feed still fails cleanly as "not a feed".
  assert.throws(() => parseFeed('<!DOCTYPE html><html><head><title>x</title></head><body>y</body></html>', 'https://example.com/'), /unsupported XML feed/);

  // An internal subset, even one with no entity, is rejected.
  assert.throws(() => parseFeed('<!DOCTYPE rss [<!ELEMENT item (#PCDATA)>]><rss/>', 'https://example.com/'), /document types/);

  // A "billion laughs" document is rejected.
  assert.throws(() => parseFeed('<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]><lolz>&lol2;</lolz>', 'https://example.com/'), /entities/);

  // An ENTITY declaration with no DOCTYPE is rejected.
  assert.throws(() => parseFeed('<!ENTITY x "hi"><rss/>', 'https://example.com/'), /entities/);

  // Mixed case and newlines inside the declaration are tolerated.
  const mixed = '<!doctype\n  rss\n  PUBLIC\n  "-//Netscape Communications//DTD RSS 0.91//EN"\n  "http://my.netscape.com/publish/formats/rss-0.91.dtd"\n><rss version="0.91"><channel><title>Test</title></channel></rss>';
  assert.equal(parseFeed(mixed, 'https://example.com/').items.length, 0);

  // Two DOCTYPEs are rejected.
  assert.throws(() => parseFeed('<!DOCTYPE rss><!DOCTYPE rss><rss/>', 'https://example.com/'), /document types/);
});

test('conditional GET, idempotent polls, 304, 429, 410 and ten failures', async () => {
  const initial: FeedConfig = {url:'https://example.com/feed',title:'Test',consecutiveErrors:0};
  const r = await sql<{id:string}>`insert into source(kind,platform,key,scope,config) values ('rss','rss','test','shared',${JSON.stringify(initial)}) returning id`.execute(t.systemDb);
  const id = r.rows[0]!.id;
  async function poll(code: number, now = Date.now() + 86400_000) {
    status = code;
    const row = (await sql<{id:string;config:FeedConfig}>`select id,config from source where id=${id}`.execute(t.systemDb)).rows[0]!;
    return pollSource(t.systemDb,row,deps,now);
  }
  assert.equal((await poll(200)).accepted,1);
  assert.equal((await poll(200,Date.now()+172800_000)).updated,1);
  assert.equal(seenHeaders['if-none-match'],'"v1"');
  assert.equal(seenHeaders['user-agent'],`${USER_AGENT} (+${DEFAULT_FETCH_INFO_URL})`);
  assert.equal((await poll(304,Date.now()+259200_000)).status,304);
  const now = Date.now()+345600_000;
  // The feed clock below is simulated; host backoff uses wall time. Give this
  // 429 its own fixture hostname so later scenarios do not pretend the host's
  // real Retry-After interval has elapsed.
  await sql`update source set config=jsonb_set(config,'{url}',${JSON.stringify('https://rate-limit.example/feed')}::jsonb) where id=${id}`.execute(t.systemDb);
  assert.equal((await poll(429,now)).status,429);
  const config = (await sql<{config:FeedConfig}>`select config from source where id=${id}`.execute(t.systemDb)).rows[0]!.config;
  assert.equal(Date.parse(config.nextPollAt!), now+120000);
  assert.equal((await poll(200,now+1000)).skipped,true);
  await sql`update source set config=jsonb_set(config,'{url}',${JSON.stringify(initial.url)}::jsonb) where id=${id}`.execute(t.systemDb);
  assert.equal((await poll(410,now+180000)).status,410);
  assert.equal((await poll(200,now+86400_000)).skipped,true);
  assert.equal((await sql`select * from item where source_id=${id}`.execute(t.systemDb)).rows.length,1);
  await sql`update source set config=${JSON.stringify(initial)} where id=${id}`.execute(t.systemDb);
  for(let i=0;i<10;i++) await poll(500,now+(i+1)*172800_000);
  assert.equal((await poll(200,now+30*172800_000)).skipped,true);
});

test('a paused host defers a feed immediately without counting a failure', {timeout:5000}, async () => {
  const now = Date.now();
  noteHostResponse('paused-feed.example', 429, '3600', now);
  const config:FeedConfig = {url:'https://paused-feed.example/feed',title:'Paused',consecutiveErrors:4};
  const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,config)
    values ('rss','rss','paused-feed-test','shared',${JSON.stringify(config)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
  let sent = false;
  const started = Date.now();
  const result = await pollSource(t.systemDb, {...source, config}, {resolveFn:deps.resolveFn,fetchFn:async()=>{sent=true;return new Response(rss);}}, now);
  assert.equal(result.skipped, true);
  assert.equal(sent, false);
  assert.ok(Date.now() - started < 1000);
  const saved = (await sql<{config:FeedConfig}>`select config from source where id=${source.id}`.execute(t.systemDb)).rows[0]!.config;
  assert.equal(saved.consecutiveErrors, 4);
  assert.equal(saved.lastError, undefined);
  assert.equal(saved.lastPollAt, undefined);
  assert.equal(saved.deferredReason, 'host temporarily paused');
  assert.deepEqual(result.deferred, { reason: 'host temporarily paused', until: saved.nextPollAt });
  const { feedHealth } = await import('../src/server/ui/sources.ts');
  assert.match(feedHealth(saved, 'UTC').value, /Deferred.*host temporarily paused.*Next try/);
  assert.equal(Date.parse(saved.nextPollAt!), now + 3_600_000);
});

test('a feed queued behind a slow holder defers as busy without counting a failure', {timeout:5000}, async () => {
  const now = Date.now();
  const release = await acquireSharedHost('busy-feed.example', new AbortController().signal);
  const config:FeedConfig = {url:'https://busy-feed.example/feed',title:'Busy',consecutiveErrors:4,lastPollAt:'2026-12-10T00:00:00.000Z'};
  const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,config)
    values ('rss','rss','busy-feed-test','shared',${JSON.stringify(config)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
  let sent = false;
  try {
    const result = await pollSource(t.systemDb, {...source, config}, {resolveFn:deps.resolveFn,timeoutMs:40,
      fetchFn:async()=>{sent=true;return new Response(rss);}}, now);
    assert.equal(result.skipped, true);
    assert.equal(result.error, undefined);
    assert.equal(result.deferred?.reason, 'host is busy');
    assert.equal(sent, false);
    const saved = (await sql<{config:FeedConfig}>`select config from source where id=${source.id}`.execute(t.systemDb)).rows[0]!.config;
    assert.equal(saved.consecutiveErrors, 4);
    assert.equal(saved.lastError, undefined);
    assert.equal(saved.lastPollAt, config.lastPollAt);
    assert.equal(saved.deferredReason, 'host is busy');
    assert.equal(result.deferred?.until, saved.nextPollAt);
    const until = Date.parse(saved.nextPollAt!);
    assert.ok(until > now && until <= now + 6000);
  } finally { release(); }
});

test('local fixture redirects are rechecked, capped; private literals refused', async () => {
  status=302;
  await assert.rejects(fetchGuardedRaw('https://example.com/',deps), /blocked/);
  location='https://example.com/again';
  await assert.rejects(fetchGuardedRaw('https://example.com/',deps), /too many/);
  await assert.rejects(fetchGuardedRaw('http://127.0.0.1/',deps), /blocked/);
  status=200;
});

test('poll concurrency stays at four globally and one per host, including redirects', async () => {
  const { pollFeeds } = await import('../src/feeds/poll.ts');
  const { addFeed } = await import('../src/feeds/admin.ts');
  const { createWorkspaceUser } = await import('./helpers.ts');
  const workspace = await createWorkspaceUser(t.systemDb, 'Concurrency', 'reader');
  for (let i=0;i<8;i++) await addFeed(t.systemDb,workspace.workspaceId,`https://host${i%6}.example.test/${i}`);
  const active = new Map<string,number>(); let total=0; let peak=0; let hostPeak=0;
  const result = await pollFeeds(t.systemDb,{workspaceId:workspace.workspaceId},{
    resolveFn:deps.resolveFn,
    fetchFn:async (url,init)=>{
      const parsed=new URL(url); const host=parsed.hostname;
      active.set(host,(active.get(host)??0)+1);total++;
      peak=Math.max(peak,total);hostPeak=Math.max(hostPeak,active.get(host)!);
      await new Promise(r=>setTimeout(r,15));
      total--;active.set(host,active.get(host)!-1);
      assert.equal(init?.redirect,'manual');
      return host==='destination.example.test' ? new Response(rss) :
        new Response(null,{status:302,headers:{location:`https://destination.example.test${parsed.pathname}`}});
    },
  });
  assert.equal(result.length,8);assert.ok(result.every(r=>r.accepted===1));
  assert.equal(hostPeak,1);assert.ok(peak<=4);assert.ok(peak>1);
});

test('guard enforces size and DNS deadlines and strips credentials across origins', async () => {
  await assert.rejects(fetchGuardedRaw('https://example.com/',{...deps,
    fetchFn:async()=>new Response('x'.repeat(5*1024*1024+1))}),/body exceeds/);
  await assert.rejects(fetchGuardedRaw('https://example.com/',{
    timeoutMs:10,resolveFn:async()=>{await new Promise(r=>setTimeout(r,50));return [{address:'8.8.8.8',family:4}];},
    fetchFn:async()=>{throw new Error('must not fetch after DNS deadline');},
  }),/timeout/i);
  let calls=0;
  await fetchGuardedRaw('https://user:password@example.com/',{...deps,headers:{Cookie:'secret','If-None-Match':'private-tag'},
    fetchFn:async(url,init)=>{
      const headers=new Headers(init?.headers);calls++;
      if(calls===1){assert.ok(headers.has('authorization'));return new Response(null,{status:302,headers:{location:'https://other.example.test/'}});}
      assert.equal(new URL(url).username,'');
      for(const key of ['authorization','cookie','if-none-match']) assert.equal(headers.has(key),false);
      return new Response(rss);
    },
  });
  assert.equal(calls,2);
});


test('HTTP 200 parse failures remain failures without misreporting an HTTP error',async()=>{
 const config={url:'https://invalid.example.test/rss',title:'Invalid fixture',consecutiveErrors:0};
 const row=(await sql<{id:string}>`insert into source(kind,platform,key,scope,config) values ('rss','rss','invalid-body','shared',${JSON.stringify(config)}) returning id`.execute(t.systemDb)).rows[0]!;
 const result=await pollSource(t.systemDb,{...row,config},{...deps,fetchFn:async()=>new Response('<html>not a feed</html>')});
 assert.equal(result.status,200);assert.equal(result.error,'not a feed');assert.equal(result.accepted,0);
});

test('feed errors are recorded in plain words, with no exception text, plus last success and the next retry',async()=>{
  const secret='https://feeds.example.test/private?token=invented-secret-value';
  const config:FeedConfig={url:secret,title:'Health fixture',consecutiveErrors:0};
  const row=(await sql<{id:string}>`insert into source(kind,platform,key,scope,config) values ('rss','rss','health','shared',${JSON.stringify(config)}) returning id`.execute(t.systemDb)).rows[0]!;
  const stored=async()=>(await sql<{config:FeedConfig}>`select config from source where id=${row.id}`.execute(t.systemDb)).rows[0]!.config;
  const at=Date.parse('2026-12-01T00:00:00Z');
  await pollSource(t.systemDb,{...row,config},{...deps,fetchFn:async()=>new Response(rss)},at);
  let saved=await stored();
  assert.equal(saved.lastSuccessAt,new Date(at).toISOString());assert.equal(saved.consecutiveErrors,0);assert.equal(saved.lastError,undefined);
  const refused=Object.assign(new TypeError(`fetch failed for ${secret}`),{cause:Object.assign(new Error(`connect ECONNREFUSED ${secret}`),{code:'ECONNREFUSED'})});
  const result=await pollSource(t.systemDb,{...row,config:saved},{...deps,fetchFn:async()=>{throw refused;}},at+3600_000);
  assert.equal(result.error,'refused');
  saved=await stored();
  assert.equal(saved.lastError,'refused');assert.equal(saved.consecutiveErrors,1);
  assert.equal(saved.lastSuccessAt,new Date(at).toISOString(),'last success is kept');
  assert.equal(saved.lastErrorAt,new Date(at+3600_000).toISOString());
  assert.ok(Date.parse(saved.nextPollAt!)>at+3600_000,'a next retry');
  assert.doesNotMatch(JSON.stringify({...saved,url:''}),/invented-secret-value|ECONNREFUSED|fetch failed for/);
  await pollSource(t.systemDb,{...row,config:{...saved,nextPollAt:undefined}},{...deps,fetchFn:async()=>new Response('gone',{status:410})},at+7200_000);
  saved=await stored();
  assert.equal(saved.lastError,'gone (410)');assert.equal(saved.dead,true);assert.equal(saved.consecutiveErrors,2);
});

test('feedErrorWords maps statuses and error classes, never messages',()=>{
  const timeout=Object.assign(new Error('The operation was aborted due to timeout https://x.example.test/?k=secret'),{name:'TimeoutError'});
  assert.equal(feedErrorWords(null,timeout),'timed out');
  assert.equal(feedErrorWords(null,Object.assign(new TypeError('fetch failed'),{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}})),'timed out');
  assert.equal(feedErrorWords(null,Object.assign(new TypeError('fetch failed'),{cause:{code:'ENOTFOUND'}})),'address not found');
  assert.equal(feedErrorWords(null,Object.assign(new TypeError('fetch failed'),{cause:{code:'CERT_HAS_EXPIRED'}})),'certificate problem');
  assert.equal(feedErrorWords(null,new Error('https://x.example.test/?k=secret')),'fetch failed');
  assert.equal(feedErrorWords(404,null),'not found (404)');assert.equal(feedErrorWords(503,null),'server error (503)');
  assert.equal(feedErrorWords(403,null),'access denied (403)');assert.equal(feedErrorWords(429,null),'rate limited (429)');
  assert.equal(feedErrorWords(200,new Error('x'),'parse'),'not a feed');
  const cyclic:{name:string;cause?:unknown}={name:'Error'};cyclic.cause=cyclic;
  assert.equal(feedErrorWords(null,cyclic),'fetch failed');
});
