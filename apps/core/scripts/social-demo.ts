// v5 demo: Bluesky and Mastodon end to end, with no real service.
//
//   pnpm demo:social
//
// Starts fake Bluesky (identity, PLC, PDS/AppView) and Mastodon servers on
// loopback with invented accounts and a day of posts, runs the core's HTTP app
// on 127.0.0.1 against a scratch lf_test_* database with a fresh
// LF_SECRETS_KEY, connects both accounts and adds feeds through the UI with a
// plain HTTP client, fetches now, then saves the Sources page, the
// loadSocialWindow output and a log under var/social-demo/. Everything is
// stopped and the scratch database is dropped at the end.
//
// The core runs in-process (createApp, as apps/core/src/index.ts does) because
// the fakes are reached through the SSRF guard's injected fetch/resolve hooks,
// which by design can't be set from the environment or a request.
import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from '../test/helpers.ts';
import { FakeSocial, APP_PASSWORD, MASTODON_TOKEN, DID, LIST_URI } from '../test/social-fixtures.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { withSystem } from '../src/db/scope.ts';
import { inviteUser } from '../src/login-auth.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { loadSocialWindow } from '../src/social/window.ts';
import { loadWindowItems } from '../src/edition/window.ts';

const out = fileURLToPath(new URL('../../../var/social-demo/', import.meta.url));
const PORT = 47821;
const BASE = `http://127.0.0.1:${PORT}`;
const DAY_MS = 86_400_000;
const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

// ---------------------------------------------------------------- fixtures
const FEEDS_DID = 'did:plc:feedsfixture';
const FOR_YOU = `at://${FEEDS_DID}/app.bsky.feed.generator/for-you`;
type Who = { did: string; handle: string; displayName: string };
const who = (name: string, displayName: string): Who => ({ did: `did:plc:${name}fixture`, handle: `${name}.example.test`, displayName });
const alice: Who = { did: DID, handle: 'alice.example.test', displayName: 'Alice (demo reader)' };
const [bob, carol, dave, erin, frank, grace] = [who('bob', 'Bob'), who('carol', 'Carol Example'),
  who('dave', 'Dave'), who('erin', 'Erin'), who('frank', 'Frank'), who('grace', 'Grace')] as [Who, Who, Who, Who, Who, Who];

interface BskyOpts {
  author: Who; rkey: string; text: string; minutes: number; link?: { url: string; title: string; description: string };
  quote?: string; reply?: string; labels?: string[]; alt?: string; likes?: number;
}
function bskyPost(o: BskyOpts) {
  const uri = `at://${o.author.did}/app.bsky.feed.post/${o.rkey}`;
  const embed = o.link && o.quote
    ? { $type: 'app.bsky.embed.recordWithMedia', record: { record: { uri: o.quote, cid: `cid-${o.quote.split('/').at(-1)}` } },
      media: { external: { uri: o.link.url, title: o.link.title, description: o.link.description } } }
    : o.link ? { $type: 'app.bsky.embed.external', external: { uri: o.link.url, title: o.link.title, description: o.link.description } }
    : o.quote ? { $type: 'app.bsky.embed.record', record: { uri: o.quote, cid: `cid-${o.quote.split('/').at(-1)}` } }
    : o.alt ? { $type: 'app.bsky.embed.images', images: [{ alt: o.alt }] } : undefined;
  return {
    uri, cid: `cid-${o.rkey}`, author: o.author, indexedAt: ago(o.minutes),
    record: { $type: 'app.bsky.feed.post', text: o.text, createdAt: ago(o.minutes), langs: ['en'], embed,
      facets: o.link ? [{ index: { byteStart: 0, byteEnd: 4 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: `${o.link.url}?utm_source=bsky` }] }] : undefined,
      reply: o.reply ? { root: { uri: o.reply, cid: 'cid-root' }, parent: { uri: o.reply, cid: 'cid-root' } } : undefined },
    likeCount: o.likes ?? 3, repostCount: 1, replyCount: 0, quoteCount: o.quote ? 0 : 1,
    labels: (o.labels ?? []).map(val => ({ val, src: 'did:plc:labelerfixture', uri, cts: ago(o.minutes) })), viewer: {},
  };
}
type BskyPost = ReturnType<typeof bskyPost>;
const entry = (post: BskyPost, repostBy?: Who, minutes?: number) => repostBy
  ? { post, reason: { $type: 'app.bsky.feed.defs#reasonRepost', by: repostBy, indexedAt: ago(minutes!) } } : { post };

