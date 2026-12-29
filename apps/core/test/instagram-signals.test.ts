// Instagram posts as social signals: linking, embedding matches, non-quotable privacy, toggles, quota holds, stories, embedding and rendering. Invented data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { ingestPersonal, ingestSource } from '../src/ingest.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { insertEnrichment } from '../src/enrich/db.ts';
import { runStoryEmbedding } from '../src/enrich/embedding.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { loadSocialWindow } from '../src/social/window.ts';
import { loadSignalPosts, loadSignalStories } from '../src/signals/load.ts';
import { computeDigest } from '../src/signals/digest.ts';
import { loadWindowItems } from '../src/edition/window.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { setSetting, loadEditionSettings, type SocialSettings } from '../src/edition/settings.ts';
import { storeEmbedding, fakeSignalModel } from './signals-fixtures.ts';
import { renderReactions, renderTopics, type LeadStory, type EditionRenderInput } from '../src/edition/render.ts';
import { renderEditionEmail } from '../src/mail/edition-render.ts';
import { fixWording } from '../src/signals/text.ts';
import { checkSentence, summaryInput } from '../src/signals/summary.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const DAY = '2026-12-15';
const AT = `${DAY}T12:00:00.000Z`;
const STORY_URL = 'https://news.example.test/volcano';
const storyVec = [1, 0, 0];
const nearStoryVec = [0.95, Math.sqrt(1 - 0.95 ** 2), 0];
const otherVec = [0, 1, 0];

const caption = (text: string, links: string[] = [], alt = '') => ({
  sourcePlatform: 'instagram', type: 'note', content: text,
  actor: { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/' },
  published: AT, fetchedAt: AT, engagement: { likes: 5, comments: 1 },
  capture: { kind: 'post', altText: alt ? [alt] : [], links, capturedAt: AT },
});
const post = (sourceId: string, handle: string, text: string, links: string[] = [], alt = '') => ({
  ...caption(text, links, alt),
  sourceId,
  url: `https://www.instagram.com/p/${sourceId}/`,
  actor: { handle, url: `https://www.instagram.com/${handle}/` },
});

const SOCIAL_SETTINGS = (overrides: Partial<SocialSettings> = {}): SocialSettings => ({
  enabled: { bluesky: true, mastodon: true, instagram: true }, feedWeights: {},
  matchThreshold: 0.6, matchBand: 0.1, clusterThreshold: 0.35, minClusterAuthors: 3,
  muteThreshold: 0.75, textMuteThreshold: 0.62, topicsMax: 3, summary: false, summaryWords: 120,
  ...overrides,
});

async function seedStoriesAndInstagram(name: string) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, `https://news.example.test/${ws.slug}/rss`, { folder: 'Science', title: 'Invented Feed' });
  await ingestSource(t.systemDb, feed, [{
    sourcePlatform: 'rss', sourceId: 'volcano', type: 'article',
    title: 'Volcano forecast revised for the northern islands', url: STORY_URL,
    published: `${DAY}T08:00:00.000Z`, content: 'Volcano report. '.repeat(200),
  }]);
  const storyId = (await sql<{ id: string }>`select id from item where source_id = ${feed} and source_item_id = 'volcano'`.execute(t.systemDb)).rows[0]!.id;
  await insertEnrichment(t.systemDb, {
    itemId: storyId, kind: 'embedding', inputHash: 'story-hash', promptVersion: 'v1', model: 'fake',
    status: 'done', output: { embedding: storyVec }, error: null,
  });
  const outcome = await ingestPersonal({
    appDb: t.appDb, ...ws, deviceName: 'Synthetic Browser', items: [
      post('Link_A1', 'example.photographer', 'The volcano forecast revision looks worth reading today', [STORY_URL + '?utm_source=invented']),
      post('Embed_B2', 'second.photographer', 'Another invented caption about the volcano forecast revision'),
    ],
  });
  assert.equal(outcome.accepted, 2);
  const ids = new Map((await sql<{ id: string; source_item_id: string }>`select id, source_item_id from item
    where owner_workspace_id = ${ws.workspaceId} and source_platform = 'instagram'`.execute(t.systemDb)).rows
    .map(row => [row.source_item_id, row.id]));
  await sql`update item set created_at = ${AT}::timestamptz where owner_workspace_id = ${ws.workspaceId}
    and source_platform = 'instagram'`.execute(t.systemDb);
  await storeEmbedding(t, ids.get('Link_A1')!, otherVec);
  await storeEmbedding(t, ids.get('Embed_B2')!, nearStoryVec);
  return { ws, ids, storyId };
}

