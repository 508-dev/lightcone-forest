// v6 social signals: matching, clustering, checks and the summary, on invented posts with a fake model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkKey, storyLinkKeys } from '../src/signals/links.ts';
import { matchPosts, type MatchPost } from '../src/signals/match.ts';
import { averageLinkClusters, centerVectors } from '../src/signals/cluster.ts';
import { computeDigest } from '../src/signals/digest.ts';
import { toSignalPosts, DEFAULT_FEED_WEIGHTS } from '../src/signals/load.ts';
import { storyReaction } from '../src/signals/reactions.ts';
import { checkSentence, editorialSummary, recheckSummary, summaryInput, templateSummary } from '../src/signals/summary.ts';
import { fixWording, leaksPrivate, verifySocialQuote } from '../src/signals/text.ts';
import type { SocialSettings } from '../src/edition/settings.ts';
import { DIM, atCosine, basis, fakeSignalModel, near, promptPosts, rng, signalPost, signalStory, windowPost } from './signals-fixtures.ts';

const SETTINGS: SocialSettings = { enabled: { bluesky: true, mastodon: true, instagram: true }, feedWeights: {}, matchThreshold: 0.6, matchBand: 0.1,
  clusterThreshold: 0.35, minClusterAuthors: 3, muteThreshold: 0.75, textMuteThreshold: 0.62, topicsMax: 3, summary: true, summaryWords: 120 };
const NO_PREFS = { like: [], less: [], minSimilarity: 0.5 };
const digestInput = (over: Partial<Parameters<typeof computeDigest>[0]>) => ({ day: '2026-11-20', timezone: 'UTC', settings: SETTINGS,
  style: 'editorial' as const, stories: [], posts: [], feeds: [], preferences: NO_PREFS, ...over });
const mp = (id: string, over: Partial<MatchPost> = {}): MatchPost => ({ id, selfKeys: [`at://${id}`], links: [], quoteLinks: [], parents: [], vec: null, ...over });

test('link matching: canonical URLs, discussion URLs, quoted links, and inherited quote and reply matches', async () => {
  assert.equal(linkKey('https://www.news.example.test/a?utm_source=invented'), linkKey('https://news.example.test/a'));
  assert.equal(linkKey('https://news.ycombinator.com/item?id=101'), 'hn:101');
  assert.equal(linkKey('https://old.reddit.com/r/invented/comments/abc123/'), linkKey('https://www.reddit.com/r/invented/comments/abc123/some_title/'));
  assert.equal(linkKey('https://redd.it/abc123'), linkKey('https://www.reddit.com/r/invented/comments/abc123/'));
  const stories = [
    { key: 'A', linkKeys: storyLinkKeys({ url: 'https://news.example.test/a', hnId: '101', permalink: null }), vec: null },
    { key: 'B', linkKeys: storyLinkKeys({ url: 'https://other.example.test/b', hnId: null, permalink: 'https://www.reddit.com/r/invented/comments/abc123/some_title/' }), vec: null },
  ];
  const key = (url: string) => linkKey(url)!;
  const posts = [
    mp('p6', { parents: ['at://p5'] }), // a reply to a reply: resolves once p5 has inherited
    mp('p1', { links: [key('https://www.news.example.test/a?utm_source=invented')] }),
    mp('p2', { links: [key('https://news.ycombinator.com/item?id=101')] }),
    mp('p3', { links: [key('https://old.reddit.com/r/invented/comments/abc123/')] }),
    mp('p4', { quoteLinks: [key('https://news.example.test/a')] }),
    mp('p5', { parents: ['at://p1'] }),
    mp('p7', { links: [key('https://unrelated.example.test/x')] }),
    mp('p8', { links: [key('https://other.example.test/b')], quoteLinks: [key('https://news.example.test/a')], parents: ['at://p1'] }),
  ];
  const { matches, judged } = await matchPosts(posts, stories, { threshold: 0.6, band: 0.1 });
  const got = Object.fromEntries([...matches].map(([id, m]) => [id, `${m.story}:${m.method}${m.via ? `:${m.via}` : ''}`]));
  assert.deepEqual(got, { p1: 'A:link', p2: 'A:link', p3: 'B:link', p4: 'A:quote-link', p5: 'A:inherited:p1', p6: 'A:inherited:p5', p8: 'B:link' });
  assert.equal(judged.length, 0);
});