const buildsLink = { url: 'https://article.example.test/reproducible-builds', title: 'Reproducible builds for small teams', description: 'An invented write-up.' };
const enginePost = bskyPost({ author: erin, rkey: 'engine', text: 'Long thread on how a volunteer game engine keeps going after its lead maintainer steps back.', minutes: 13 * 60, likes: 41 });
const buildsPost = bskyPost({ author: carol, rkey: 'builds', text: 'New write-up on reproducible builds for small teams.', minutes: 18 * 60, link: buildsLink, likes: 27 });
const diagramPost = bskyPost({ author: dave, rkey: 'diagram', text: 'Sketched the cache layout from this morning’s discussion.', minutes: 15 * 60, alt: 'A hand-drawn diagram of three cache tiers' });
const quotePost = bskyPost({ author: bob, rkey: 'quote', text: 'Agree with most of this; the caching section is optimistic.', minutes: 10 * 60, quote: buildsPost.uri });
const replyPost = bskyPost({ author: frank, rkey: 'reply', text: 'Is the middle tier write-through?', minutes: 8 * 60, reply: diagramPost.uri });
const labeledPost = bskyPost({ author: grace, rkey: 'labeled', text: 'Invented post carrying an adult-content label; the connector must skip it.', minutes: 6 * 60, labels: ['graphic-media'] });
const eveningPost = bskyPost({ author: erin, rkey: 'evening', text: 'Physics benchmark results for the new model are out; mixed reactions so far.', minutes: 2 * 60,
  link: { url: 'https://news.example.test/model-benchmarks', title: 'Model benchmark roundup', description: 'Invented coverage.' } });
const paperPost = bskyPost({ author: carol, rkey: 'paper', text: 'Preprint on soil microbiomes, open access.', minutes: 9 * 60,
  link: { url: 'https://papers.example.test/soil', title: 'Soil microbiome preprint', description: 'Invented preprint.' } });
const forYouPost = bskyPost({ author: dave, rkey: 'foryou', text: 'Picked for you: a follow-up on cache tiers from people you interact with.', minutes: 3 * 60 });
const genericPost = bskyPost({ author: grace, rkey: 'generic', text: 'Generic popular post an anonymous viewer would see.', minutes: 5 * 60 });

const bskyFeeds: Record<string, (viewer: string) => unknown[]> = {
  // Following timeline, newest first: reposts, a quote, a link post, a reply and a labeled post.
  'app.bsky.feed.getTimeline': () => [entry(eveningPost), entry(buildsPost, erin, 4 * 60), entry(labeledPost), entry(enginePost, bob, 12 * 60),
    entry(quotePost), entry(replyPost), entry(diagramPost), entry(enginePost), entry(buildsPost)],
  // The list overlaps the timeline, so one post has appearances in several feeds.
  'app.bsky.feed.getListFeed': () => [entry(paperPost), entry(buildsPost)],
  // A personalized feed: the answer depends on the authenticated viewer.
  'app.bsky.feed.getFeed': viewer => viewer === 'alice' ? [entry(forYouPost), entry(quotePost), entry(diagramPost)] : [entry(genericPost)],
};

const masto = (id: string, acct: string, name: string) => ({ id, acct, display_name: name, username: acct.split('@')[0] });
const henry = masto('201', 'henry@other.example.test', 'Henry'), ivy = masto('202', 'ivy', 'Ivy'), jun = masto('203', 'jun@sci.example.test', 'Jun');
function status(id: number, account: ReturnType<typeof masto>, minutes: number, content: string, extra: Record<string, unknown> = {}) {
  return { id: String(id), uri: `https://social.example.test/users/${account.username}/statuses/${id}`, url: `https://social.example.test/@${account.username}/${id}`,
    account, content, created_at: ago(minutes), favourites_count: 5, reblogs_count: 1, replies_count: 0, sensitive: false, spoiler_text: '',
    visibility: 'public', language: 'en', media_attachments: [], card: null, in_reply_to_id: null, reblog: null, ...extra };
}
const linkStatus = status(1001, henry, 17 * 60, '<p>Benchmarks for the new model look &quot;promising&quot; &amp; worth a read: <a href="https://news.example.test/model-benchmarks?utm_medium=social">news.example.test/model-benchmarks</a></p><script>alert(1)</script>',
  { card: { url: 'https://news.example.test/model-benchmarks', title: 'Model benchmark roundup', description: 'Invented coverage.' } });
