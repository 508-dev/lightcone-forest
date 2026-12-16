// M7: "Mute this topic", and topic votes and mutes that keep working after the day's digest is
// rebuilt. Invented digests and vectors on a scratch database only; no model calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { readConfig } from '../src/config.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import { ingestSource } from '../src/ingest.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { verifyLinkToken, type FeedbackAction } from '../src/links.ts';
import { MUTE_THRESHOLD, matchingMute, editionTopicId } from '../src/signals/mutes.ts';
import { unit } from '../src/signals/vectors.ts';
import type { SocialDigest, DigestTopic } from '../src/signals/types.ts';
import { signedIn, fakeModels, enrichFor } from './run-fixtures.ts';
import { field } from './ui-helpers.ts';

let t: TestDb;
let models: Awaited<ReturnType<typeof fakeModels>>;
before(async () => { t = await setupTestDb(); models = await fakeModels(); });
after(async () => { if (models) await models.close(); if (t) await teardownTestDb(t); });
const config = readConfig();

/** Invented 8-dimensional directions: a shared "social chatter" component plus a topic-specific one. */
const DIM = 8;
function vec(axis: number, own = 1, common = 0.9): number[] {
  const v = Array.from({ length: DIM }, () => 0); v[0] = common; v[axis] = own;
  return [...unit(v)!].map(x => Number(x.toFixed(6)));
}
const GARDENS = vec(1), GARDENS_AGAIN = (() => { const v = vec(1); v[2] = 0.15; return [...unit(v)!]; })(), FERRIES = vec(3);

