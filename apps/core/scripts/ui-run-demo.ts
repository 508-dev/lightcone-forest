// v5.1 demo: one button from sign-in to a first edition, with no real service.
//
//   LF_TEST_GREENMAIL=1 IMAP_CA_FILE=<GreenMail test CA> pnpm demo:ui-run
//
// Starts loopback fakes for Hacker News (front page, Firebase, Algolia), a feed
// and article server, Bluesky and Mastodon, and an OpenAI-compatible model
// server; GreenMail must already be running on loopback ports 993/143 (see
// bridges/imap/README.md). The core runs in-process on 127.0.0.1 against a
// scratch lf_test_* database, with its job runner started as `pnpm core` does
// (no crontab). A plain HTTP client signs in, follows the Getting started
// checklist, connects newsletters, presses "Make yesterday's edition", polls
// the run until it ends, opens the edition, creates a feed-reader link and
// fetches the Atom feed. Every page and a log go to var/ui-run-demo/; then
// everything is stopped and the scratch database is dropped.
//
// The fakes are reached through the SSRF guard's injected fetch/resolve hooks,
// which by design can't be set from the environment or a request, so the core
// runs in-process (createApp and startJobs, as apps/core/src/index.ts does).
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from '../test/helpers.ts';
import { FakeSocial, APP_PASSWORD } from '../test/social-fixtures.ts';
import { fakeHn } from '../test/hn-fixtures.ts';
import { fakeModels, enrichFor } from '../test/run-fixtures.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { withSystem } from '../src/db/scope.ts';
import { inviteUser } from '../src/login-auth.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { newsletterHandler } from '../src/newsletters/fetch.ts';
import type { ImapDeps } from '../src/newsletters/process.ts';
import type { SocialDeps } from '../src/social/http.ts';

process.env.LF_WAYBACK_FALLBACK = 'false';
const out = fileURLToPath(new URL('../../../var/ui-run-demo/', import.meta.url));
const PORT = 47822;
const BASE = `http://127.0.0.1:${PORT}`;
const EMAIL = 'demo-reader@example.test', PASSWORD = 'synthetic ui run demo password';
const yesterday = (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); })();
const at = (hour: number) => `${yesterday}T${String(hour).padStart(2, '0')}:00:00Z`;

// ---------------------------------------------------------------- harness
const lines: string[] = [];
const log = (...parts: unknown[]) => { const line = parts.map(String).join(' '); lines.push(line); console.log(line); };
const pages: string[] = [];
const save = async (name: string, body: string) => { pages.push(body); await writeFile(`${out}${name}`, body); };
const strip = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
const jar = new Map<string, string>();
async function http(path: string, form?: Record<string, string>) {
  const headers: Record<string, string> = {cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ')};
  if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; headers.origin = BASE; }
  const response = await fetch(BASE + path, {method: form ? 'POST' : 'GET', headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual'});
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';'); const index = pair!.indexOf('=');
    jar.set(pair!.slice(0, index), pair!.slice(index + 1));
  }
  return {status: response.status, location: response.headers.get('location'), text: await response.text()};
}
const csrfOf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
const flashOf = (page: string) => strip(/<div class="notice notice--ok"[^>]*>\s*<p>([\s\S]*?)<\/p>/.exec(page)?.[1] ?? /<div class="notice"[^>]*>\s*<p>([\s\S]*?)<\/p>/.exec(page)?.[1] ?? /<section class="errors"[\s\S]*?<ul>([\s\S]*?)<\/ul>/.exec(page)?.[1] ?? '');
async function post(path: string, form: Record<string, string>, csrf: string) {
  const response = await http(path, {...form, csrf});
  const next = response.location ? await http(response.location) : response;
  log(`   POST ${path.replace(/[0-9a-f-]{36}/g, '<id>')} → ${response.status}${response.location ? ` ${response.location.replace(/[0-9a-f-]{36}/g, '<id>')}` : ''}${flashOf(next.text) ? `: ${flashOf(next.text)}` : ''}`);
  return next.text;
}
const checklist = (page: string) => (/<h2 id="start">Getting started<\/h2>[\s\S]*?<ol>([\s\S]*?)<\/ol><\/section>/.exec(page)?.[1] ?? '')
  .split(/<\/?(?:li|ul)[^>]*>/).map(strip).filter(Boolean).join('\n   ');