test('meaning matching: above the threshold matches, the band asks the model (yes and no), below is left alone', async () => {
  const stories = [{ key: 'S', linkKeys: [], vec: basis(0) }];
  const posts = [mp('above', { vec: atCosine(0.8, 1) }), mp('yes', { vec: atCosine(0.55, 2) }), mp('no', { vec: atCosine(0.55, 3) }),
    mp('below', { vec: atCosine(0.45, 4) }), mp('reply', { parents: ['at://yes'] })];
  const asked: string[] = [];
  const judge = async (post: string) => { asked.push(post); return post === 'yes'; };
  const first = await matchPosts(posts, stories, { threshold: 0.6, band: 0.1, judge });
  assert.deepEqual(asked.sort(), ['no', 'yes']);
  assert.equal(first.matches.get('above')?.method, 'meaning');
  assert.equal(first.matches.get('yes')?.method, 'judged');
  assert.equal(first.matches.has('no'), false);
  assert.equal(first.matches.has('below'), false);
  assert.equal(first.matches.get('reply')?.method, 'inherited');
  assert.deepEqual(first.judged.map(j => [j.post, j.answer, j.cached]).sort(), [['no', false, false], ['yes', true, false]]);
  // A rebuild reuses the earlier answers: no model calls.
  const cache = Object.fromEntries(first.judged.map(j => [`${j.post}|${j.story}`, j.answer]));
  asked.length = 0;
  const again = await matchPosts(posts, stories, { threshold: 0.6, band: 0.1, judge, cache });
  assert.equal(asked.length, 0);
  assert.equal(again.matches.get('yes')?.method, 'judged');
  assert.ok(again.judged.every(j => j.cached));
  // A model that fails leaves the post unmatched rather than failing the step.
  const failing = await matchPosts(posts, stories, { threshold: 0.6, band: 0.1, judge: async () => { throw new Error('model down'); } });
  assert.equal(failing.matches.has('yes'), false);
});

test('clustering is deterministic, independent of input order, and recovers planted groups', () => {
  const rand = rng(42);
  const centers = [0, 5, 10, 15].map(i => basis(i));
  const truth: number[] = [], vecs: number[][] = [];
  for (let i = 0; i < 80; i++) { truth.push(i % 4); vecs.push(near(centers[i % 4]!, 0.25, rand)); }
  const run = (order: number[]) => averageLinkClusters(centerVectors(order.map(i => vecs[i]!)), 0.35)
    .map(c => c.map(i => order[i]!).sort((a, b) => a - b)).sort((a, b) => a[0]! - b[0]!);
  const ids = vecs.map((_, i) => i);
  const once = run(ids);
  assert.deepEqual(run(ids), once);
  const shuffled = [...ids];
  for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]; }
  assert.deepEqual(run(shuffled), once);
  assert.equal(once.length, 4);
  for (const c of once) assert.equal(new Set(c.map(i => truth[i])).size, 1);
});

test('the minimum-author cut drops groups from too few people you follow', async () => {
  const rand = rng(7);
  const posts = [
    ...[0, 1, 2, 3].map(i => signalPost({ id: `x${i}`, author: i % 2 ? 'ana' : 'ben', vec: near(basis(3), 0.1, rand) })),
    ...[0, 1, 2].map(i => signalPost({ id: `y${i}`, author: `y-author-${i}`, vec: near(basis(9), 0.1, rand) })),
  ];
  const three = await computeDigest(digestInput({ posts }));
  assert.equal(three.clusters.length, 1);
  assert.deepEqual(three.clusters[0]!.members.sort(), ['y0', 'y1', 'y2']);
  assert.equal(three.clusters[0]!.authors, 3);
  const two = await computeDigest(digestInput({ posts, settings: { ...SETTINGS, minClusterAuthors: 2 } }));
  assert.equal(two.clusters.length, 2);
  // Without a model there are no topics, reactions or summary, and the digest says so through its counts.
  assert.equal(two.topics.length, 0);
  assert.equal(two.summary, null);
  assert.equal(two.usage.calls, 0);
});