function topic(id: string, title: string, centroid: number[]): DigestTopic {
  return { id, title, summary: `People you follow are discussing ${title.toLowerCase()}.`, networks: ['mastodon'],
    counts: { posts: 4, authors: 3, networks: 1 }, links: [], score: 1, reasons: [], centroid, trace: { input: '', output: null, rejected: {} } };
}
function digest(day: string, topics: DigestTopic[]): SocialDigest {
  return { version: 1, day, timezone: 'UTC', builtAt: `${day}T12:00:00.000Z`, embeddingModel: 'test-embedding', settings: {} as SocialDigest['settings'],
    counts: { posts: 12, eligible: 12, matched: 0, clustered: 12, clusters: topics.length, topics: topics.length, judged: 0 },
    feeds: [], posts: {}, stories: [], clusters: [], topics, leads: [], summary: null, judged: [], judgeCache: {}, usage: {} as SocialDigest['usage'], errors: [] };
}
async function storeDigest(workspace: string, day: string, topics: DigestTopic[]) {
  await sql`insert into social_digest(workspace_id,day,status,digest) values(${workspace},${day},'done',${JSON.stringify(digest(day, topics))}::jsonb)
    on conflict (workspace_id,day) do update set digest=excluded.digest,status='done',updated_at=now()`.execute(t.systemDb);
}
/** One feed story with a cached summary, so the day can be built. */
async function story(workspace: string, day: string) {
  const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
    values('rss','rss',${`mutes-${workspace}-${day}`},'personal',${workspace},${JSON.stringify({ url: `https://feed.example.test/${workspace}/${day}` })}::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id) values(${workspace},${source}) on conflict do nothing`.execute(t.systemDb);
  await ingestSource(t.systemDb, source, [{ sourcePlatform: 'rss', sourceId: `${workspace}-${day}`, type: 'article', title: `A story for ${day}`,
    url: `https://story.example.test/${day}`, published: `${day}T12:00:00.000Z`, content: 'Synthetic story text.' }]);
  const item = (await sql<{ id: string }>`select id from item where source_id=${source}`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
    values (${item},'article_summary','hash','v1','fixture','done','{"summary":"A cached synthetic summary.","one_line":"Cached."}')`.execute(t.systemDb);
}
async function build(workspace: string, day: string) {
  const result = await withSystem(t.systemDb, db => buildEditionForWorkspace(db, workspace, day, { waitMs: 0, enrichConfig: enrichFor(models.url),
    linkSecret: config.linkSecret, publicBaseUrl: config.publicBaseUrl }));
  assert.ok(result?.editionId);
  return (await sql<{ html: string; trace: { social: { muted: Array<{ title: string; mute: string; similarity: number }> } } }>`
    select html,trace from edition where id=${result.editionId}`.execute(t.systemDb)).rows[0]!;
}
const topicTitles = (html: string) => { const dom = new JSDOM(html); try {
  const heading = [...dom.window.document.querySelectorAll('h2')].find(h => h.textContent === 'Among people you follow');
  const out: string[] = []; for (let n = heading?.nextElementSibling; n && n.tagName !== 'H2'; n = n.nextElementSibling) if (n.tagName === 'H3') out.push(n.textContent!);
  return out; } finally { dom.window.close(); } };
/** The token of a topic control, found by the action it signs and the topic heading it sits under. */
function topicToken(html: string, title: string, action: FeedbackAction): string {
  const dom = new JSDOM(html); try {
    const heading = [...dom.window.document.querySelectorAll('h3')].find(h => h.textContent === title)!;
    let n = heading.nextElementSibling; while (n && !n.classList.contains('votes')) n = n.nextElementSibling;
    for (const a of n!.querySelectorAll('a')) { const token = new URL(a.href).pathname.slice(3); if (verifyLinkToken(config.linkSecret, token)?.action === action) return token; }
    throw new Error(`no ${action} link for ${title}`);
  } finally { dom.window.close(); }
}
const post = (app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> }, token: string, undo = false) =>
  app.request(`/f/${token}`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: undo ? 'undo=1' : '' });
const events = (workspace: string) => sql<{ kind: string; theme_text: string; undone: boolean }>`select kind,theme_text,undone_at is not null as undone
  from preference_event where workspace_id=${workspace} and kind like '%topic' order by created_at`.execute(t.systemDb).then(r => r.rows);

test('the threshold separates a recurring topic from an unrelated one on these invented vectors', () => {
  const sim = (a: number[], b: number[]) => matchingMute(a, [{ id: 'm', title: 'm', vec: unit(b)! }], -1)!.similarity;
  assert.ok(sim(GARDENS_AGAIN, GARDENS) >= MUTE_THRESHOLD, `recurring ${sim(GARDENS_AGAIN, GARDENS)}`);
  assert.ok(sim(FERRIES, GARDENS) < MUTE_THRESHOLD, `unrelated ${sim(FERRIES, GARDENS)}`);
  assert.equal(matchingMute([1, 0, 0], [{ id: 'm', title: 'm', vec: unit([1, 0, 0, 0])! }]), null, 'another embedding size never matches');
  assert.equal(editionTopicId('w', '2026-11-20', 'Gardens', GARDENS), editionTopicId('w', '2026-11-20', 'Gardens', GARDENS));
  assert.notEqual(editionTopicId('w', '2026-11-20', 'Gardens', GARDENS), editionTopicId('w', '2026-11-21', 'Gardens', GARDENS));
  assert.match(editionTopicId('w', 'd', 't', [1]), /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('a mute hides a similar topic the next day, leaves an unrelated one and story ranking alone; undo and unmute', async () => {
  const a = await signedIn(t, 'Mutes A', { enrich: enrichFor(models.url), jobsEnabled: false });
  await story(a.workspaceId, '2026-11-20'); await story(a.workspaceId, '2026-11-21');
  await storeDigest(a.workspaceId, '2026-11-20', [topic('c1', 'Community gardens', GARDENS), topic('c2', 'Ferry timetable', FERRIES)]);
  const first = await build(a.workspaceId, '2026-11-20');
  assert.deepEqual(topicTitles(first.html), ['Community gardens', 'Ferry timetable']);
  assert.match(first.html, />Mute this topic<\/a>/);
  const mute = topicToken(first.html, 'Community gardens', 'mute_topic');
  // The confirmation page (GET) names the topic and records nothing.
  assert.match(await (await a.app.request(`/f/${mute}`)).text(), /Mute the topic &quot;Community gardens&quot;\?/);
  assert.equal((await events(a.workspaceId)).length, 0);
  // Mute, and undo like a vote; then mute for real.
  assert.deepEqual(await (await post(a.app, mute)).json(), { state: 'saved' });
  assert.deepEqual(await (await post(a.app, mute, true)).json(), { state: 'undone' });
  assert.deepEqual((await events(a.workspaceId)).map(e => [e.kind, e.undone]), [['mute_topic', true]]);
  assert.deepEqual(await (await post(a.app, mute)).json(), { state: 'saved' });

  // The next day: the same topic in other words is hidden, the unrelated one stays, and the trace says why.
  await storeDigest(a.workspaceId, '2026-11-21', [topic('d1', 'Allotment season opens', GARDENS_AGAIN), topic('d2', 'Ferry timetable changes', FERRIES)]);
  const before = await withSystem(t.systemDb, db => buildEditionForWorkspace(db, a.workspaceId, '2026-11-21', { dryRun: true, waitMs: 0,
    enrichConfig: enrichFor(models.url), linkSecret: '', publicBaseUrl: 'http://127.0.0.1' }));
  const next = await build(a.workspaceId, '2026-11-21');
  assert.deepEqual(topicTitles(next.html), ['Ferry timetable changes']);
  assert.equal(next.trace.social.muted.length, 1);
  assert.equal(next.trace.social.muted[0]!.title, 'Allotment season opens');
  assert.equal(next.trace.social.muted[0]!.mute, 'Community gardens');
  // Mutes never touch ranking: the stories and their scores are the same with or without the mute.
  const scores = (trace: unknown) => (trace as { stories: Array<{ itemId: string; score: number }> }).stories.map(s => [s.itemId, s.score]);
  await sql`update preference_event set undone_at=now() where workspace_id=${a.workspaceId} and kind='mute_topic'`.execute(t.systemDb);
  const unmutedPreview = await withSystem(t.systemDb, db => buildEditionForWorkspace(db, a.workspaceId, '2026-11-21', { dryRun: true, waitMs: 0,
    enrichConfig: enrichFor(models.url), linkSecret: '', publicBaseUrl: 'http://127.0.0.1' }));
  assert.deepEqual(scores(unmutedPreview!.trace), scores(before!.trace));
  await sql`update preference_event set undone_at=null where id=(select id from preference_event where workspace_id=${a.workspaceId}
    and kind='mute_topic' order by created_at desc limit 1)`.execute(t.systemDb);

  // Edition settings lists the mute, and Unmute (CSRF-protected, in place) brings the topic back.
  let settings = await a.browser.get('/settings/edition');
  assert.match(settings, /<h2 id="muted-heading">Muted topics<\/h2>/);
  assert.match(settings, /Community gardens · muted /);
  const action = /action="(\/settings\/edition\/mutes\/[^"]+\/unmute)"/.exec(settings)![1]!;
  assert.match(settings, new RegExp(`<form data-swap="#main" method="post" action="${action}">`));
  assert.equal((await a.browser.post(action, {}, 'wrong')).status, 403);
  const unmuted = await a.browser.post(action, {}, field(settings, 'csrf'));
  assert.equal(unmuted.status, 303);
  settings = await a.browser.get('/settings/edition');
  assert.match(settings, /Unmuted “Community gardens”/);
  assert.match(settings, /No muted topics\./);
  assert.deepEqual(topicTitles((await build(a.workspaceId, '2026-11-21')).html), ['Allotment season opens', 'Ferry timetable changes']);
  assert.equal((await a.browser.post('/settings/edition/mutes/not-a-uuid/unmute', {}, field(settings, 'csrf'))).status, 404);
});

test('topic votes and mutes still work after the day is rebuilt with a different digest', async () => {
  const a = await signedIn(t, 'Mutes rebuild', { enrich: enrichFor(models.url), jobsEnabled: false });
  await story(a.workspaceId, '2026-11-22');
  await storeDigest(a.workspaceId, '2026-11-22', [topic('c1', 'Community gardens', GARDENS)]);
  const first = await build(a.workspaceId, '2026-11-22');
  const like = topicToken(first.html, 'Community gardens', 'like_topic');
  const mute = topicToken(first.html, 'Community gardens', 'mute_topic');
  assert.match(verifyLinkToken(config.linkSecret, like)!.target, /^[0-9a-f-]{36}$/, 'links name a stored topic, not the digest id');
  // Rebuilding the same digest adds no rows.
  await build(a.workspaceId, '2026-11-22');
  assert.equal((await sql`select id from edition_topic where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length, 1);
  // The signals step runs again: new ids, other topics. The old links still resolve to what was shown.
  await storeDigest(a.workspaceId, '2026-11-22', [topic('x9', 'Ferry timetable', FERRIES)]);
  const rebuilt = await build(a.workspaceId, '2026-11-22');
  assert.deepEqual(topicTitles(rebuilt.html), ['Ferry timetable']);
  assert.match(await (await a.app.request(`/f/${like}`)).text(), /More like &quot;Community gardens&quot;\?/);
  assert.deepEqual(await (await post(a.app, like)).json(), { state: 'saved' });
  assert.deepEqual(await (await post(a.app, mute)).json(), { state: 'saved' });
  const stored = (await sql<{ kind: string; theme_text: string; n: number }>`select kind,theme_text,cardinality(topic_embedding) as n from preference_event
    where workspace_id=${a.workspaceId} order by kind`.execute(t.systemDb)).rows;
  assert.deepEqual(stored.map(e => [e.kind, e.theme_text, e.n]), [['like_topic', 'Community gardens', DIM], ['mute_topic', 'Community gardens', DIM]]);
  // An old-style link naming a digest topic id that no longer exists still says so plainly.
  const { buildFeedbackUrl } = await import('../src/links.ts');
  const legacy = new URL(buildFeedbackUrl(config.publicBaseUrl, config.linkSecret, { workspace: a.workspaceId, user: a.userId, action: 'like_topic',
    target: 'c1', edition: '2026-11-22', exp: Math.floor(Date.now() / 1000) + 3600 })).pathname;
  assert.equal((await a.app.request(legacy, { method: 'POST', headers: { accept: 'application/json' } })).status, 410);
});

