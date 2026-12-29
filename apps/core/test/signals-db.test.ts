// v6 social signals through the database: the pipeline end to end with fakes, failure paths, the preview,
// workspace isolation, the settings fieldset and topic feedback. Invented data on a scratch database only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { readConfig } from '../src/config.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { ingestSource } from '../src/ingest.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { withUserScope } from '../src/db/scope.ts';
import { getSetting, setSetting } from '../src/edition/settings.ts';
import { buildEditionForWorkspace, loadSocialDigest } from '../src/edition/build.ts';
import { ledgerOf } from '../src/server/ui/edition-why.ts';
import { whyContextOf } from '../src/server/ui/editions.ts';
import { buildFeedbackUrl, verifyLinkToken } from '../src/links.ts';
import { runSignals } from '../src/signals/step.ts';
import { createPlan, assignPlan } from '../src/quotas.ts';
import type { SocialDigest } from '../src/signals/types.ts';
import { deadUrl, enrichFor, signedIn } from './run-fixtures.ts';
import { formValues } from './ui-helpers.ts';
import { chatCalls, fakeSignalServer, socialFeed, storePosts, type FakeServer } from './signals-fixtures.ts';

/** Text that must never be stored or shown: the followers-only, content-warned and logged-out-only posts, and the rejected summary sentence. */
const NON_PUBLIC = /Between us|crowd crush|coin flip|\b4000\b|Twitter/;

const DAY = '2026-11-20';
const SEEN = '2026-11-20T12:00:00.000Z';
let t: TestDb, models: FakeServer;
before(async () => { t = await setupTestDb(); models = await fakeSignalServer(); });
after(async () => { await models?.close(); if (t) await teardownTestDb(t); });

const network = { resolveFn: async () => [{ address: '93.184.216.34', family: 4 }], fetchFn: async () => { throw new Error('Invented article timeout'); } };
async function waitRun(id: string) {
  for (let i = 0; i < 600; i++) {
    const r = (await sql<{ status: string }>`select status from pipeline_run where id=${id}`.execute(t.systemDb)).rows[0]!;
    if (!['queued', 'running', 'cancelling'].includes(r.status)) return r.status;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Run did not finish');
}
async function runSteps(ws: { workspaceId: string; userId: string }, steps: Parameters<typeof requestRun>[4], modelUrl: string) {
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), { enrich: enrichFor(modelUrl), network }));
  try {
    const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, DAY, steps);
    const status = await waitRun(run.id);
    const rows = (await sql<{ name: string; status: string; message: string; counts: Record<string, number> }>`select name,status,message,counts
      from pipeline_step where run_id=${run.id}`.execute(t.systemDb)).rows;
    return { status, steps: Object.fromEntries(rows.map(r => [r.name, r])) };
  } finally { await jobs.stop(); }
}
async function latestEdition(workspaceId: string) {
  return (await sql<{ html: string; trace: { social?: Record<string, unknown> | null; stories: Array<{ title: string; social?: { matches: Array<{ method: string; text: string | null }> } | null }> } }>`
    select html,trace from edition where workspace_id=${workspaceId} order by updated_at desc limit 1`.execute(t.systemDb)).rows[0]!;
}

