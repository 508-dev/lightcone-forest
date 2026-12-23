import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XMLValidator } from 'fast-xml-parser';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn } from './run-fixtures.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import { addFeed, listFeeds } from '../src/feeds/admin.ts';
import { exportOpml, importOpml, parseOpml } from '../src/feeds/opml.ts';

let t:TestDb;
before(async()=>{t=await setupTestDb();});
after(async()=>{if(t)await teardownTestDb(t);});

const HOSTILE=`"><script>alert(1)</script> & 'quoted' <b>feed</b>\u0007`;
type Reader=Awaited<ReturnType<typeof signedIn>>;
async function subscribe(r:Reader){
  await withSystem(t.systemDb,async db=>{
    await addFeed(db,r.workspaceId,'https://tech.example.test/feed.xml',{folder:'Tech',folderOrder:0,title:'Tech daily',siteUrl:'https://tech.example.test/'});
    await addFeed(db,r.workspaceId,'https://atom.example.test/atom?page=1&sort=new',{folder:'Tech',folderOrder:0,title:HOSTILE});
    await addFeed(db,r.workspaceId,'https://loose.example.test/rss',{folderOrder:1,title:'No folder'});
    await addFeed(db,r.workspaceId,'https://space.example.test/feed',{folder:'Science / Space & "Stars"',folderOrder:2,title:'Orbit notes'});
    await addFeed(db,r.workspaceId,'https://private.example.test/feed',{folder:'Tech',folderOrder:0,title:'Personal but plain',personal:true});
    // Left out: credentials in the URL, an ended subscription, and sources that are not feeds.
    await addFeed(db,r.workspaceId,'https://secret.example.test/feed?token=abc123',{folder:'Tech',folderOrder:0,title:'Token feed'});
    await addFeed(db,r.workspaceId,'https://reader:hunter2@userinfo.example.test/feed',{folderOrder:1,title:'Userinfo feed'});
    const ended=await addFeed(db,r.workspaceId,'https://ended.example.test/feed',{folderOrder:1,title:'Ended feed'});
    await sql`update subscription set ended_at=now() where workspace_id=${r.workspaceId} and source_id=${ended}`.execute(db);
    for(const [kind,platform,key] of [['imap','email','newsletters'],['capture','reddit','reddit-captures'],['capture','bluesky','social:fixture']])
      await sql`with s as (insert into source(kind,platform,key,scope,owner_workspace_id,config) values(${kind},${platform},${key},'personal',${r.workspaceId},'{"url":"https://not-a-feed.example.test/"}') returning id)
        insert into subscription(workspace_id,source_id) select ${r.workspaceId},id from s`.execute(db);
    await sql`insert into source(kind,platform,key,scope) values('hn','hacker-news','hn:front','shared') on conflict do nothing`.execute(db);
    await sql`insert into subscription(workspace_id,source_id) select ${r.workspaceId},id from source where key='hn:front' and scope='shared'`.execute(db);
  });
}
const exported=(r:Reader,includePersonal=true)=>withUserScope(t.appDb,r.userId,r.workspaceId,db=>exportOpml(db,r.workspaceId,{includePersonal,now:new Date('2026-12-16T12:00:00Z')}));
// Folders keep their order; feeds within a folder have no order of their own (same-time subscriptions tie on ids).
const byFolder=<T extends Array<string|null>>(rows:T[])=>{
  const folders=[...new Set(rows.map(r=>r[0]))];
  return rows.map(r=>({r,k:`${String(folders.indexOf(r[0])).padStart(3,'0')}\u0000${r.slice(1).join('\u0000')}`})).sort((a,b)=>a.k<b.k?-1:a.k>b.k?1:0).map(x=>x.r);
};
const view=(feeds:Array<{url:string;title:string;folder:string|null}>)=>byFolder(feeds.map(f=>[f.folder,f.title,f.url]));

test('OPML export round-trips through the existing importer with the same feeds, titles and folders',async()=>{
  const a=await signedIn(t,'OPML export',{jobsEnabled:false});const b=await signedIn(t,'OPML import',{jobsEnabled:false});await subscribe(a);
  const {xml,feeds,skipped}=await exported(a);
  assert.equal(XMLValidator.validate(xml),true,'well-formed XML');assert.equal(feeds,5);assert.equal(skipped,2);
  const parsed=parseOpml(xml);
  const cleanHostile=HOSTILE.replace('\u0007','');
  assert.deepEqual(view(parsed),byFolder([
    ['Tech','Tech daily','https://tech.example.test/feed.xml'],
    ['Tech',cleanHostile,'https://atom.example.test/atom?page=1&sort=new'],
    ['Tech','Personal but plain','https://private.example.test/feed'],
    [null,'No folder','https://loose.example.test/rss'],
    ['Science / Space & "Stars"','Orbit notes','https://space.example.test/feed'],
  ]));
  assert.deepEqual(parsed.map(f=>[f.folder,f.folderOrder]),[['Tech',0],['Tech',0],['Tech',0],[null,1],['Science / Space & "Stars"',2]]);
  assert.equal(parsed.find(f=>f.title==='Tech daily')!.siteUrl,'https://tech.example.test/');
  assert.doesNotMatch(xml,/<script|hunter2|abc123|ended\.example|not-a-feed|hacker-news|hn:front/);
  // Import into another workspace: the same feeds in the same folders, in the same order.
  await withSystem(t.systemDb,db=>importOpml(db,b.workspaceId,xml));
  const mine=async(r:Reader)=>byFolder(await withSystem(t.systemDb,async db=>(await listFeeds(db,r.workspaceId) as Array<{title:string;folder:string|null;ended_at:Date|null}>)
    .filter(f=>!f.ended_at&&!['Token feed','Userinfo feed'].includes(f.title)).map(f=>[f.folder,f.title])));
  // Shared feeds are one source row, so the titles B sees are the rows A subscribed to.
  const expected=await mine(a);
  assert.deepEqual(await mine(b),expected);
  const again=parseOpml((await exported(b)).xml);
  assert.deepEqual(view(again),view(parsed),'exporting the import gives the same file');
});