test('two different topics with the same title can each be muted and undone on their own', async () => {
  const a = await signedIn(t, 'Mutes same title', { enrich: enrichFor(models.url), jobsEnabled: false });
  await story(a.workspaceId, '2026-11-23'); await story(a.workspaceId, '2026-11-24');
  await storeDigest(a.workspaceId, '2026-11-23', [topic('c1', 'Harbour news', GARDENS)]);
  const gardens = topicToken((await build(a.workspaceId, '2026-11-23')).html, 'Harbour news', 'mute_topic');
  await storeDigest(a.workspaceId, '2026-11-24', [topic('d1', 'Harbour news', FERRIES)]);
  const ferries = topicToken((await build(a.workspaceId, '2026-11-24')).html, 'Harbour news', 'mute_topic');
  assert.deepEqual(await (await post(a.app, gardens)).json(), { state: 'saved' });
  assert.deepEqual(await (await post(a.app, gardens)).json(), { state: 'saved' });
  assert.deepEqual(await (await post(a.app, ferries)).json(), { state: 'saved' });
  const active = async () => (await sql<{ axis: number }>`select case when topic_embedding[2] > topic_embedding[4] then 1 else 3 end as axis
    from preference_event where workspace_id=${a.workspaceId} and kind='mute_topic' and undone_at is null order by axis`.execute(t.systemDb)).rows.map(r => r.axis);
  assert.deepEqual(await active(), [1, 3], 'a repeat is not recorded twice, and the second topic is not mistaken for the first');
  assert.deepEqual(await (await post(a.app, gardens, true)).json(), { state: 'undone' });
  assert.deepEqual(await active(), [3], 'undo reverses only the topic it was clicked on');
});