test('performance: 3,000 synthetic 1,024-dimension posts digest in under 30 seconds', async () => {
  const rand = rng(3000);
  const dim = 1024;
  const centers = Array.from({ length: 30 }, (_, i) => basis(i * 7, dim));
  const posts = Array.from({ length: 3000 }, (_, i) => signalPost({ id: `post-${String(i).padStart(4, '0')}`, author: `author-${i % 900}`,
    vec: i % 3 === 0 ? near(new Array(dim).fill(0).map(() => rand() - 0.5), 0, rand) : near(centers[i % 30]!, 0.06, rand) }));
  const start = Date.now();
  const digest = await computeDigest(digestInput({ posts }));
  const ms = Date.now() - start;
  assert.ok(ms < 30_000, `took ${ms} ms`);
  assert.equal(digest.counts.posts, 3000);
  assert.ok(digest.clusters.length >= 20, `found ${digest.clusters.length} clusters`);
  const again = await computeDigest(digestInput({ posts: [...posts].reverse() }));
  assert.deepEqual(again.clusters.map(c => c.id).sort(), digest.clusters.map(c => c.id).sort());
});

test('quote verification: verbatim only, public only, never followers-only or content-warned', async () => {
  const posts = new Map([
    ['p1', { id: 'p1', text: 'The new   forecast model is “surprisingly” good at short range.', quotable: true }],
    ['p2', { id: 'p2', text: 'A followers-only thought about the forecast model.', quotable: false }],
    ['p3', { id: 'p3', text: 'see https://news.example.test/a/very/long/path/for/the/story ok', quotable: true }],
  ]);
  assert.equal(verifySocialQuote({ postId: 'p1', text: '"The new forecast model is “surprisingly” good"' }, posts).ok, true);
  assert.deepEqual(verifySocialQuote({ postId: 'p1', text: 'The new forecast model is great' }, posts), { ok: false, reason: 'not verbatim' });
  assert.deepEqual(verifySocialQuote({ postId: 'p2', text: 'A followers-only thought' }, posts), { ok: false, reason: 'not public' });
  assert.deepEqual(verifySocialQuote({ postId: 'p1', text: 'forecast model' }, posts), { ok: false, reason: 'too short' });
  assert.deepEqual(verifySocialQuote({ postId: 'p3', text: 'see https://news.example.test/a/very/long/path/for/the/story ok' }, posts), { ok: false, reason: 'mostly a link' });
  assert.deepEqual(verifySocialQuote({ postId: 'p9', text: 'anything at all here' }, posts), { ok: false, reason: 'unknown post' });

  // Through a reaction: the model quotes a public, a followers-only and a content-warned post; only the public one survives.
  const matched = [
    signalPost({ id: 'open', author: 'ana', text: 'Honestly the volcano forecast looks rushed to me' }),
    signalPost({ id: 'private', author: 'ben', text: 'Between us the volcano forecast team is in trouble', quotable: false }),
    signalPost({ id: 'warned', author: 'cy', text: 'Graphic photos from the volcano slope this morning', quotable: false, sensitive: true }),
  ];
  const model = fakeSignalModel({ reaction: messages => {
    const listed = promptPosts(messages);
    return { networks: [{ network: 'Bluesky', gist: 'People you follow on Bluesky were skeptical about the forecast.', stance: 'Skeptical',
      quotes: listed.map(p => ({ postId: p.ref, text: p.marked ? 'Between us the volcano forecast team' : 'the volcano forecast looks rushed' })) }] };
  } });
  const { reactions, trace } = await storyReaction(model, { title: 'Volcano forecast revised', summary: 'An invented summary.' }, matched);
  assert.equal(reactions.length, 1);
  assert.equal(reactions[0]!.stance, 'skeptical');
  assert.deepEqual(reactions[0]!.quotes.map(q => [q.postId, q.text]), [['open', 'the volcano forecast looks rushed']]);
  assert.equal(trace.rejected['quote-not-public'], 2);
  // Only checked output is kept: the rejected quotes' text is in neither the output nor anywhere in the trace.
  assert.deepEqual(trace.output, [{ network: 'bluesky', stance: 'skeptical', gist: 'People you follow on Bluesky were skeptical about the forecast.',
    quotes: [{ postId: 'open', text: 'the volcano forecast looks rushed' }] }]);
  assert.doesNotMatch(JSON.stringify(trace), /Between us|Graphic photos/);
  // The model saw the non-public posts marked; the stored trace never keeps their text.
  assert.match(model.calls[0]!.messages[1]!.content, /\[private\]: Between us/);
  assert.match(model.calls[0]!.messages[1]!.content, /\[warned\]: Graphic photos/);
  assert.doesNotMatch(String(trace.input), /Between us|Graphic photos/);
  // Gists must not repeat followers-only text either.
  assert.equal(leaksPrivate('They said between us the volcano forecast team is in trouble', ['Between us the volcano forecast team is in trouble']), true);
});