const boosted = status(1002, jun, 14 * 60, '<p>Field notes: the river survey finished early. <a href="https://sci.example.test/tags/fediscience" class="mention hashtag">#<span>FediScience</span></a></p>',
  { media_attachments: [{ description: 'A photo of a survey marker by a river' }] });
const boost = status(1003, ivy, 12 * 60, '', { reblog: boosted });
const directStatus = status(1004, henry, 11 * 60, '<p>Direct message text that must never be stored.</p>', { visibility: 'direct' });
const privateStatus = status(1005, ivy, 9 * 60, '<p>Followers-only: thinking about leaving my job &lt;3</p>', { visibility: 'private' });
const quoteStatus = status(1006, henry, 7 * 60, '<p>Quoting this because it holds up.</p>', { quote: { state: 'accepted', quoted_status_id: '1002' } });
const cwStatus = status(1007, jun, 5 * 60, '<p>Graphs inside.</p>', { sensitive: true, spoiler_text: 'Climate data &amp; long thread' });
const replyStatus = status(1008, ivy, 3 * 60, '<p><span class="h-card"><a href="https://sci.example.test/@jun" class="u-url mention">@<span>jun</span></a></span> nice graphs</p>', { in_reply_to_id: '1007' });
const tagStatus = status(1009, jun, 60, '<p>Another <a href="https://sci.example.test/tags/fediscience" class="mention hashtag">#FediScience</a> update.</p>');
const mastoFeeds: Record<string, unknown[]> = {
  '/api/v1/timelines/home': [replyStatus, cwStatus, quoteStatus, privateStatus, directStatus, boost, linkStatus],
  '/api/v1/timelines/list/7': [cwStatus, linkStatus],
  '/api/v1/timelines/tag/fediscience': [tagStatus, boosted],
};

/** The shared test fakes, with this demo's accounts and a day of posts. */
class DemoSocial extends FakeSocial {
  override async handle(network: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url!, 'http://fixture.example.test'), path = u.pathname, method = path.split('/').at(-1) ?? '';
    const token = req.headers.authorization ?? '';
    const viewer = !token ? 'anonymous' : token.includes('bobfixture') ? 'bob' : 'alice';
    const send = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const record = () => this.requests.push({ path, query: u.search, method: req.method ?? 'GET', viewer });
    if (network === 'bluesky') {
      if (method === 'com.atproto.identity.resolveHandle' && u.searchParams.get('handle') === 'feeds.example.test') { record(); return send({ did: FEEDS_DID }); }
      const authed = token.startsWith('Bearer invented-access-');
      if (method === 'app.bsky.feed.getFeedGenerator' && authed) { record(); return send({ view: { uri: u.searchParams.get('feed'), cid: 'cid-gen', did: 'did:web:feedgen.example.test', displayName: 'For You (demo)', creator: { did: FEEDS_DID, handle: 'feeds.example.test' }, indexedAt: ago(DAY_MS / 60_000) } }); }
      if (method === 'app.bsky.graph.getLists' && authed) { record(); return send({ lists: [{ uri: LIST_URI, name: 'Science writers', purpose: 'app.bsky.graph.defs#curatelist', creator: alice }] }); }
      if (method === 'app.bsky.graph.getList' && authed) { record(); return send({ list: { uri: LIST_URI, name: 'Science writers', creator: alice }, items: [] }); }
      const feed = bskyFeeds[method];
      // getFeed answers anonymous probes too, to show the difference the session makes.
      if (feed && (authed || (method === 'app.bsky.feed.getFeed' && !token))) {
        record();
        if (method === 'app.bsky.feed.getFeed' && u.searchParams.get('feed') !== FOR_YOU) return send({ error: 'UnknownFeed' }, 400);
        const all = feed(viewer), start = Number(u.searchParams.get('cursor') ?? 0), limit = Math.min(this.pageSize, Number(u.searchParams.get('limit') ?? 50));
        return send({ feed: all.slice(start, start + limit), cursor: start + limit < all.length ? String(start + limit) : undefined });
      }
    } else if (mastoFeeds[path]) {
      record();
      if (token !== `Bearer ${MASTODON_TOKEN}`) return send({ error: 'The access token is invalid' }, 401);
      const since = u.searchParams.get('since_id'), max = u.searchParams.get('max_id'), limit = Math.min(this.pageSize, Number(u.searchParams.get('limit') ?? 20));
      const page = (mastoFeeds[path] as Array<{ id: string }>).filter(s => (!since || BigInt(s.id) > BigInt(since)) && (!max || BigInt(s.id) < BigInt(max)))
        .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1)).slice(0, limit);
      return send(page);
    } else if (path === '/api/v1/lists' && token === `Bearer ${MASTODON_TOKEN}`) {
      record(); return send([{ id: '7', title: 'Fediverse science', replies_policy: 'list' }]);
    }
    return super.handle(network, req, res);
  }
}

