// v6 demo: social signals from sign-in to an edition, with no real service.
//
//   pnpm demo:signals
//
// A sibling of `pnpm demo:ui-run` that needs no GreenMail. Starts loopback fakes for a feed and its
// articles, Bluesky and Mastodon (invented people posting about invented stories) and an
// OpenAI-compatible model server; runs the core in-process on 127.0.0.1 against a scratch lf_test_*
// database with its job runner (no crontab). A plain HTTP client signs in, adds the feed, connects
// both accounts, makes today's edition (social, enrich, signals and build all run), opens the edition
// and its social trace, the Social signals settings, and presses a topic's "Like". Every page and a
// log go to var/v6-demo/; then everything is stopped and the scratch database is dropped.
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from '../test/helpers.ts';
import { FakeSocial, APP_PASSWORD, MASTODON_TOKEN } from '../test/social-fixtures.ts';
import { enrichFor } from '../test/run-fixtures.ts';
import { chatCalls, fakeSignalServer, type FakeServer } from '../test/signals-fixtures.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { withSystem } from '../src/db/scope.ts';
import { inviteUser } from '../src/login-auth.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { verifyLinkToken } from '../src/links.ts';
import type { SocialDeps } from '../src/social/http.ts';

process.env.LF_WAYBACK_FALLBACK = 'false';
const out = fileURLToPath(new URL('../../../var/v6-demo/', import.meta.url));
const PORT = 47823;
const BASE = `http://127.0.0.1:${PORT}`;
const EMAIL = 'signals-reader@example.test', PASSWORD = 'synthetic signals demo password';
const today = new Date().toISOString().slice(0, 10);
const recent = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// ---------------------------------------------------------------- harness
const lines: string[] = [];
const log = (...parts: unknown[]) => { const line = parts.map(String).join(' '); lines.push(line); console.log(line); };
const save = (name: string, body: string) => writeFile(`${out}${name}`, body);
const strip = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
const jar = new Map<string, string>();
async function http(path: string, form?: Record<string, string>) {
  const headers: Record<string, string> = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
  if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; headers.origin = BASE; }
  const response = await fetch(BASE + path, { method: form ? 'POST' : 'GET', headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' });
  for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(';'); const i = pair!.indexOf('='); jar.set(pair!.slice(0, i), pair!.slice(i + 1)); }
  return { status: response.status, location: response.headers.get('location'), text: await response.text() };
}
const csrfOf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
const flashOf = (page: string) => strip(/<p class="notice" role="status">([\s\S]*?)<\/p>/.exec(page)?.[1] ?? /<section class="errors"[\s\S]*?<ul>([\s\S]*?)<\/ul>/.exec(page)?.[1] ?? '');
async function post(path: string, form: Record<string, string>, csrf: string) {
  const response = await http(path, { ...form, csrf });
  const next = response.location ? await http(response.location) : response;
  log(`   POST ${path.replace(/[0-9a-f-]{36}/g, '<id>')} → ${response.status}${flashOf(next.text) ? `: ${flashOf(next.text)}` : ''}`);
  return next.text;
}
const runState = (page: string) => strip(/<section aria-labelledby="run">([\s\S]*?)<\/section>/.exec(page)?.[1] ?? '');