/** A workspace with an invented feed of stories and invented Bluesky and Mastodon posts about them. */
async function seed(name: string) {
  const a = await signedIn(t, name, { enrich: enrichFor(models.url), jobsEnabled: false });
  const feed = await addFeed(t.systemDb, a.workspaceId, `https://news.example.test/${a.slug}/rss`, { folder: 'Science', title: 'Invented Feed' });
  // Distinct publish times fix the order within the section: comet, bakery, then volcano, whose social
  // boost (at most scoring.social = 0.1) can't close a one-third percentile gap.
  const body = (topic: string) => `${topic} ${'An invented paragraph of story text for readers. '.repeat(160)}`;
  await ingestSource(t.systemDb, feed, [
    { sourcePlatform: 'rss', sourceId: 'volcano', type: 'article', title: 'Volcano forecast revised for the northern islands', url: 'https://news.example.test/volcano', published: '2026-11-20T08:00:00.000Z', content: body('Volcano') },
    { sourcePlatform: 'rss', sourceId: 'comet', type: 'article', title: 'Comet passes close to the moon', url: 'https://news.example.test/comet', published: '2026-11-20T10:00:00.000Z', content: body('Comet') },
    { sourcePlatform: 'rss', sourceId: 'bakery', type: 'article', title: 'Bakery opens a second branch downtown', url: 'https://news.example.test/bakery', published: '2026-11-20T09:00:00.000Z', content: body('Bakery') },
  ]);
  const bsky = await socialFeed(t, a, 'bluesky', 'following', 'Following');
  const masto = await socialFeed(t, a, 'mastodon', 'home', 'Home');
  await storePosts(t, bsky, [
    { key: 'v1', author: 'ana', text: 'Honestly the volcano forecast revision looks rushed to me', links: ['https://news.example.test/volcano?utm_source=invented'], likes: 5 },
    { key: 'v2', author: 'ben', text: 'Reading about the volcano forecast for the islands tonight', links: ['https://news.example.test/volcano'] },
    // The author asked not to be shown to logged-out viewers: it counts, but is never quoted or linked.
    { key: 'v3', author: 'nia', text: 'Unlisted thought: the volcano forecast revision is a coin flip', links: ['https://news.example.test/volcano'], labels: ['!no-unauthenticated'] },
    ...['ana', 'cy', 'dee', 'eli'].map((author, i) => ({ key: `h${i}`, author, text: `Harbor lantern festival photos are everywhere tonight, set ${i} is lovely` })),
    ...Array.from({ length: 12 }, (_, i) => ({ key: `z${i}`, author: `zed${i}`, text: `Invented chatter number ${i} about breakfast plans and the weather` })),
  ], SEEN);
  await storePosts(t, masto, [
    { key: 'm1', author: 'fay', network: 'mastodon', text: 'Volcano forecast thread from the observatory people is worth reading', links: ['https://news.example.test/volcano'] },
    { key: 'm2', author: 'gus', network: 'mastodon', text: 'Between us the volcano forecast team is in real trouble', links: ['https://news.example.test/volcano'], visibility: 'private' },
    { key: 'm3', author: 'hal', network: 'mastodon', text: 'Harbor lantern festival crowd crush near the pier tonight, be careful', spoiler: 'Invented warning' },
  ], SEEN);
  return { ...a, bsky, masto };
}
let main: Awaited<ReturnType<typeof seed>>;