// ---------------------------------------------------------------- harness
const lines: string[] = [];
const log = (...parts: unknown[]) => { const line = parts.map(String).join(' '); lines.push(line); console.log(line); };
const save = (name: string, body: string) => writeFile(`${out}${name}`, body);
const strip = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

const jar = new Map<string, string>();
let budget: number[] = [];
/** The UI allows 10 social actions per user per minute; wait instead of tripping it. */
async function spend(): Promise<void> {
  budget = budget.filter(t => t > Date.now() - 61_000);
  if (budget.length >= 10) { const wait = budget[0]! + 61_000 - Date.now(); log(`   (waiting ${Math.ceil(wait / 1000)}s for the UI rate limit)`); await new Promise(r => setTimeout(r, wait)); }
  budget.push(Date.now());
}
async function http(path: string, form?: Record<string, string>): Promise<{ status: number; location: string | null; text: string }> {
  const headers: Record<string, string> = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
  if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; headers.origin = BASE; }
  const response = await fetch(BASE + path, { method: form ? 'POST' : 'GET', headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' });
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';'); const index = pair!.indexOf('=');
    jar.set(pair!.slice(0, index), pair!.slice(index + 1));
  }
  return { status: response.status, location: response.headers.get('location'), text: await response.text() };
}
const csrfOf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
const flashOf = (page: string) => strip(/<div class="notice notice--ok"[^>]*>\s*<p>([\s\S]*?)<\/p>/.exec(page)?.[1] ?? /<div class="notice"[^>]*>\s*<p>([\s\S]*?)<\/p>/.exec(page)?.[1] ?? /<section class="errors"[\s\S]*?<ul>([\s\S]*?)<\/ul>/.exec(page)?.[1] ?? '');
async function post(path: string, form: Record<string, string>, csrf: string, limited = true) {
  if (limited) await spend();
  const response = await http(path, { ...form, csrf });
  const next = response.location ? await http(response.location) : response;
  log(`   POST ${path.replace(/[0-9a-f-]{36}/g, '<id>')} → ${response.status}${response.location ? ` ${response.location}` : ''}${flashOf(next.text) ? `: ${flashOf(next.text)}` : ''}`);
  return next.text;
}