test('workspace isolation, the Sources page button and the download',async()=>{
  const a=await signedIn(t,'OPML owner',{jobsEnabled:false});const b=await signedIn(t,'OPML other',{jobsEnabled:false});await subscribe(a);
  await withSystem(t.systemDb,db=>addFeed(db,b.workspaceId,'https://other.example.test/feed',{title:'Only mine'}));
  const theirs=await (await b.browser.request('/sources/export-opml')).text();
  assert.deepEqual(parseOpml(theirs).map(f=>f.title),['Only mine']);
  // Even through the system role, a workspace's export reads only its own subscriptions and personal sources.
  const {xml}=await withSystem(t.systemDb,db=>exportOpml(db,b.workspaceId,{includePersonal:true}));assert.doesNotMatch(xml,/Personal but plain|Tech daily/);
  const page=await a.browser.get('/sources');assert.match(page,/action="\/sources\/export-opml"/);assert.match(page,/Export OPML/);
  assert.match(page,/<input type="checkbox" name="personal" value="1"><span class="choice__title">Include my personal feeds/,'off by default');
  const response=await a.browser.request('/sources/export-opml');
  assert.equal(response.status,200);assert.match(response.headers.get('content-type')??'',/^text\/x-opml/);
  assert.match(response.headers.get('content-disposition')??'',/^attachment; filename="lightcone-forest-feeds-\d{4}-\d{2}-\d{2}\.opml"$/);
  const shared=parseOpml(await response.text());assert.equal(shared.length,4);assert.ok(!shared.some(f=>f.title==='Personal but plain'));
  const all=parseOpml(await a.browser.get('/sources/export-opml?personal=1'));assert.equal(all.length,5);assert.ok(all.some(f=>f.title==='Personal but plain'));
  const signedOut=await a.app.request(new URL('/sources/export-opml',a.browser.origin));assert.notEqual(signedOut.status,200);
});

test('personal feeds stay out unless asked; credential URLs stay out even then',async()=>{
  const a=await signedIn(t,'OPML personal',{jobsEnabled:false});await subscribe(a);
  // A personal feed whose secret sits in the path: no heuristic can see it, only the reader's personal flag.
  await withSystem(t.systemDb,db=>addFeed(db,a.workspaceId,'https://private.example.test/u/9f2c41d07be3/feed',{folderOrder:1,title:'Path secret',personal:true}));
  const plain=await exported(a,false);
  assert.deepEqual(parseOpml(plain.xml).map(f=>f.title).sort(),[HOSTILE.replace('\u0007',''),'No folder','Orbit notes','Tech daily'].sort());
  assert.equal(plain.skipped,4);assert.doesNotMatch(plain.xml,/9f2c41d07be3|private\.example/);
  const all=await exported(a,true);
  assert.ok(parseOpml(all.xml).some(f=>f.title==='Path secret'));assert.equal(all.feeds,6);assert.equal(all.skipped,2);
  assert.doesNotMatch(all.xml,/abc123|hunter2|Token feed|Userinfo feed/,'credential URLs stay out even with personal feeds');
});

test('the CLI writes the same OPML, private to the reader',async()=>{
  const a=await signedIn(t,'OPML CLI',{jobsEnabled:false});await subscribe(a);
  const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url));
  const gf=async(...args:string[])=>(await promisify(execFile)(process.execPath,[cli,'feeds','export-opml','--workspace',a.slug,...args],{env:{...process.env,LF_DB_NAME:t.name}})).stdout;
  assert.deepEqual(view(parseOpml(await gf())),view(parseOpml((await exported(a,false)).xml)));
  assert.deepEqual(view(parseOpml(await gf('--include-personal'))),view(parseOpml((await exported(a,true)).xml)));
  const dir=await mkdtemp(join(tmpdir(),'lf-opml-'));
  try {
    const path=join(dir,'feeds.opml');await writeFile(path,'old',{mode:0o644});
    assert.match(await gf('--out',path),/"feeds":4,"skipped":3/);
    assert.equal((await stat(path)).mode&0o777,0o600);assert.equal(parseOpml(await readFile(path,'utf8')).length,4);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