test('end to end: enrich, signals and build with fakes put social signals in the edition', async () => {
  main = await seed('Signals end to end');
  const before = chatCalls(models);
  const run = await runSteps(main, ['enrich', 'signals', 'build'], models.url);
  assert.equal(run.status, 'done');
  assert.equal(run.steps.signals!.status, 'done', run.steps.signals!.message);
  assert.ok(run.steps.signals!.counts.matched >= 4);
  assert.equal(run.steps.signals!.counts.topics, 1);
  assert.ok(chatCalls(models) > before);

  const row = (await sql<{ status: string; digest: SocialDigest }>`select status,digest from social_digest where workspace_id=${main.workspaceId} and day=${DAY}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.status, 'done');
  const volcano = row.digest.stories.find(s => s.title.startsWith('Volcano'))!;
  assert.equal(volcano.authors, 5);
  assert.deepEqual(volcano.networks.sort(), ['bluesky', 'mastodon']);
  assert.ok(volcano.matches.every(m => m.method === 'link'));
  assert.equal(row.digest.posts[volcano.matches.find(m => row.digest.posts[m.post]!.handle.startsWith('gus'))!.post]!.text, null);

  const edition = await latestEdition(main.workspaceId);
  const html = edition.html;
  // The summary comes first, right after the meta line; the unsupported sentence was dropped.
  assert.match(html, /<p class="edition__stats">\d+ stories · about \d+ minutes?<\/p>\n<section class="opening"[^>]*>[\s\S]*<p class="opening__text"[^>]*>The volcano forecast drew skeptical reactions from people you follow on Bluesky\. People you follow shared harbor lantern festival photos\.<\/p>/);
  // The lead's reactions, with a verified quote linked to its post.
  assert.match(html, /<h5>Bluesky<\/h5><p dir="auto">People you follow on Bluesky were skeptical of the volcano forecast\.<\/p><blockquote class="rquote"><p dir="auto">“Honestly the volcano forecast revision”<\/p><footer>— <a rel="noopener noreferrer" href="https:\/\/social\.example\.test\/ana\/v1">@ana\.example\.test<\/a><\/footer>/);
  // Among people you follow: the topic, code-supplied counts, public posts only.
  assert.match(html, /<h2 id="among-h" class="section-title"><span>Among people you follow<\/span>[\s\S]*<h3 dir="auto">Harbor lantern festival<\/h3>/);
  assert.match(html, /5 people you follow · 5 posts · Bluesky, Mastodon/);
  // Three of the four public festival posts, one per person (which three depends on engagement ties).
  assert.equal([...html.matchAll(/<li><span class="handle"><a rel="noopener noreferrer" href="https:\/\/social\.example\.test\/(?:ana|cy|dee|eli)\/h\d"/g)].length, 3);
  assert.doesNotMatch(html, NON_PUBLIC);
  assert.doesNotMatch(html, /hal\.example\.test|gus\.example\.test|nia\.example\.test/);
  assert.ok(html.indexOf('id="among"') > html.indexOf('<h4>Reactions</h4>'));

  // The trace keeps what the digest decided, and still no non-public text.
  assert.ok(edition.trace.social);
  const story = edition.trace.stories.find(s => s.title.startsWith('Volcano'))!;
  assert.equal(story.social!.matches.length, 5);
  // The model quoted every non-public post and wrote a rejected sentence; none of that text was stored.
  assert.doesNotMatch(JSON.stringify(edition.trace), NON_PUBLIC);
  assert.doesNotMatch(JSON.stringify(row.digest), NON_PUBLIC);
  // The fake answers for Bluesky only: the logged-out-only Bluesky post is refused as not public, the
  // Mastodon followers-only post as not one of that network's posts, and Mastodon gets no reaction.
  assert.deepEqual(volcano.reactionTrace!.rejected, { 'quote-not-public': 1, 'quote-unknown-post': 1, 'no-reaction-returned': 1 });
  assert.equal(row.digest.summary!.trace!.rejected['sentence-rejected'], 1);
  assert.equal(row.digest.topics[0]!.trace.rejected['summary-extra-sentences'], 1);
  assert.equal(row.digest.posts[volcano.matches.find(m => row.digest.posts[m.post]!.handle.startsWith('nia'))!.post]!.url, null);
  const usage = (await sql<{ feature: string }>`select distinct feature from llm_usage where workspace_id=${main.workspaceId} and feature like 'social_%'`.execute(t.systemDb)).rows;
  assert.deepEqual(usage.map(u => u.feature).sort(), ['social_reaction', 'social_summary', 'social_topic']);

  // The editions page shows the social trace.
  const id = (await sql<{ id: string }>`select id from edition where workspace_id=${main.workspaceId}`.execute(t.systemDb)).rows[0]!.id;
  const page = await main.browser.get(`/editions/${id}`);
  assert.match(page, /<h2>Social signals<\/h2>/);
  assert.match(page, /link 1\.00<\/span> · Bluesky @ana\.example\.test: Honestly the volcano/);
  assert.match(page, /discussed by 5 people you follow/);
  assert.match(page, /<dt>Social<\/dt><dd>[^<]*<\/dd><dd class="val">\+0\.100<\/dd>/);
  assert.match(page, /Mastodon @gus\.example\.test: \(not public; not shown\)/);
  assert.doesNotMatch(page, NON_PUBLIC);
  assert.match(page, /Summary as built/);
});

test('changing Social to More doubles its ledger row in a newly built edition', async () => {
  const path = '/settings/edition';
  let values = formValues(await main.browser.get(path), path);
  assert.equal(values['preset:scoring.social'], 'normal');
  values['preset:scoring.social'] = 'more';
  await main.browser.post(path, values, values.csrf!);
  assert.equal(await getSetting(t.systemDb, main.workspaceId, 'scoring.social'), 0.2);
  const config = readConfig();
  try {
    const built = await buildEditionForWorkspace(t.systemDb, main.workspaceId, DAY, {
      waitMs: 0, enrichConfig: enrichFor(models.url), linkSecret: config.linkSecret, publicBaseUrl: config.publicBaseUrl,
    });
    assert.ok(built?.editionId);
    const row = (await sql<{ trace: { stories: Array<{ title: string; features: { social: number } }> } }>`
      select trace from edition where id=${built.editionId}`.execute(t.systemDb)).rows[0]!;
    const volcano = row.trace.stories.find(s => s.title.startsWith('Volcano'))!;
    const ledger = ledgerOf(volcano as never, whyContextOf(row.trace))!;
    const social = ledger.find(r => r.name === 'Social')!;
    assert.equal(social.value, '+0.200');
    assert.ok(Math.abs(social.raw - volcano.features.social * 0.2) < 1e-9);
    const total = ledger.find(r => r.total)!;
    assert.equal(ledger.filter(r => !r.total).reduce((n, r) => n + r.raw, 0).toFixed(3), total.value);
  } finally {
    await setSetting(t.systemDb, main.workspaceId, 'scoring.social', 0.1);
  }
});

test('topic feedback stores the topic and its centroid, and undo works', async () => {
  const html = (await latestEdition(main.workspaceId)).html;
  const config = readConfig();
  const tokens = [...html.matchAll(/\/f\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)/g)].map(m => m[1]!);
  const like = tokens.find(token => verifyLinkToken(config.linkSecret, token)?.action === 'like_topic')!;
  assert.ok(like);
  assert.match(await (await main.app.request(`/f/${like}`)).text(), /More like “Harbor lantern festival”\?/);
  const post = (undo: boolean) => main.app.request(`/f/${like}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: undo ? 'undo=1' : '' });
  assert.match(await (await post(false)).text(), /Saved/);
  const events = async () => (await sql<{ kind: string; theme_text: string; n: number; undone: boolean }>`select kind,theme_text,cardinality(topic_embedding) as n,
    undone_at is not null as undone from preference_event where workspace_id=${main.workspaceId} and kind like '%topic'`.execute(t.systemDb)).rows;
  assert.deepEqual((await events()).map(e => [e.kind, e.theme_text, e.n > 0, e.undone]), [['like_topic', 'Harbor lantern festival', true, false]]);
  assert.match(await (await post(true)).text(), /Undone/);
  assert.equal((await events())[0]!.undone, true);
});