let t: TestDb | undefined, fake: DemoSocial | undefined, server: ReturnType<typeof serve> | undefined;
await mkdir(out, { recursive: true });
try {
  log(`Lightcone Forest v5 social demo, ${new Date(now).toISOString()}`);
  log('1. Fake Bluesky and Mastodon servers on loopback');
  fake = await new DemoSocial().start();
  fake.pageSize = 3; // small pages, so cursors and max_id paging are visible
  log(`   bluesky (identity, plc, pds) on 127.0.0.1:${(fake.servers[0]!.address() as { port: number }).port}; mastodon on 127.0.0.1:${(fake.servers[1]!.address() as { port: number }).port}`);
  log('   accounts: alice.example.test (Bluesky, did:plc:alicefixture), alice@social.example.test (Mastodon)');

  log('2. Core on a scratch database with a synthetic user and LF_SECRETS_KEY');
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  t = await setupTestDb();
  const user = await createWorkspaceUser(t.systemDb, 'Social demo', 'demo-reader');
  const setup = await withSystem(t.systemDb, db => inviteUser(db, user.slug, 'demo-reader@example.test'));
  const config = { ...readConfig(), host: '127.0.0.1', port: PORT, publicBaseUrl: BASE };
  const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, fake.deps);
  await new Promise<void>(resolve => { server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: PORT }, () => resolve()); });
  log(`   database ${t.name}; workspace ${user.slug}; user demo-reader@example.test; core on ${BASE}`);
  const setupPage = await http(`/setup/${setup}`);
  const signedIn = await http(`/setup/${setup}`, { csrf: csrfOf(setupPage.text), password: 'synthetic social demo password' });
  log(`   signed in through the setup link → ${signedIn.status} ${signedIn.location}`);

  log('3. Connect both accounts through the UI');
  let sources = (await http('/sources/social')).text; const csrf = csrfOf(sources);
  log(`   connect forms shown: ${/action="\/social\/connect\/bluesky"/.test(sources) && /action="\/social\/connect\/mastodon"/.test(sources)}`);
  await post('/social/connect/bluesky', { identity: 'alice.example.test', secret: APP_PASSWORD }, csrf);
  sources = await post('/social/connect/mastodon', { identity: 'https://social.example.test', secret: MASTODON_TOKEN }, csrf);
  const accounts = Object.fromEntries([...sources.matchAll(/<span class="manage-row__name">(Bluesky|Mastodon)<\/span>[\s\S]*?action="\/social\/([0-9a-f-]{36})\/fetch"/g)].map(m => [m[1]!, m[2]!]));
  const bsky = accounts.Bluesky!, mastodon = accounts.Mastodon!;
  for (const line of sources.match(/Connected as [^<]+/g) ?? []) log(`   ${strip(line)}`);

  log('4. Add a custom feed, lists and a hashtag');
  await post(`/social/${bsky}/add`, { kind: 'custom', input: 'https://bsky.app/profile/feeds.example.test/feed/for-you' }, csrf);
  await spend();
  const bskyLists = (await http(`/social/${bsky}/lists`)).text;
  await save('02-bluesky-lists.html', bskyLists);
  await post(`/social/${bsky}/add`, { kind: 'list', input: /name="input" value="([^"]+)"/.exec(bskyLists)![1]!.replace(/&#x?[0-9a-f]+;/gi, m => String.fromCodePoint(Number(m.startsWith('&#x') ? `0x${m.slice(3, -1)}` : m.slice(2, -1)))) }, csrf);
  await spend();
  const mastoLists = (await http(`/social/${mastodon}/lists`)).text;
  await post(`/social/${mastodon}/add`, { kind: 'list', input: /name="input" value="([^"]+)"/.exec(mastoLists)![1]! }, csrf);
  sources = await post(`/social/${mastodon}/add`, { kind: 'hashtag', input: '#FediScience' }, csrf);
  await save('01-sources-connected.html', sources);
  for (const m of sources.matchAll(/<li class="manage-row">\s*<div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">([^<]+)<\/span>([\s\S]*?)<\/div><div class="manage-row__value">([\s\S]*?)<\/div>/g)) log(`   feed: ${strip(m[1]!)} ${strip(m[2]!)} · ${strip(m[3]!)}`);

  log('5. Fetch now');
  await post(`/social/${bsky}/fetch`, {}, csrf);
  sources = await post(`/social/${mastodon}/fetch`, {}, csrf);
  await save('03-sources-after-fetch.html', sources);
  const area = /<h2[^>]*>Social accounts<\/h2>[\s\S]*?<\/section>/.exec(sources)?.[0] ?? '';
  for (const block of area.split(/<li class="manage-row social-account">/).slice(1)) {
    const network = /<span class="manage-row__name">(Bluesky|Mastodon)<\/span>/.exec(block)?.[1] ?? '';
    const handle = /<span>@([^<]+)<\/span>/.exec(block)?.[1] ?? '';
    log(`   ${network} @${handle}: ${strip(/<p>([^<]*(?:Connected|Disconnected)[^<]*)<\/p>/.exec(block)?.[1] ?? '')} · ${strip(/<span>(Last fetched[^<]*)<\/span>/.exec(block)?.[1] ?? '')}`);
    for (const m of block.matchAll(/<span class="manage-row__name">([^<]+)<\/span>[\s\S]*?<span>([^<]*posts in the last 7 days)<\/span>/g)) log(`     ${strip(m[1]!)}: ${strip(m[2]!)}`);
  }

  log('6. loadSocialWindow (v6 input) for today in UTC');
  const day = new Date().toISOString().slice(0, 10);
  const window = await loadSocialWindow(t.systemDb, user.workspaceId, day, 'UTC');
  await save('04-social-window.json', JSON.stringify(window, null, 2));
  for (const p of window) {
    const seen = p.appearances.map(a => `${a.feed.title}${a.repostedBy ? ` (repost by @${a.repostedBy.handle})` : ''}`).join('; ');
    const flags = Object.entries(p.flags).filter(([, v]) => v).map(([k]) => k).join(',') || '-';
    log(`   [${p.network}] @${p.author.handle}: ${p.text.slice(0, 70)}`);
    log(`       flags ${flags} · links ${p.links.join(' ') || '-'} · seen in: ${seen}`);
  }
  const uris = new Set(window.map(p => p.uri));
  log(`   ${window.length} posts, ${window.reduce((n, p) => n + p.appearances.length, 0)} appearances`);
  log(`   skipped: labeled Bluesky post stored=${uris.has(labeledPost.uri)}; direct Mastodon post stored=${uris.has(directStatus.uri)}`);
  log(`   followers-only post stored and flagged private=${window.some(p => p.uri === privateStatus.uri && p.flags.private)}`);
  log(`   edition window items for ${day}: ${(await loadWindowItems(t.systemDb, user.workspaceId, day, 'UTC')).length} (social posts never enter the edition)`);

  log('7. Personalized custom feed: getFeed goes through the PDS with the reader\'s session');
  const feedCalls = fake.requests.filter(r => r.path.endsWith('app.bsky.feed.getFeed'));
  log(`   getFeed calls seen by the fake PDS: ${feedCalls.map(r => `viewer=${r.viewer}`).join(', ')}`);
  const probe = await fake.deps.fetchFn!(`https://pds.example.test/xrpc/app.bsky.feed.getFeed?feed=${encodeURIComponent(FOR_YOU)}&limit=3`);
  const anonymous = ((await probe.json()) as { feed: Array<{ post: { record: { text: string } } }> }).feed.map(e => e.post.record.text);
  log(`   an anonymous probe of the same feed returns: ${JSON.stringify(anonymous)}`);
  log(`   stored from the reader's session: ${window.some(p => p.uri === forYouPost.uri)} ("${forYouPost.record.text}"); generic post stored: ${uris.has(genericPost.uri)}`);

  log('8. Safety checks');
  const requests = fake.requests.map(r => ({ method: r.method, path: r.path, query: r.query, viewer: r.viewer }));
  await save('05-fake-requests.json', JSON.stringify(requests, null, 2));
  log(`   requests to the fakes: ${requests.length}; unexpected destinations: ${fake.unexpected.length}`);
  log(`   DM endpoints called (chat.bsky.*, conversations): ${requests.filter(r => /chat\.bsky|conversations/.test(r.path)).length}`);
  const stored = (await t.systemPool.query<{ secret: string; session_tokens: string | null }>('select secret, session_tokens from source_credential')).rows;
  log(`   stored credentials use the v1 format: ${stored.every(r => r.secret.startsWith('v1:') && (!r.session_tokens || r.session_tokens.startsWith('v1:')))}`);
  const secrets = [APP_PASSWORD, MASTODON_TOKEN, 'invented-access-', 'invented-refresh-', process.env.LF_SECRETS_KEY];
  const artefacts = [sources, bskyLists, mastoLists, JSON.stringify(window), lines.join('\n')];
  log(`   secrets found in saved pages, window JSON or log: ${artefacts.some(a => secrets.some(s => a.includes(s)))}`);
} catch (error) {
  log('DEMO FAILED:', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
} finally {
  log('9. Stop everything');
  if (server) { const s = server; if ('closeAllConnections' in s) s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); log('   core stopped'); }
  if (fake) { await fake.close(); log('   fake servers stopped'); }
  if (t) { const name = t.name; await teardownTestDb(t); log(`   scratch database ${name} dropped`); }
  await save('demo.log', `${lines.join('\n')}\n`);
}