test('per-network toggles and feed weights decide which posts count, and how much', () => {
  const following = { id: 'f-following', kind: 'following' as const }, custom = { id: 'f-custom', kind: 'custom' as const };
  const hashtag = { id: 'f-hashtag', kind: 'hashtag' as const }, list = { id: 'f-list', kind: 'list' as const };
  const window = [windowPost('b1', 'bluesky', following), windowPost('m1', 'mastodon', following), windowPost('b2', 'bluesky', custom),
    windowPost('b3', 'bluesky', hashtag), windowPost('b4', 'bluesky', list),
    windowPost('m2', 'mastodon', following, { visibility: 'private' }), windowPost('b5', 'bluesky', following, { spoilerText: 'An invented warning' })];
  const all = toSignalPosts(window, new Map(), { enabled: { bluesky: true, mastodon: true, instagram: true }, feedWeights: { 'f-hashtag': 0, 'f-list': 2 } });
  const weights = Object.fromEntries(all.map(p => [p.id, p.weight]));
  assert.deepEqual(weights, { b1: 1, m1: 1, b2: DEFAULT_FEED_WEIGHTS.custom, b4: 2, m2: 1, b5: 1 });
  assert.equal(all.find(p => p.id === 'm2')!.quotable, false);
  assert.equal(all.find(p => p.id === 'b5')!.quotable, false);
  assert.equal(all.find(p => p.id === 'b5')!.sensitive, true);
  const noMastodon = toSignalPosts(window, new Map(), { enabled: { bluesky: true, mastodon: false, instagram: true }, feedWeights: {} });
  assert.ok(noMastodon.every(p => p.network === 'bluesky'));
  assert.equal(toSignalPosts(window, new Map(), { enabled: { bluesky: false, mastodon: false, instagram: false }, feedWeights: {} }).length, 0);
});

test('feed weights change what a story and a topic are worth', async () => {
  const rand = rng(11);
  const story = signalStory('S', 'Volcano forecast revised', basis(0), ['url:news.example.test/s']);
  const linked = (id: string, author: string, weight: number) => signalPost({ id, author, weight, links: ['url:news.example.test/s'] });
  const posts = [linked('a', 'ana', 1), linked('b', 'ben', 0.5), linked('c', 'cy', 0.5),
    ...[0, 1, 2].map(i => signalPost({ id: `t${i}`, author: `t${i}`, weight: 0.5, vec: near(basis(4), 0.1, rand) })),
    ...[0, 1, 2].map(i => signalPost({ id: `u${i}`, author: `u${i}`, weight: 1, vec: near(basis(8), 0.1, rand) }))];
  const model = fakeSignalModel({ topic: messages => ({ title: `Invented topic ${messages[1]!.content.includes('t0') ? 'tee' : 'you'}`, summary: 'People you follow discussed it.' }) });
  const digest = await computeDigest(digestInput({ stories: [story], posts, settings: { ...SETTINGS, summary: false } }), { model });
  assert.equal(digest.stories[0]!.authors, 3);
  assert.equal(digest.stories[0]!.attention, 2);
  assert.equal(digest.topics.length, 2);
  // The topic from fully weighted feeds ranks first.
  assert.ok(digest.topics[0]!.score > digest.topics[1]!.score);
  assert.deepEqual(new Set(digest.clusters.find(c => c.id === digest.topics[0]!.id)!.members), new Set(['u0', 'u1', 'u2']));
});