test('Instagram posts count as shares and discussion, are never quoted, and keep their handles', async () => {
  const { ws } = await seedStoriesAndInstagram('Instagram signals');
  const settings = SOCIAL_SETTINGS();
  const { window, posts } = await loadSignalPosts(t.systemDb, ws.workspaceId, DAY, 'UTC', {
    enabled: settings.enabled, feedWeights: settings.feedWeights,
  });
  assert.equal(window.length, 2);
  assert.ok(window.every(p => p.network === 'instagram' && p.appearances.length === 0));
  assert.ok(posts.every(p => p.network === 'instagram' && p.weight === 1 && !p.quotable));
  assert.deepEqual(posts.map(p => p.author.handle).sort(), ['example.photographer', 'second.photographer']);
  assert.ok(posts.find(p => p.author.handle === 'example.photographer')!.links.includes('url:https://news.example.test/volcano'));

  const stories = await loadSignalStories(t.systemDb, ws.workspaceId, DAY, 'UTC');
  assert.equal(stories.length, 1);
  const model = fakeSignalModel({
    reaction: messages => {
      const listed = [...messages.at(-1)!.content.matchAll(/^(p\d+)(?: \[(?:private|warned)\])?: (.*?)$/gm)]
        .map(m => ({ ref: m[1]!, text: m[2]! }));
      return { networks: [{ network: 'Instagram',
        gist: 'People you follow on Instagram were skeptical of the volcano forecast revision.', stance: 'skeptical',
        quotes: listed.map(p => ({ postId: p.ref, text: p.text.split(/\s+/).slice(1, 6).join(' ') })) }] };
    },
  });
  const digest = await computeDigest({
    day: DAY, timezone: 'UTC', settings, style: 'editorial', stories,
    posts: posts.filter(p => p.firstSeenAt.startsWith(DAY)), feeds: [], preferences: { like: [], less: [], minSimilarity: 0.5 },
  }, { model });
  assert.equal(digest.stories.length, 1);
  const story = digest.stories[0]!;
  assert.equal(story.authors, 2);
  assert.deepEqual(story.networks, ['instagram']);
  assert.ok(story.matches.some(m => m.method === 'link'), 'caption link counts as a share');
  assert.ok(story.matches.some(m => m.method === 'meaning' || m.method === 'judged'), 'embedding similarity counts toward the story');
  // The model proposed quotes from Instagram posts; code rejected all of them.
  assert.equal(story.reactions.length, 1);
  assert.deepEqual(story.reactions[0]!.quotes, []);
  assert.ok((story.reactionTrace?.rejected['quote-not-public'] ?? 0) >= 1);
  for (const id of Object.keys(digest.posts)) {
    assert.equal(digest.posts[id]!.quotable, false);
    assert.equal(digest.posts[id]!.text, null);
    assert.equal(digest.posts[id]!.url, null);
  }
  assert.doesNotMatch(JSON.stringify({ ...digest, posts: Object.values(digest.posts).map(p => ({ ...p })) }),
    /worth reading today|Another invented caption about the volcano/);
});

test('social.instagram = false leaves Instagram out, and an over-limit Instagram post is skipped by signals', async () => {
  const { ws, ids } = await seedStoriesAndInstagram('Instagram toggle and quota');
  await setSetting(t.systemDb, ws.workspaceId, 'social.instagram', false);
  const loaded = await loadEditionSettings(t.systemDb, ws.workspaceId);
  assert.equal(loaded.social.enabled.instagram, false);
  const off = await loadSignalPosts(t.systemDb, ws.workspaceId, DAY, 'UTC', {
    enabled: loaded.social.enabled, feedWeights: loaded.social.feedWeights,
  });
  assert.equal(off.posts.length, 0);

  await setSetting(t.systemDb, ws.workspaceId, 'social.instagram', true);
  // A day with no held posts sees both.
  assert.equal((await loadSocialWindow(t.systemDb, ws.workspaceId, DAY, 'UTC')).length, 2);
  await sql`insert into quota_exclusion(workspace_id, item_id, day, reason)
    values (${ws.workspaceId}, ${ids.get('Embed_B2')!}, ${DAY}::date, 'captures')`.execute(t.systemDb);
  const afterHold = await loadSocialWindow(t.systemDb, ws.workspaceId, DAY, 'UTC');
  assert.equal(afterHold.length, 1);
  assert.equal(afterHold[0]!.author.handle, 'example.photographer');
});