test('the preview makes no model calls, and network toggles apply to an existing digest', async () => {
  const requests = models.requests.length;
  const values = formValues(await main.browser.get('/settings/edition'), '/settings/edition/preview');
  await main.browser.post('/settings/edition/preview', { ...values, day: DAY }, main.csrf);
  const page = await main.browser.get('/settings/edition');
  assert.match(page, /The volcano forecast drew skeptical reactions/);
  assert.match(page, /<h4>Reactions<\/h4>/);
  assert.equal(models.requests.length, requests, 'no model or embedding calls');
  await setSetting(t.systemDb, main.workspaceId, 'social.bluesky', false);
  const opts = { dryRun: true, waitMs: 0, linkSecret: '', publicBaseUrl: 'http://127.0.0.1', enrichConfig: enrichFor(models.url) };
  const preview = async () => { const built = await buildEditionForWorkspace(t.systemDb, main.workspaceId, DAY, opts); assert.ok(built?.html); return built.html; };
  const summaryOf = (html: string) => /<p class="opening__text"[^>]*>([^<]*)<\/p>/.exec(html)?.[1] ?? null;
  const off = await preview();
  assert.doesNotMatch(off, /<h4>Reactions<\/h4>/);
  assert.doesNotMatch(off, /bsky|ana\.example\.test|cy\.example\.test/);
  // The summary is checked again against the rendered edition: the sentence naming Bluesky goes.
  assert.equal(summaryOf(off), 'People you follow shared harbor lantern festival photos.');
  // The topic shows only what's left on Mastodon.
  assert.match(off, /1 person you follow · 1 post · Mastodon/);
  await setSetting(t.systemDb, main.workspaceId, 'social.bluesky', true);
  await setSetting(t.systemDb, main.workspaceId, 'edition.summary', false);
  const noSummary = await preview();
  assert.doesNotMatch(noSummary, /drew skeptical reactions/);
  assert.match(noSummary, /<h4>Reactions<\/h4>/);
  await setSetting(t.systemDb, main.workspaceId, 'edition.summary', true);
  // The volcano story no longer leads (one lead only): the sentence about it goes, and the trace says why.
  await setSetting(t.systemDb, main.workspaceId, 'edition.max_leads', 1);
  const oneLead = await buildEditionForWorkspace(t.systemDb, main.workspaceId, DAY, opts);
  assert.deepEqual([...oneLead!.html!.matchAll(/<h3 class="story__title"[^>]*>([^<]+)<\/h3>/g)].map(m => m[1]), ['Comet passes close to the moon']);
  assert.equal(summaryOf(oneLead!.html!), 'People you follow shared harbor lantern festival photos.');
  const check = (oneLead!.trace as { social: { summaryCheck: { fallback: boolean; sentences: Array<{ ok: boolean; reasons?: string[] }> } } }).social.summaryCheck;
  assert.equal(check.fallback, false);
  assert.deepEqual(check.sentences.map(x => x.ok), [false, true]);
  assert.ok(check.sentences[0]!.reasons!.includes('not-about-digest'));
  await setSetting(t.systemDb, main.workspaceId, 'edition.max_leads', 6);
  assert.equal(models.requests.length, requests);
});