test('the summary fact-check drops unsupported numbers and networks, and falls back to a template', async () => {
  const input = summaryInput(
    [{ title: 'Volcano forecast revised for the northern islands', source: 'Invented Feed',
      reactions: [{ network: 'bluesky', gist: 'People you follow on Bluesky were skeptical of the revision.', stance: 'skeptical', posts: 4, authors: 3, quotes: [] }] }],
    [{ title: 'Harbor lantern festival', summary: 'People you follow are sharing photos from the harbor lantern festival.', networks: ['mastodon'], counts: { authors: 5, posts: 9 } }]);
  assert.deepEqual(checkSentence('People you follow on Bluesky were skeptical of the volcano forecast revision.', input, []), []);
  assert.deepEqual(checkSentence('Five people you follow on Mastodon shared harbor lantern festival photos.', input, []), []);
  // Reasons are codes: nothing from the rejected sentence is kept.
  assert.deepEqual(checkSentence('On Twitter, 4000 people mocked the volcano forecast revision.', input, []).sort(), ['network-not-in-digest', 'number-not-in-digest']);
  assert.deepEqual(checkSentence('People you follow on Reddit loved the volcano forecast revision.', input, []), ['network-not-in-digest']);
  assert.deepEqual(checkSentence('Stock markets rallied on strong earnings everywhere.', input, []), ['not-about-digest']);
  assert.deepEqual(checkSentence('Readers quoted "a secret plan" about the volcano forecast revision.', input, []), ['quote-not-in-digest']);
  assert.deepEqual(checkSentence('Bluesky users were skeptical of the volcano forecast revision.', input, []), ['users-wording']);
  assert.equal(fixWording('Bluesky users were skeptical. users on Mastodon shrugged.'), 'People you follow on Bluesky were skeptical. People you follow on Mastodon shrugged.');

  // One bad sentence of two is dropped; the rest stands.
  const mixed = fakeSignalModel({ summary: () => ({ summary: 'People you follow on Bluesky were skeptical of the volcano forecast revision. ' +
    'Meanwhile 4000 people on Twitter argued about the volcano forecast revision.' }) });
  const kept = await editorialSummary(mixed, input, 120, 'editorial', []);
  assert.equal(kept.fallback, false);
  assert.equal(kept.text, 'People you follow on Bluesky were skeptical of the volcano forecast revision.');
  assert.deepEqual(kept.sentences[1], { ok: false, reasons: ['network-not-in-digest', 'number-not-in-digest'] });
  assert.equal(kept.trace?.output, kept.text);
  assert.deepEqual(kept.trace?.rejected, { 'sentence-rejected': 1, 'network-not-in-digest': 1, 'number-not-in-digest': 1 });
  assert.doesNotMatch(JSON.stringify(kept), /Twitter|4000|argued/);
  // Mostly unsupported: the template, built only from digest fields.
  const bad = fakeSignalModel({ summary: () => ({ summary: 'Markets rallied. 4000 people on Twitter cheered. Everyone on Reddit agreed. ' +
    'People you follow on Bluesky were skeptical of the volcano forecast revision.' }) });
  const fallback = await editorialSummary(bad, input, 120, 'editorial', []);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.text, templateSummary(input));
  assert.match(fallback.text, /^Top story: Volcano forecast revised for the northern islands\. People you follow on Bluesky were skeptical\. Among people you follow: Harbor lantern festival\.$/);
  // A model that fails also falls back, and says why in the trace.
  const failing = fakeSignalModel({});
  const failed = await editorialSummary(failing, input, 120, 'editorial', []);
  assert.equal(failed.fallback, true);
  assert.deepEqual(failed.trace?.rejected, { 'model-error': 1 });
  assert.equal(failed.trace?.output, null);
  // The length cap holds on a sentence boundary.
  const capped = await editorialSummary(mixed, input, 8, 'editorial', []);
  assert.ok(capped.text.split(/\s+/).length <= 8);
});