// ---------------------------------------------------------------- fakes
/** One invented feed with three stories and their article pages. */
async function fakeWeb() {
  const stories = [['volcano', 'Volcano forecast revised for the northern islands'], ['comet', 'Comet passes close to the moon'], ['bakery', 'Bakery opens a second branch downtown']];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://web.example.test');
    if (url.pathname === '/rss.xml') {
      res.setHeader('content-type', 'application/rss+xml');
      return res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Invented Science Desk</title><link>https://feed.example.test/</link>
        ${stories.map(([slug, title], i) => `<item><guid>${slug}</guid><title>${title}</title><link>https://story.example.test/${slug}</link>
        <pubDate>${new Date(Date.now() - (90 + i * 10) * 60_000).toUTCString()}</pubDate><description>${title}.</description></item>`).join('')}</channel></rss>`);
    }
    const story = stories.find(([slug]) => url.pathname === `/${slug}`);
    if (story) { res.setHeader('content-type', 'text/html'); return res.end(`<html><head><title>${story[1]}</title></head><body><article><h1>${story[1]}</h1>${`<p>${story[1]}: an invented report with figures, context and quotes from invented people. </p>`.repeat(40)}</article></body></html>`); }
    res.statusCode = 404; res.end('Not found');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

/** Invented people on both networks: reactions to one story, a festival topic, and everyday chatter. */
function invent(social: FakeSocial) {
  let n = 0;
  const bsky = (handle: string, text: string, link?: string) => {
    const at = recent(30 + ++n);
    return { post: { uri: `at://did:plc:${handle}/app.bsky.feed.post/demo${n}`, cid: `invented-cid-demo-${n}`,
      author: { did: `did:plc:${handle}`, handle: `${handle}.example.test`, displayName: `${handle} (invented)` },
      record: { text, createdAt: at, langs: ['en'], ...(link ? { facets: [{ index: { byteStart: 0, byteEnd: 4 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: link }] }] } : {}) },
      indexedAt: at, likeCount: n % 7, repostCount: n % 3, replyCount: 0, quoteCount: 0, labels: [] as Array<{ val: string }>, viewer: {} } };
  };
  const masto = (id: number, handle: string, text: string, extra: Record<string, unknown> = {}) => ({ id: String(id), uri: `https://social.example.test/users/${handle}/statuses/${id}`,
    url: `https://social.example.test/@${handle}/${id}`, account: { id: String(id), acct: `${handle}.example.test`, display_name: `${handle} (invented)` },
    content: `<p>${text}</p>`, created_at: recent(20 + id % 50), favourites_count: id % 5, reblogs_count: 0, replies_count: 0, sensitive: false, spoiler_text: '',
    visibility: 'public', language: 'en', media_attachments: [], card: null, in_reply_to_id: null, ...extra });
  social.bsky = [
    bsky('ana', 'Honestly the volcano forecast revision looks rushed to me', 'https://story.example.test/volcano'),
    bsky('ben', 'Reading about the volcano forecast for the islands tonight, worth a look', 'https://story.example.test/volcano'),
    bsky('cy', 'The volcano forecast thread from the observatory is the clearest explainer', 'https://story.example.test/volcano?utm_source=invented'),
    ...['dee', 'eli', 'fin', 'gia'].map((h, i) => bsky(h, `Harbor lantern festival photos are everywhere tonight, set ${i + 1} is lovely`)),
    ...Array.from({ length: 14 }, (_, i) => bsky(`chat${i}`, `Invented chatter number ${i} about breakfast plans, the weather and a slow train`)),
  ] as unknown as typeof social.bsky;
  social.mastodon = [
    masto(301, 'hal', 'Volcano forecast revisions like this one deserve a careful read <a href="https://story.example.test/volcano">story</a>'),
    masto(302, 'ivy', 'Between us the volcano forecast team is in real trouble <a href="https://story.example.test/volcano">story</a>', { visibility: 'private' }),
    masto(303, 'jo', 'Harbor lantern festival crowd near the pier tonight, take care out there', { sensitive: true, spoiler_text: 'Invented warning: crowds' }),
    masto(304, 'kai', 'Harbor lantern festival boats drifting past the old lighthouse, lovely evening'),
  ] as unknown as typeof social.mastodon;
  social.pageSize = 50;
}