test('a failed or skipped signals step still builds an edition, without social signals', async () => {
  const dead = await deadUrl();
  const run = await runSteps(main, ['signals', 'build'], dead);
  assert.equal(run.status, 'done');
  assert.equal(run.steps.signals!.status, 'failed');
  assert.match(run.steps.signals!.message, /built without social signals/);
  assert.equal(run.steps.build!.status, 'done');
  const row = (await sql<{ status: string }>`select status from social_digest where workspace_id=${main.workspaceId} and day=${DAY}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.status, 'failed');
  assert.equal(await loadSocialDigest(t.systemDb, main.workspaceId, DAY), null);
  const html = (await latestEdition(main.workspaceId)).html;
  assert.match(html, /Volcano forecast revised/);
  assert.doesNotMatch(html, /<h4>Reactions<\/h4>|id="among"|drew skeptical/);

  // Skipped: every network off, or no posts that day. The build goes ahead.
  await setSetting(t.systemDb, main.workspaceId, 'social.bluesky', false);
  await setSetting(t.systemDb, main.workspaceId, 'social.mastodon', false);
  await setSetting(t.systemDb, main.workspaceId, 'social.instagram', false);
  const skipped = await runSignals(t.systemDb, main.workspaceId, DAY, { enrich: enrichFor(models.url) });
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.message, /Every social network is switched off/);
  await setSetting(t.systemDb, main.workspaceId, 'social.bluesky', true);
  await setSetting(t.systemDb, main.workspaceId, 'social.mastodon', true);
  await setSetting(t.systemDb, main.workspaceId, 'social.instagram', true);
  const empty = await runSignals(t.systemDb, main.workspaceId, '2026-11-25', { enrich: enrichFor(models.url) });
  assert.equal(empty.status, 'skipped');
  const built = await runSteps(main, ['build'], models.url);
  assert.equal(built.steps.build!.status, 'done');
  assert.doesNotMatch((await latestEdition(main.workspaceId)).html, /<h4>Reactions<\/h4>/);
});

test('workspace B never sees workspace A’s digest or topics', async () => {
  // Rebuild A's digest so there is something to hide.
  const rebuilt = await runSignals(t.systemDb, main.workspaceId, DAY, { enrich: enrichFor(models.url) });
  assert.equal(rebuilt.status, 'done');
  const topicId = rebuilt.digest!.topics[0]!.id;
  const b = await signedIn(t, 'Signals B', { enrich: enrichFor(models.url), jobsEnabled: false });
  const seen = await withUserScope(t.appDb, b.userId, b.workspaceId, db => sql`select * from social_digest`.execute(db));
  assert.equal(seen.rows.length, 0);
  const own = await withUserScope(t.appDb, main.userId, main.workspaceId, db => sql`select * from social_digest`.execute(db));
  assert.ok(own.rows.length >= 1);
  assert.equal(await loadSocialDigest(t.systemDb, b.workspaceId, DAY), null);
  // A topic link signed for B that names A's topic finds nothing and records nothing.
  const config = readConfig();
  const url = buildFeedbackUrl('http://127.0.0.1', config.linkSecret, { workspace: b.workspaceId, user: b.userId, action: 'like_topic', target: topicId, edition: DAY, exp: Math.floor(Date.now() / 1000) + 3600 } as Parameters<typeof buildFeedbackUrl>[2]);
  const path = new URL(url).pathname;
  assert.match(await (await b.app.request(path)).text(), /this topic/);
  assert.doesNotMatch(await (await b.app.request(path)).text(), /Harbor/);
  assert.match(await (await b.app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' })).text(), /no longer in that day/);
  assert.equal((await sql`select * from preference_event where workspace_id=${b.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  // Nor does B's settings page list A's feeds.
  assert.doesNotMatch(await b.browser.get('/settings/edition'), /feedweight:/);
});

test('the Social signals settings fieldset validates, saves, resets and records history', async () => {
  const s = await signedIn(t, 'Signals settings', { enrich: enrichFor(models.url), jobsEnabled: false });
  const bsky = await socialFeed(t, s, 'bluesky', 'custom', 'Invented custom feed');
  await socialFeed(t, s, 'mastodon', 'hashtag', 'Invented hashtag');
  const path = '/settings/edition';
  let page = await s.browser.get(path);
  assert.match(page, /<legend>Social signals<\/legend>/);
  assert.match(page, /Use Bluesky/);
  assert.match(page, /Use Mastodon/);
  assert.match(page, /Use Instagram/);
  assert.match(page, /posts from the people you follow add reactions to stories/);
  assert.match(page, /Switching Bluesky or Mastodon off keeps fetching its posts/);
  assert.match(page, /Instagram posts arrive from the browser extension and are never quoted/);
  assert.match(page, /The Home weight also applies to Instagram posts/);
  assert.match(page, /Weight for Invented custom feed/);
  assert.match(page, new RegExp(`name="feedweight:${bsky.id}"[^>]*placeholder="0.6"`));
  let values = formValues(page, path);
  assert.equal(values['social.bluesky'], 'true');
  assert.equal(values['social.instagram'], 'true');
  values['social.match_threshold'] = '1.5';
  values[`feedweight:${bsky.id}`] = '11';
  await s.browser.post(path, values, values.csrf!);
  page = await s.browser.get(path);
  assert.match(page, /Match threshold: enter a number from 0 to 1\./);
  assert.match(page, /Weight for Invented custom feed: enter a number from 0 to 10\./);
  assert.equal(await getSetting(t.systemDb, s.workspaceId, 'social.match_threshold'), 0.6);

  values = formValues(page, path);
  values['social.match_threshold'] = '0.55';
  values[`feedweight:${bsky.id}`] = '2';
  values['edition.summary_words'] = '80';
  delete values['social.mastodon'];
  delete values['social.instagram'];
  await s.browser.post(path, values, values.csrf!);
  assert.equal(await getSetting(t.systemDb, s.workspaceId, 'social.match_threshold'), 0.55);
  assert.deepEqual(await getSetting(t.systemDb, s.workspaceId, 'social.feed_weights'), { [bsky.id]: 2 });
  assert.equal(await getSetting(t.systemDb, s.workspaceId, 'social.mastodon'), false);
  assert.equal(await getSetting(t.systemDb, s.workspaceId, 'social.instagram'), false);
  assert.equal(await getSetting(t.systemDb, s.workspaceId, 'edition.summary_words'), 80);
  page = await s.browser.get(path);
  assert.match(page, /Edition saved/);
  assert.match(page, /Match threshold/); assert.match(page, /0\.6 → 0\.55/);
  assert.match(page, /Use Mastodon/); assert.match(page, /true → false/);
  assert.match(page, /Use Instagram/);

  values = formValues(page, path); values.reset = `feed:${bsky.id}`;
  await s.browser.post(path, values, values.csrf!);
  assert.deepEqual(await getSetting(t.systemDb, s.workspaceId, 'social.feed_weights'), {});
  values = formValues(await s.browser.get(path), path); values.reset = 'social.match_threshold';
  await s.browser.post(path, values, values.csrf!);
  assert.equal(await getSetting(t.systemDb, s.workspaceId, 'social.match_threshold'), 0.6);
  const history = (await sql<{ key: string }>`select key from setting_change where workspace_id=${s.workspaceId}`.execute(t.systemDb)).rows.map(r => r.key);
  for (const key of ['social.match_threshold', 'social.feed_weights', 'social.mastodon', 'social.instagram', 'edition.summary_words']) assert.ok(history.includes(key), key);
});
test('over the token limit, signals model calls are skipped and the step says so', { timeout: 30000 }, async () => {
  await createPlan(t.systemDb, 'signals-quota', { model_tokens_per_day: 0 });
  await assignPlan(t.systemDb, main.workspaceId, 'signals-quota');
  await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  try {
    const before = chatCalls(models);
    const run = await runSteps(main, ['signals'], models.url);
    assert.equal(run.steps.signals!.status, 'done', run.steps.signals!.message);
    assert.match(run.steps.signals!.message, /Some model calls were skipped over today's model token limit/);
    assert.equal(chatCalls(models), before, 'no chat call is sent over the limit');
    const digest = await loadSocialDigest(t.systemDb, main.workspaceId, DAY);
    assert.ok(digest?.errors.includes('quota-exceeded'));
  } finally {
    await assignPlan(t.systemDb, main.workspaceId, 'default');
    await sql`delete from instance_setting where key='feature.quotas'`.execute(t.systemDb);
  }
});