test('a full digest with a fake model: reactions, topics and a checked summary, and private text stays out', async () => {
  const rand = rng(5);
  const story = signalStory('S', 'Volcano forecast revised for the northern islands', basis(0), ['url:news.example.test/s']);
  const posts = [
    signalPost({ id: 'r1', author: 'ana', text: 'Honestly the volcano forecast revision looks rushed', links: ['url:news.example.test/s'] }),
    signalPost({ id: 'r2', author: 'ben', text: 'Between us the volcano forecast team is in trouble', links: ['url:news.example.test/s'], quotable: false }),
    ...[0, 1, 2, 3].map(i => signalPost({ id: `h${i}`, author: `h${i}`, network: 'mastodon', text: `Harbor lantern festival photos number ${i} from tonight`, vec: near(basis(6), 0.1, rand) })),
    // Unrelated chatter: day-centering needs a day's worth of posts to be meaningful.
    ...Array.from({ length: 12 }, (_, i) => signalPost({ id: `z${i}`, author: `z${i}`, vec: near(Array.from({ length: DIM }, () => rand() - 0.5), 0, rand) })),
  ];
  const model = fakeSignalModel({
    reaction: messages => ({ networks: [{ network: 'bluesky', gist: 'People you follow on Bluesky were skeptical of the revision.', stance: 'skeptical',
      quotes: promptPosts(messages).filter(p => !p.marked).map(p => ({ postId: p.ref, text: 'the volcano forecast revision looks rushed' })) }] }),
    topic: () => ({ title: 'Harbor lantern festival', summary: 'People you follow are sharing photos from the harbor lantern festival.' }),
    summary: () => ({ summary: 'People you follow on Bluesky were skeptical of the volcano forecast revision. Harbor lantern festival photos filled Mastodon.' }),
  });
  const digest = await computeDigest(digestInput({ stories: [story], posts, sources: new Map([['S', 'Invented Feed']]), rankLeads: async () => ['S'] }),
    { model, now: () => new Date('2026-11-21T06:00:00Z') });
  assert.equal(digest.stories[0]!.reactions[0]!.quotes[0]!.postId, 'r1');
  assert.equal(digest.topics[0]!.title, 'Harbor lantern festival');
  assert.deepEqual(digest.topics[0]!.counts, { posts: 4, authors: 4, networks: 1 });
  assert.equal(digest.summary?.fallback, false);
  assert.equal(digest.posts.r2!.text, null);
  assert.doesNotMatch(JSON.stringify({ ...digest, settings: null }), /Between us/);
  assert.deepEqual(Object.keys(model.usage.byFeature).sort(), ['reaction', 'summary', 'topic']);
  assert.equal(DIM, 32);
});

test('social rendering escapes post text and handles, and links only safe URLs', async () => {
  const { renderReactions, renderTopics } = await import('../src/edition/render.ts');
  const reactions = renderReactions([{ network: 'Mastodon', gist: null, stance: 'mixed',
    quotes: [{ text: 'An <b>invented</b> quote & more', handle: 'x<script>', url: 'javascript:alert(1)' }] }]);
  assert.equal(reactions, '<section class="reactions"><h4>Reactions</h4><div class="network"><h5>Mastodon</h5><p dir="auto">People you follow on Mastodon were divided.</p><blockquote class="rquote"><p dir="auto">“An &lt;b&gt;invented&lt;/b&gt; quote &amp; more”</p><footer>— @x&lt;script&gt;</footer></blockquote></div></section>');
  const topics = renderTopics([{ title: 'A <topic>', summary: 'Invented.', people: 1, posts: 2, networks: ['Bluesky'],
    links: [{ text: 'Post text', handle: 'ana.example.test', url: 'https://social.example.test/ana/1' }], likeHref: '', lessHref: '' }]);
  assert.match(topics, /<h3 dir="auto">A &lt;topic&gt;<\/h3>/);
  assert.match(topics, /1 person you follow · 2 posts · Bluesky/);
  assert.match(topics, /<a rel="noopener noreferrer" href="https:\/\/social\.example\.test\/ana\/1">@ana\.example\.test<\/a><\/span><span class="sep">: <\/span><span dir="auto">Post text<\/span>/);
  assert.equal(renderTopics([]), '');
});