const runState = (page: string) => strip(/<section aria-labelledby="run">([\s\S]*?)<\/section>/.exec(page)?.[1] ?? '');

// ---------------------------------------------------------------- fakes
/** Feeds and articles for invented hosts, served on loopback. */
async function fakeWeb() {
  const requests: string[] = [];
  const article = (n: number) => `<html><head><title>Story ${n}</title></head><body><article><h1>Invented story ${n}</h1>${
    `<p>Invented article ${n} explains a small, careful change to how a public library lends tools, with figures and quotes. </p>`.repeat(40)}</article></body></html>`;
  const server: Server = createServer((req, res) => {
    requests.push(`${req.headers.host}${req.url}`);
    const url = new URL(req.url ?? '/', 'http://web.example.test');
    if (url.pathname === '/rss.xml') {
      res.setHeader('content-type', 'application/rss+xml');
      return res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Invented Library Weekly</title><link>https://feed.example.test/</link>
        ${[1, 2, 3].map(n => `<item><guid>library-${n}</guid><title>Library tool lending, part ${n}</title><link>https://story.example.test/library/${n}</link>
        <pubDate>${new Date(at(6 + n * 3)).toUTCString()}</pubDate><description>Part ${n} of an invented series.</description></item>`).join('')}</channel></rss>`);
    }
    const story = /^\/(?:library\/)?(\d+)$/.exec(url.pathname);
    if (story) { res.setHeader('content-type', 'text/html'); return res.end(article(Number(story[1]))); }
    res.statusCode = 404; res.end('Not found');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as {port: number}).port;
  return {requests, port, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })};
}

/** Two invented newsletters dated yesterday, in a fresh GreenMail folder. */
async function seedMailbox(caFile: string): Promise<string> {
  const script = `
import sys,os,email.message,email.utils,datetime; sys.path.insert(0,'bridges/imap/test'); from test_bridge import bridge
day=datetime.datetime.fromisoformat(sys.argv[1]+'T00:00:00+00:00')
def mail(n,subject,body):
    m=email.message.EmailMessage(); m['From']='Invented Newsletter <editor@news.example.test>'; m['To']='reader@example.test'
    m['Subject']=subject; m['Message-ID']='<ui-run-demo-%d-%s@news.example.test>'%(n,os.urandom(4).hex())
    m['Date']=email.utils.format_datetime(day+datetime.timedelta(hours=9+n)); m.set_content(body); return m.as_bytes()
c=bridge.connect('localhost',993,10,os.environ['IMAP_CA_FILE']); c.login('news','synthetic')
name='UI demo '+os.urandom(4).hex(); c.create(bridge.quote_mailbox(name))
c.append(bridge.quote_mailbox(name),None,None,mail(1,'Invented Transit Notes: night buses return',('A city brings back night buses after a year of trials. Riders, drivers and planners describe what changed and what the service costs. ')*12))
c.append(bridge.quote_mailbox(name),None,None,mail(2,'Invented Repair Letter: fixing kettles',('A volunteer repair cafe documents how it fixes kettles with standard parts, and why manuals matter. ')*12))
c.logout(); print(name)`;
  const {stdout} = await promisify(execFile)('python3', ['-B', '-c', script, yesterday], {env: {...process.env, IMAP_CA_FILE: caFile, IMAP_ALLOW_PRIVATE_HOSTS: '1'}});
  return stdout.trim();
}

let t: TestDb | undefined, server: ReturnType<typeof serve> | undefined, jobs: {stop: () => Promise<void>} | undefined;
let social: FakeSocial | undefined, hn: Awaited<ReturnType<typeof fakeHn>> | undefined, web: Awaited<ReturnType<typeof fakeWeb>> | undefined;
let models: Awaited<ReturnType<typeof fakeModels>> | undefined;
await mkdir(out, {recursive: true});
try {
  log(`Lightcone Forest v5.1 UI run demo, ${new Date().toISOString()}`);
  const caFile = process.env.IMAP_CA_FILE;
  if (process.env.LF_TEST_GREENMAIL !== '1' || !caFile) throw new Error('Set LF_TEST_GREENMAIL=1 and IMAP_CA_FILE, with GreenMail running on loopback (see bridges/imap/README.md).');

  log('1. Fakes on loopback');
  hn = await fakeHn(); web = await fakeWeb(); models = await fakeModels(); social = await new FakeSocial().start();
  const folder = await seedMailbox(caFile);
  log(`   HN front page, Firebase and Algolia on ${hn.origin}`);
  log(`   feed.example.test and story.example.test → 127.0.0.1:${web.port}`);
  log(`   Bluesky and Mastodon fakes on 127.0.0.1:${social.servers.map(s => (s.address() as {port: number}).port).join(', ')}`);
  log(`   models on ${models.url}; GreenMail on localhost:993 with two newsletters dated ${yesterday} in a fresh folder`);
  const network: SocialDeps = {...social.deps,
    resolveFn: async () => [{address: '93.184.216.34', family: 4}],
    fetchFn: async (input, init) => {
      const url = new URL(input);
      if (['feed.example.test', 'story.example.test'].includes(url.hostname))
        return fetch(`http://127.0.0.1:${web!.port}${url.pathname}${url.search}`, init);
      return social!.deps.fetchFn!(input, init);
    }};

  log('2. Core on a scratch database, job runner in-process with no crontab');
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  t = await setupTestDb();
  const user = await createWorkspaceUser(t.systemDb, 'UI run demo', 'demo-reader');
  const setup = await withSystem(t.systemDb, db => inviteUser(db, user.slug, EMAIL));
  const config = {...readConfig(), db: t.config, host: '127.0.0.1', port: PORT, publicBaseUrl: BASE};
  const enrich = enrichFor(models.url);
  const imap: ImapDeps = {allowPrivateHosts: true, caFile, stateRoot: `${out}imap-state`};
  const runner = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, config, {hn: hn.deps, network, enrich,
    newsletters: newsletterHandler(t.systemDb, BASE, imap)}));
  jobs = runner;
  const app = createApp({config, appDb: t.appDb, systemDb: t.systemDb}, network, {...imap, enrich, jobsEnabled: runner.active});
  await new Promise<void>(resolve => { server = serve({fetch: app.fetch, hostname: '127.0.0.1', port: PORT}, () => resolve()); });
  log(`   database ${t.name}; core on ${BASE}; job runner active: ${runner.active}`);

  log('3. Sign in');
  const setupPage = await http(`/setup/${setup}`);
  const first = await http(`/setup/${setup}`, {csrf: csrfOf(setupPage.text), password: PASSWORD});
  log(`   setup link → ${first.status} ${first.location}`);
  await http('/logout', {csrf: csrfOf((await http('/today')).text)});
  const login = await http('/login');
  const signedIn = await http('/login', {csrf: csrfOf(login.text), email: EMAIL, password: PASSWORD, next: ''});
  log(`   sign in → ${signedIn.status} ${signedIn.location}`);
  let today = (await http(signedIn.location!)).text;
  await save('01-today-first-visit.html', today);
  log('   Getting started on first visit:');
  log(`   ${checklist(today)}`);
  const csrf = csrfOf(today);

  log('4. Follow the checklist');
  await post('/sources/hn/subscribe', {}, csrf);
  await post('/sources/discover', {url: 'https://feed.example.test/rss.xml'}, csrf);
  await post('/sources/add', {choice: '0', folder: 'Reading'}, csrf);
  await post('/newsletters', {host: 'localhost', port: '993', user: 'news', password: 'synthetic', folder, markSeen: '1'}, csrf);
  await post('/newsletters/test', {}, csrf);
  await post('/social/connect/bluesky', {identity: 'alice.example.test', secret: APP_PASSWORD}, csrf);
  await save('02-sources.html', (await http('/sources')).text);
  today = (await http('/today')).text;
  await save('03-today-ready.html', today);
  log('   Getting started now:');
  log(`   ${checklist(today)}`);

  log(`5. Press "Make yesterday's edition" (${/id="day" name="day" type="date" value="([^"]+)"/.exec(today)?.[1]})`);
  const pressed = await http('/runs', {csrf, day: /id="day" name="day" type="date" value="([^"]+)"/.exec(today)![1]!});
  log(`   POST /runs → ${pressed.status} ${pressed.location?.replace(/[0-9a-f-]{36}/, '<id>')}`);
  const again = await http('/runs', {csrf, day: yesterday});
  log(`   pressed again → ${again.location === pressed.location ? 'shows the same run' : `different: ${again.location}`}`);

  log('6. Poll the run page until it ends');
  const started = Date.now();
  let previous = '', polls = 0, savedRunning = false;
  for (;;) {
    const page = (await http(pressed.location!)).text; polls++;
    const state = runState(page);
    if (state !== previous) { log(`   +${((Date.now() - started) / 1000).toFixed(1)}s ${state.slice(0, 600)}`); previous = state; }
    const active = /http-equiv="refresh"/.test(page);
    if (active && !savedRunning) { await save('04-today-running.html', page); savedRunning = true; }
    if (!active) { await save('05-today-done.html', page); break; }
    if (Date.now() - started > 180_000) throw new Error('The run did not finish within three minutes.');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  log(`   finished after ${polls} polls; refresh tag present while active: ${savedRunning}; absent after: true`);

  log('7. Open the edition');
  const editions = (await http('/editions')).text;
  await save('06-editions.html', editions);
  const editionPath = /href="(\/editions\/[0-9a-f-]{36})"/.exec(editions)?.[1];
  if (!editionPath) throw new Error('No edition was listed.');
  const edition = await http(editionPath);
  await save('07-edition.html', edition.text);
  log(`   ${strip(/<h1>([\s\S]*?)<\/h1>/.exec(edition.text)?.[1] ?? '')}: ${edition.status}, ${(edition.text.match(/<details>/g) ?? []).length} "Why is this here?" traces`);
  for (const m of edition.text.matchAll(/<summary>Why is this here\? ([^<]+)<\/summary>\s*<p>([^<]+)<\/p>/g)) log(`     ${strip(m[1]!)} — ${strip(m[2]!)}`);

  log('8. Read in a feed reader');
  const reader = await http('/settings/delivery/feed-reader', {csrf, name: 'Demo feed reader'});
  const atomUrl = /id="atom-url" href="([^"]+)"/.exec(reader.text)?.[1];
  if (!atomUrl) throw new Error('No Atom link was shown.');
  await writeFile(`${out}08-feed-reader-created.html`, reader.text.replaceAll(new URL(atomUrl).pathname.split('/')[2]!, '<token shown once>'));
  const atom = await fetch(atomUrl);
  const atomText = await atom.text();
  await writeFile(`${out}09-editions.atom.xml`, atomText);
  log(`   Atom ${atom.status} ${atom.headers.get('content-type')}; ${(atomText.match(/<entry>/g) ?? []).length} entry`);
  const listed = (await http('/settings/delivery')).text;
  log(`   link shown again on the list page: ${listed.includes(new URL(atomUrl).pathname.split('/')[2]!)}`);
  today = (await http('/today')).text;
  await save('10-today-after.html', today);
  log('   Getting started at the end:');
  log(`   ${checklist(today)}`);

  log('9. Safety checks');
  const secrets = [APP_PASSWORD, process.env.LF_SECRETS_KEY!, PASSWORD, new URL(atomUrl).pathname.split('/')[2]!];
  log(`   secrets (app password, LF_SECRETS_KEY, sign-in password, feed token) in saved pages or log: ${[...pages, lines.join('\n')].some(p => secrets.some(s => p.includes(s)))}`);
  log(`   HN fake requests: ${hn.requests.length}; web fake requests: ${web.requests.length}; social fake unexpected destinations: ${social.unexpected.length}`);
  log(`   model fake requests: ${models.requests.length} (no request to any real model endpoint: the core was given only ${models.url})`);
  log(`   LF_WAYBACK_FALLBACK=${process.env.LF_WAYBACK_FALLBACK}; enrich wayback fallback: ${enrich.waybackFallback}`);
} catch (error) {
  log('DEMO FAILED:', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
} finally {
  log('10. Stop everything');
  if (jobs) { await jobs.stop(); log('   job runner stopped'); }
  if (server) { const s = server; if ('closeAllConnections' in s) s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); log('   core stopped'); }
  for (const fake of [hn, web, models]) if (fake) await fake.close();
  if (social) await social.close();
  log('   fakes stopped (GreenMail is left as it was)');
  if (t) { const name = t.name; await teardownTestDb(t); log(`   scratch database ${name} dropped`); }
  await writeFile(`${out}demo.log`, `${lines.join('\n')}\n`);
}