test('workspace isolation: stored topics, mutes and Unmute stay in their workspace', async () => {
  const a = await signedIn(t, 'Mutes iso A', { enrich: enrichFor(models.url), jobsEnabled: false });
  const b = await signedIn(t, 'Mutes iso B', { enrich: enrichFor(models.url), jobsEnabled: false });
  await story(a.workspaceId, '2026-11-23');
  await storeDigest(a.workspaceId, '2026-11-23', [topic('c1', 'Community gardens', GARDENS)]);
  const html = (await build(a.workspaceId, '2026-11-23')).html;
  const mute = topicToken(html, 'Community gardens', 'mute_topic');
  await post(a.app, mute);
  const target = verifyLinkToken(config.linkSecret, mute)!.target;
  // B can read neither A's stored topics nor A's mutes.
  assert.equal((await withUserScope(t.appDb, b.userId, b.workspaceId, db => sql`select * from edition_topic`.execute(db))).rows.length, 0);
  assert.equal((await withUserScope(t.appDb, a.userId, a.workspaceId, db => sql`select * from edition_topic`.execute(db))).rows.length, 1);
  await assert.rejects(withUserScope(t.appDb, a.userId, a.workspaceId, db => sql`insert into edition_topic(id,workspace_id,day,title,centroid)
    values(gen_random_uuid(),${a.workspaceId},'2026-11-23','x','{1}')`.execute(db)), /permission denied/);
  // A link signed for B naming A's stored topic finds nothing and records nothing.
  const { buildFeedbackUrl } = await import('../src/links.ts');
  const forged = new URL(buildFeedbackUrl(config.publicBaseUrl, config.linkSecret, { workspace: b.workspaceId, user: b.userId, action: 'mute_topic',
    target, edition: '2026-11-23', exp: Math.floor(Date.now() / 1000) + 3600 })).pathname;
  assert.equal((await post(b.app, forged.slice(3))).status, 410);
  assert.equal((await events(b.workspaceId)).length, 0);
  // B's settings don't list A's mute, and B can't unmute it.
  const settings = await b.browser.get('/settings/edition');
  assert.doesNotMatch(settings, /Community gardens/);
  const id = (await sql<{ id: string }>`select id from preference_event where workspace_id=${a.workspaceId} and kind='mute_topic'`.execute(t.systemDb)).rows[0]!.id;
  assert.equal((await b.browser.post(`/settings/edition/mutes/${id}/unmute`, {}, field(settings, 'csrf'))).status, 404);
  assert.deepEqual((await events(a.workspaceId)).map(e => [e.kind, e.undone]), [['mute_topic', false]]);
});