test('sentences end at punctuation followed by a space, so versions and domains stay whole', async () => {
  const { sentences } = await import('../src/signals/text.ts');
  assert.deepEqual(sentences('The invented codec 2.x shipped on news.example.test today. Was it “planned”? Nobody knows!  Next'),
    ['The invented codec 2.x shipped on news.example.test today.', 'Was it “planned”?', 'Nobody knows!', 'Next']);
  const { topicLinks } = await import('../src/signals/topics.ts');
  const links = topicLinks([signalPost({ id: 'a1', author: 'ana', text: 'Short one here', engagement: 50 }),
    signalPost({ id: 'a2', author: 'ana', text: 'A longer invented post with plenty of words in it', engagement: 1 }),
    signalPost({ id: 'b1', author: 'ben', text: 'Another longer invented post with plenty of words', engagement: 2 }),
    signalPost({ id: 'c1', author: 'cy', text: 'Tiny', engagement: 9 }), signalPost({ id: 'd1', author: 'dee', text: 'Private longer invented post with plenty of words', quotable: false })]);
  assert.deepEqual(links.map(l => l.postId), ['b1', 'a2', 'c1']);
});

test("Hacker News and Reddit may be named only as a story's source, never as who reacted", () => {
  const input = summaryInput(
    [{ title: 'Volcano forecast revised for the northern islands', source: 'Hacker News',
      reactions: [{ network: 'bluesky', gist: 'People you follow on Bluesky were skeptical of the revision.', stance: 'skeptical', posts: 4, authors: 3, quotes: [] }] },
     { title: 'Comet passes close to the moon', source: 'Reddit', reactions: [] }],
    [{ title: 'Harbor lantern festival', summary: 'People you follow are sharing photos from the harbor lantern festival.', networks: ['mastodon'], counts: { authors: 5, posts: 9 } }]);
  // As a source, in a sentence that attributes nothing: fine.
  assert.deepEqual(checkSentence('The volcano forecast revision for the northern islands topped Hacker News.', input, []), []);
  assert.deepEqual(checkSentence('From Reddit: comet passes close to the moon.', input, []), []);
  // As who reacted: rejected, with or without "users".
  for (const sentence of ['Hacker News users were skeptical of the volcano forecast revision.', 'On Hacker News, commenters mocked the volcano forecast revision.',
    'Hacker News was skeptical of the volcano forecast revision.', 'Reddit cheered as the comet passes close to the moon.',
    'The volcano forecast revision from Hacker News drew skeptical reactions from people you follow on Bluesky.'])
    assert.ok(checkSentence(sentence, input, []).includes('source-network-attribution'), sentence);
  assert.ok(checkSentence('Hacker News users were skeptical of the volcano forecast revision.', input, []).includes('users-wording'));
  // Bluesky may be named because it has reactions; Mastodon because it has a topic. A network with neither may not.
  assert.deepEqual(checkSentence('People you follow on Bluesky were skeptical of the volcano forecast revision.', input, []), []);
  const quiet = { leads: input.leads.map(l => ({ ...l, reactions: [] })), topics: [] };
  assert.deepEqual(checkSentence('People you follow on Bluesky were skeptical of the volcano forecast revision.', quiet, []), ['network-not-in-digest']);
});