let t: TestDb | undefined, server: ReturnType<typeof serve> | undefined, jobs: { stop: () => Promise<void> } | undefined;
let social: FakeSocial | undefined, web: Awaited<ReturnType<typeof fakeWeb>> | undefined, models: FakeServer | undefined;
await mkdir(out, { recursive: true });
try {
  log(`Lightcone Forest v6 social signals demo, ${new Date().toISOString()}`);
  log('1. Fakes on loopback');
  web = await fakeWeb(); models = await fakeSignalServer(); social = await new FakeSocial().start(); invent(social);
  log(`   feed.example.test and story.example.test → 127.0.0.1:${web.port}; Bluesky and Mastodon fakes; models on ${models.url}`);
  const network: SocialDeps = { ...social.deps,
    fetchFn: async (input, init) => {
      const url = new URL(input);
      if (['feed.example.test', 'story.example.test'].includes(url.hostname)) return fetch(`http://127.0.0.1:${web!.port}${url.pathname}${url.search}`, init);
      return social!.deps.fetchFn!(input, init);
    } };

  log('2. Core on a scratch database, job runner in-process with no crontab');
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  t = await setupTestDb();
  const user = await createWorkspaceUser(t.systemDb, 'Signals demo', 'signals-reader');
  const setup = await withSystem(t.systemDb, db => inviteUser(db, user.slug, EMAIL));
  const config = { ...readConfig(), db: t.config, host: '127.0.0.1', port: PORT, publicBaseUrl: BASE };
  const enrich = enrichFor(models.url);
  const runner = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, { network, enrich }));
  jobs = runner;
  const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, network, { enrich, jobsEnabled: runner.active });
  await new Promise<void>(resolve => { server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: PORT }, () => resolve()); });
  log(`   database ${t.name}; core on ${BASE}`);

  log('3. Sign in, add the feed, connect Bluesky and Mastodon');
  const setupPage = await http(`/setup/${setup}`);
  await http(`/setup/${setup}`, { csrf: csrfOf(setupPage.text), password: PASSWORD });
  const csrf = csrfOf((await http('/today')).text);
  await post('/sources/discover', { url: 'https://feed.example.test/rss.xml' }, csrf);
  await post('/sources/add', { choice: '0', folder: 'Science' }, csrf);
  await post('/social/connect/bluesky', { identity: 'alice.example.test', secret: APP_PASSWORD }, csrf);
  await post('/social/connect/mastodon', { identity: 'https://social.example.test', secret: MASTODON_TOKEN }, csrf);
  await save('01-sources.html', (await http('/sources')).text);

  log(`4. Make the edition for ${today} (the fake posts were first seen today)`);
  const pressed = await http('/runs', { csrf, day: today });
  log(`   POST /runs → ${pressed.status}`);
  const started = Date.now();
  let previous = '';
  for (;;) {
    const page = (await http(pressed.location!)).text;
    const state = runState(page);
    if (state !== previous) { log(`   +${((Date.now() - started) / 1000).toFixed(1)}s ${state.slice(0, 700)}`); previous = state; }
    if (!/http-equiv="refresh"/.test(page)) { await save('02-today-done.html', page); break; }
    if (Date.now() - started > 180_000) throw new Error('The run did not finish within three minutes.');
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  log('5. The edition and its social trace');
  const editions = (await http('/editions')).text;
  const editionPath = /href="(\/editions\/[0-9a-f-]{36})"/.exec(editions)?.[1];
  if (!editionPath) throw new Error('No edition was listed.');
  const edition = (await http(editionPath)).text;
  await save('03-edition.html', edition);
  const article = /<article[^>]*>([\s\S]*?)<\/article>/.exec(edition)?.[1] ?? '';
  log(`   summary: ${strip(article.split('\n')[2] ?? '')}`);
  for (const m of article.matchAll(/<p>Reactions: ([\s\S]*?)<\/p>/g)) log(`   reactions: ${strip(m[1]!)}`);
  for (const m of article.matchAll(/<h3>([^<]+)<\/h3>\n<p>([^<]+)<\/p>/g)) log(`   topic: ${strip(m[1]!)} — ${strip(m[2]!)}`);
  log(`   "Social signals" trace section: ${/<h2>Social signals<\/h2>/.test(edition)}; non-public text anywhere on the page: ${/Between us|crowd near the pier/.test(edition)}`);

  log('6. Edition settings: the Social signals fieldset');
  const settings = (await http('/settings/edition')).text;
  await save('04-settings.html', settings);
  log(`   fieldset present: ${/<legend>Social signals<\/legend>/.test(settings)}; per-feed weights: ${(settings.match(/name="feedweight:/g) ?? []).length}`);

  log('7. Like a topic');
  const like = [...article.matchAll(/href="([^"]*\/f\/[^"]+)"/g)].map(m => m[1]!).find(href => {
    const token = new URL(href, BASE).pathname.split('/f/')[1] ?? '';
    return verifyLinkToken(config.linkSecret, token)?.action === 'like_topic';
  });
  if (!like) throw new Error('No topic link in the edition.');
  const path = new URL(like, BASE).pathname;
  const confirm = (await http(path)).text;
  await save('05-topic-like-confirm.html', confirm);
  const saved = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
  const savedText = await saved.text();
  await save('06-topic-like-saved.html', savedText);
  const event = (await sql<{ theme_text: string; n: number }>`select theme_text, cardinality(topic_embedding) as n from preference_event where kind='like_topic'`.execute(t.systemDb)).rows[0];
  log(`   ${strip(confirm)} → ${strip(savedText)}; stored: "${event?.theme_text}" with a ${event?.n}-dimension centroid`);

  log('8. Safety checks');
  log(`   social fake unexpected destinations: ${social.unexpected.length}; model fake chat calls: ${chatCalls(models)}; total model fake requests: ${models.requests.length}`);
  log(`   the core was given only ${models.url} for models; LF_WAYBACK_FALLBACK=${process.env.LF_WAYBACK_FALLBACK}`);
} catch (error) {
  log('DEMO FAILED:', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
} finally {
  log('9. Stop everything');
  if (jobs) { await jobs.stop(); log('   job runner stopped'); }
  if (server) { const s = server; if ('closeAllConnections' in s) s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); log('   core stopped'); }
  if (web) await web.close();
  if (models) await models.close();
  if (social) await social.close();
  log('   fakes stopped');
  if (t) { const name = t.name; await teardownTestDb(t); log(`   scratch database ${name} dropped`); }
  await writeFile(`${out}demo.log`, `${lines.join('\n')}\n`);
}