test('an Instagram-only day never becomes a story', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram only day', 'reader');
  await ingestPersonal({ appDb: t.appDb, ...ws, items: [
    post('Only_A1', 'example.photographer', 'An invented caption about harbor lanterns for signals only'),
  ] });
  await sql`update item set created_at = ${AT}::timestamptz where owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb);
  assert.equal((await loadWindowItems(t.systemDb, ws.workspaceId, DAY, 'UTC')).length, 0);
  const built = await buildEditionForWorkspace(t.systemDb, ws.workspaceId, DAY, {
    dryRun: true, waitMs: 0, linkSecret: '', publicBaseUrl: 'http://127.0.0.1',
    enrichConfig: readEnrichConfig({ LF_LLM_BASE_URL: 'http://127.0.0.1:1', LF_EMBEDDING_BASE_URL: 'http://127.0.0.1:1' }),
  });
  assert.equal(built, null);
});

test('enrich embeds an Instagram post from its caption and alt text', async () => {
  const captured: string[] = [];
  const server: Server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured.push(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }], usage: { prompt_tokens: 4 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Instagram embedding', 'reader');
    await ingestPersonal({ appDb: t.appDb, ...ws, items: [
      post('Embed_C3', 'example.photographer', 'An invented caption about a harbor lantern festival', [], 'An invented alt text describing a lantern'),
    ] });
    const id = (await sql<{ id: string }>`select id from item where owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.id;
    const config = readEnrichConfig();
    config.embedding = { ...config.embedding, baseUrl: `http://127.0.0.1:${port}`, model: 'test-embed' };
    assert.equal(await runStoryEmbedding(t.systemDb, id, config), 'done');
    assert.equal(captured.length, 1);
    const input = (JSON.parse(captured[0]!) as { input: string | string[] }).input;
    const text = Array.isArray(input) ? input.join('\n') : input;
    assert.match(text, /An invented caption about a harbor lantern festival/);
    assert.match(text, /An invented alt text describing a lantern/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('the network is named "people you follow on Instagram" in both renderers and the summary checks', async () => {
  assert.equal(fixWording('Instagram users were skeptical. users on Instagram shrugged.'),
    'People you follow on Instagram were skeptical. People you follow on Instagram shrugged.');
  const webReactions = renderReactions([{ network: 'Instagram', gist: null, stance: 'mixed', quotes: [] }]);
  assert.match(webReactions, /<h5>Instagram<\/h5>/);
  assert.match(webReactions, /People you follow on Instagram were divided\./);
  const webTopics = renderTopics([{ title: 'Harbor lantern festival', summary: 'People you follow shared photos.', people: 2, posts: 3,
    networks: ['Instagram'], links: [], likeHref: '', lessHref: '' }]);
  assert.match(webTopics, /2 people you follow · 3 posts · Instagram/);

  const lead: LeadStory = {
    rank: 1, title: 'Volcano forecast revised', url: STORY_URL, domain: 'news.example.test', points: 0, comments: 0,
    discussionUrl: '', summary: 'An invented summary.', keyPoints: [], narrative: '', quotes: [],
    likeHref: 'https://example.test/f/like', lessHref: 'https://example.test/f/less', themeLinks: [], archived: false,
    isHn: false, reactions: [{ network: 'Instagram', gist: null, stance: 'mixed', quotes: [] }],
  };
  const data: EditionRenderInput = {
    day: DAY, leads: [lead], briefs: [], omittedCount: 0, models: ['fixture'], style: 'editorial',
    showThemeLinks: false, storyCount: 1, minutes: 1,
    social: { summary: 'An invented opening summary.', topics: [{ title: 'Harbor lantern festival', summary: 'People you follow shared photos.',
      people: 2, posts: 3, networks: ['Instagram'], links: [], likeHref: 'https://example.test/f/t1', lessHref: 'https://example.test/f/t2' }] },
  };
  const mail = renderEditionEmail({ editionId: 'id', day: DAY, title: null, data,
    editionUrl: 'https://example.test/editions/1', unsubscribeUrl: 'https://example.test/u', settingsUrl: 'https://example.test/s' });
  assert.match(mail.html, /People you follow on Instagram were divided\./);
  assert.match(mail.html, /2 people you follow · 3 posts · Instagram/);
  assert.match(mail.text, /People you follow on Instagram were divided\./);
  assert.match(mail.text, /2 people you follow · 3 posts · Instagram/);

  const input = summaryInput(
    [{ title: 'Volcano forecast revised', source: 'Invented Feed', reactions: [] }],
    [{ title: 'Harbor lantern festival', summary: 'People you follow are sharing photos from the harbor lantern festival.',
      networks: ['instagram'], counts: { authors: 2, posts: 3 } }]);
  assert.deepEqual(checkSentence('People you follow on Instagram shared harbor lantern festival photos.', input, []), []);
  assert.ok(checkSentence('Instagram users were skeptical of the harbor lantern festival.', input, []).includes('users-wording'));
  const quiet = { leads: input.leads, topics: [] };
  assert.ok(checkSentence('People you follow on Instagram shared harbor lantern festival photos.', quiet, []).includes('network-not-in-digest'));
});