test('the summary is checked again at build time against the leads, topics and networks actually rendered', () => {
  const volcano = { title: 'Volcano forecast revised for the northern islands', source: 'Invented Feed',
    reactions: [{ network: 'bluesky' as const, gist: 'People you follow on Bluesky were skeptical of the revision.', stance: 'skeptical' as const, posts: 4, authors: 3, quotes: [] }] };
  const harbor = { title: 'Harbor lantern festival', summary: 'People you follow are sharing photos from the harbor lantern festival.', networks: ['mastodon'], counts: { authors: 5, posts: 9 } };
  const written = { text: 'People you follow on Bluesky were skeptical of the volcano forecast revision. Five people you follow on Mastodon shared harbor lantern festival photos.',
    fallback: false, sentences: [], trace: null };
  // Unchanged: both sentences stand.
  assert.equal(recheckSummary(written, summaryInput([volcano], [harbor]), 120).text, written.text);
  // The volcano story no longer leads: its sentence goes, the topic's stays.
  const demoted = recheckSummary(written, summaryInput([{ title: 'Bakery opens a second branch downtown', source: 'Invented Feed', reactions: [] }], [harbor]), 120);
  assert.equal(demoted.text, 'Five people you follow on Mastodon shared harbor lantern festival photos.');
  assert.ok(!demoted.sentences[0]!.ok && demoted.sentences[0]!.reasons.includes('not-about-digest'));
  // Bluesky switched off after the digest was built: its reactions are gone, and so is the sentence naming it.
  const off = recheckSummary(written, summaryInput([{ ...volcano, reactions: [] }], [harbor]), 120);
  assert.equal(off.text, 'Five people you follow on Mastodon shared harbor lantern festival photos.');
  assert.ok(!off.sentences[0]!.ok && off.sentences[0]!.reasons.includes('network-not-in-digest'));
  // More than half fail: the template, rebuilt from what is rendered.
  const three = { ...written, text: `${written.text} The volcano forecast revision split people you follow on Bluesky.` };
  const template = recheckSummary(three, summaryInput([{ ...volcano, reactions: [] }], [harbor]), 120);
  assert.equal(template.fallback, true);
  assert.equal(template.text, 'Top story: Volcano forecast revised for the northern islands. Among people you follow: Harbor lantern festival.');
  // Nothing social left to summarize: no summary at all.
  assert.equal(recheckSummary(written, summaryInput([{ ...volcano, reactions: [] }], []), 120).text, null);
});

test('Bluesky labels: content warnings are sensitive, !no-unauthenticated is not quotable, others are ignored', async () => {
  const feed = { id: 'f', kind: 'following' as const };
  const posts = toSignalPosts([
    windowPost('plain', 'bluesky', feed), windowPost('gore', 'bluesky', feed, { labels: ['gore'] }),
    windowPost('self', 'bluesky', feed, { labels: ['!no-unauthenticated'] }), windowPost('other', 'bluesky', feed, { labels: ['invented-label'] }),
    windowPost('warn', 'bluesky', feed, { labels: ['invented-label'], warnLabels: ['invented-label'] }),
  ], new Map(), { enabled: { bluesky: true, mastodon: true, instagram: true }, feedWeights: {} });
  const flags = Object.fromEntries(posts.map(p => [p.id, [p.quotable, p.sensitive]]));
  assert.deepEqual(flags, { plain: [true, false], gore: [false, true], self: [false, false], other: [true, false], warn: [false, true] });
  // A post the author kept from logged-out viewers still counts, but is marked private to the model.
  const { postLine } = await import('../src/signals/reactions.ts');
  assert.match(postLine('p1', posts.find(p => p.id === 'self')!, false), /^p1 \[private\]: /);
  assert.match(postLine('p1', posts.find(p => p.id === 'gore')!, false), /^p1 \[warned\]: /);
  // At fetch, labels the reader set to "warn" are recorded on the post.
  const { blueskyPost } = await import('../src/social/bluesky.ts');
  const { bskyEntry } = await import('./social-fixtures.ts');
  const entry = bskyEntry(1);
  entry.post.labels = [{ val: 'invented-label' }, { val: '!no-unauthenticated' }];
  const parsed = blueskyPost(entry as never, 0, [{ label: 'invented-label', visibility: 'warn', $type: 'app.bsky.actor.defs#contentLabelPref' }]);
  assert.deepEqual(parsed?.data.warnLabels, ['invented-label']);
  assert.deepEqual(parsed?.data.labels, ['invented-label', '!no-unauthenticated']);
  assert.equal(blueskyPost(bskyEntry(2) as never, 0, [])?.data.warnLabels, undefined);
});
