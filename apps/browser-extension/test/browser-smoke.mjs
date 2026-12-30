// Firefox headless smoke test: fixture pages → extension → a local fake core.
// Nothing contacts Reddit, Instagram or any other site: the capture tab is
// answered from test/fixtures and every other non-loopback request hits a dead
// proxy.
//
//   node apps/browser-extension/test/browser-smoke.mjs     (FIREFOX_BIN overrides the binary)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { ingestItemSchema } from '../../../packages/schema/src/index.ts';
import { launchFirefox, until } from './firefox.mjs';

const TOKEN = `gf_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v'}`;
assert.equal(TOKEN.length, 46);

// A fake core: validates every item with the core's own schema and records the batches.
const batches = [];
const requests = [];
let offline = false;
const core = createServer((req, res) => {
  if (offline) { req.socket.destroy(); return; }
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method !== 'POST' || req.url !== '/api/v1/ingest') return reply(404, { error: 'not found' });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { error: 'unauthorized' });
    const envelope = JSON.parse(body);
    if (!envelope.items?.length) return reply(400, { error: 'items: Too small: expected array to have >=1 items' });
    const errors = [];
    envelope.items.forEach((item, index) => {
      const parsed = ingestItemSchema.safeParse(item);
      if (!parsed.success) errors.push({ index, error: JSON.stringify(parsed.error.issues) });
    });
    batches.push({ at: Date.now(), source: envelope.source, items: envelope.items, errors });
    reply(200, { accepted: envelope.items.length - errors.length, updated: 0, rejected: errors.length, errors });
  });
});
core.listen(0, '127.0.0.1');
await once(core, 'listening');
const coreOrigin = `http://127.0.0.1:${core.address().port}`;

const R = 'https://www.reddit.com';
function route(href) {
  const url = new URL(href);
  if (url.hostname === 'www.instagram.com') {
    if (url.pathname === '/') {
      if (url.searchParams.has('expanded')) return 'instagram-expanded.html';
      if (url.searchParams.has('unrecognized')) return 'instagram-unrecognized.html';
      if (url.searchParams.has('language')) return 'instagram-language.html';
      return 'instagram-home.html';
    }
    return 'instagram-excluded.html';
  }
  if (url.hostname === 'www.reddit.com') {
    if (url.pathname === '/' || url.pathname === '/new/') return 'home.html';
    if (/^\/r\/FixtureGarden\/(?:new\/|hot\/)?$/.test(url.pathname)) return 'listing.html';
    if (url.pathname.startsWith('/r/FixtureGarden/comments/thread1/')) return 'post.html';
    if (url.pathname.startsWith('/r/ExampleGarden/comments/oldthread1/')) return 'old-post.html';
    if (url.pathname === '/r/EmptyFixture/') return 'unrecognized.html';
    return 'excluded.html';
  }
  if (url.hostname === 'old.reddit.com') {
    if (/^\/r\/ExampleGarden\/(?:new\/|hot\/)?$/.test(url.pathname)) return 'old-home.html';
    if (url.pathname.startsWith('/r/ExampleGarden/comments/oldthread1/')) return 'old-post.html';
    if (url.pathname === '/r/EmptyFixture/') return 'unrecognized.html';
    return 'excluded.html';
  }
  return 'excluded.html';
}

const received = () => batches.flatMap(batch => batch.items);
const receivedIds = () => new Set(received().map(item => item.sourceId));
const ff = await launchFirefox({ route });
const step = label => console.log(`· ${label}`);
try {
  const { tab, panel, extensionOrigin } = ff;
  const options = `${extensionOrigin}/options.html`;
  const status = () => ff.value(panel, "await browser.runtime.sendMessage({ kind: 'status' })");
  const text = id => ff.value(panel, `document.getElementById(${JSON.stringify(id)}).textContent`);
  const typeInto = (id, value) => ff.evaluate(panel, `document.getElementById(${JSON.stringify(id)}).value = ${JSON.stringify(value)}`);

  step('pair from the options page; the host permission is requested at runtime');
  await ff.navigate(panel, options);
  assert.equal(await text('paired'), 'Not paired.');
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['http://127.0.0.1/*'] })`), false);
  await typeInto('server', coreOrigin);
  await typeInto('token', TOKEN);
  await typeInto('blocklist', 'r/BlockedFixture\nbad/name!');
  await ff.click(panel, 'button[type=submit]');
  await until('paired', async () => (await text('result')) === 'Saved.');
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['http://127.0.0.1/*'] })`), true);
  assert.equal(await ff.value(panel, "document.getElementById('token').value"), '', 'the token is never shown again');
  assert.deepEqual((await status()).blocklist, ['blockedfixture']);
  const stored = await ff.value(panel, "browser.storage.local.get('settings')");
  assert.equal(stored.settings.token, TOKEN);
  assert.equal(stored.settings.server, coreOrigin);

  step('test connection sends an empty batch that writes nothing');
  await ff.click(panel, '#test');
  await until('connection tested', async () => /^Connected/.test(await text('result')));
  assert.equal(batches.length, 0);

  step('Instagram is off by default and sends nothing');
  assert.equal((await status()).captureReddit, true);
  assert.equal((await status()).captureInstagram, false);
  // Firefox MV3 grants host access for manifest content_scripts matches at install.
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['https://www.instagram.com/*'] })`), true);
  const igOffFromDefault = batches.length;
  await ff.navigate(tab, 'https://www.instagram.com/');
  await until('instagram content script loaded while off', async () => (await status()).connectedTabs >= 1);
  await ff.evaluate(tab, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(batches.length, igOffFromDefault);
  const offDefaultQueue = await ff.value(panel, "browser.storage.local.get('state')");
  assert.ok(!offDefaultQueue.state.queue.some(entry => entry.item.sourcePlatform === 'instagram'),
    'a disabled Instagram content script queues nothing');
  assert.equal((await status()).instagramPosts, 0);

  step('turning Instagram on requests its host permission and captures the home feed');
  await ff.click(panel, '#capture-instagram');
  await until('instagram toggled on', async () => (await status()).captureInstagram === true);
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['https://www.instagram.com/*'] })`), true);
  await ff.navigate(tab, 'https://www.instagram.com/');
  await until('instagram posts captured', () =>
    ['Invented_01-a', 'Invented_02-b', 'Invented_03-c'].every(id => receivedIds().has(id)), { timeout: 25_000 });
  assert.ok(!receivedIds().has('Invented_05-e') && !receivedIds().has('Invented_06-f') &&
    !receivedIds().has('Invented_07-g') && !receivedIds().has('Invented_08-h'));
  const ig = Object.fromEntries(received().filter(entry => entry.sourcePlatform === 'instagram').map(entry => [entry.sourceId, entry]));
  assert.equal(Object.keys(ig).length, 3);
  const normal = ig['Invented_01-a'];
  assert.equal(normal.type, 'note');
  assert.equal(normal.url, 'https://www.instagram.com/p/Invented_01-a/');
  assert.deepEqual(normal.actor, { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/' });
  assert.equal(normal.content, 'An invented long caption about a quiet garden at dawn,');
  assert.equal(normal.published, '2026-12-29T14:30:00.000Z');
  assert.deepEqual(normal.capture.altText, ['May be an image of an invented garden.']);
  assert.equal(normal.capture.links, undefined);
  assert.equal(normal.engagement, undefined);
  const carousel = ig['Invented_02-b'];
  assert.equal(carousel.actor.handle, 'example.painter');
  assert.deepEqual(carousel.capture.altText, [
    'May be an image of three invented paintbrushes.',
    'A manual alt text with a mention for the second invented slide.',
    'May be a video of a third invented slide.',
  ]);
  assert.deepEqual(carousel.engagement, { likes: 2345, comments: 12 });
  assert.equal(carousel.capture.links, undefined);
  const linked = ig['Invented_03-c'];
  assert.deepEqual(linked.capture.links, ['https://example.invalid/invented-story', 'https://example.test/field-notes?x=1']);
  assert.deepEqual(linked.engagement, { likes: 13, comments: 3 });
  assert.deepEqual(linked.capture.altText, ['An image of two invented links.']);
  const instagramJson = JSON.stringify(Object.values(ig));
  for (const forbidden of ['example.tagged', 'example.othertagged', 'example.commenter', 'example.liker',
    'must never be captured', 'An invented tagged avatar', 'profile picture', 'Liked by', 'example.invalid/media-',
    'Fixture Place', 'Invented Audio Track', 'Invented Display Name', 'Invented Place', 'alpha.fixture',
    'beta.fixture', 'gamma.fixture', 'Invented Painter', 'Invented Studio', 'one.fixture', 'two.fixture',
    'three.fixture', 'manual.fixture', 'Invented Creator', 'Invented Link Author', 'link.fixture', '@']) {
    assert.ok(!instagramJson.includes(forbidden), forbidden);
  }

  step('expanding the Instagram caption sends the longer caption');
  await ff.navigate(tab, 'https://www.instagram.com/?expanded=1');
  await until('expanded instagram caption', () => received().some(entry =>
    entry.sourceId === 'Invented_01-a' && entry.content.includes('keeps going past the truncation point')), { timeout: 25_000 });
  const expanded = received().filter(entry => entry.sourceId === 'Invented_01-a').at(-1);
  assert.equal(expanded.content,
    'An invented long caption about a quiet garden at dawn, with a second sentence that keeps going past the truncation point.');

  step('single-page navigation away from the Instagram home feed stops capture');
  await ff.navigate(tab, 'https://www.instagram.com/');
  await ff.evaluate(tab, `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  await ff.evaluate(tab, `(() => {
    history.pushState({}, '', '/p/Invented_01-a/');
    const clone = document.querySelector('article').cloneNode(true);
    const link = [...clone.querySelectorAll('a[href^="/p/"]')].find(a => a.getAttribute('href').startsWith('/p/Invented_01-a/'));
    link.setAttribute('href', '/p/SpaPost_99-z/');
    document.querySelector('main').append(clone);
  })()`);
  await delay(1400);
  await ff.evaluate(tab, `(() => {
    history.pushState({}, '', '/example.photographer/');
    const clone = document.querySelector('article').cloneNode(true);
    const link = [...clone.querySelectorAll('a[href^="/p/"]')].find(a => a.getAttribute('href').startsWith('/p/Invented_01-a/'));
    link.setAttribute('href', '/p/SpaTwo_98-y/');
    document.querySelector('main').append(clone);
  })()`);
  await delay(1400);
  const spaQueue = await ff.value(panel, "browser.storage.local.get('state')");
  for (const id of ['SpaPost_99-z', 'SpaTwo_98-y']) {
    assert.ok(!receivedIds().has(id), `${id} is not captured after SPA navigation`);
    assert.ok(!spaQueue.state.queue.some(entry => entry.item.sourceId === id), `${id} is not queued after SPA navigation`);
  }

  step('unrecognized Instagram markup warns for Instagram, not Reddit');
  await ff.navigate(tab, 'https://www.instagram.com/?unrecognized=1');
  await until('instagram rules warning', async () => (await status()).rulesWarningSites?.includes('instagram'), { timeout: 10_000 });
  assert.equal(await ff.value(panel, 'browser.action.getBadgeText({})'), '!');
  await ff.navigate(panel, `${extensionOrigin}/popup.html`);
  await until('popup shows Instagram warning', async () => /^Instagram’s page layout/.test(await text('warning')));
  await ff.navigate(tab, 'https://www.instagram.com/');
  await until('instagram warning cleared', async () => !(await status()).rulesWarning, { timeout: 10_000 });
  await ff.navigate(panel, options);

  step('non-English Instagram sends nothing and shows the language warning');
  await until('instagram queue drained before language', async () => (await status()).queued === 0, { timeout: 25_000 });
  const beforeLanguage = batches.length;
  await ff.navigate(tab, 'https://www.instagram.com/?language=fr');
  await until('language warning shown', async () => {
    const current = await status();
    return current.rulesWarningSites?.includes('instagram') && current.rulesLanguageSites?.includes('instagram');
  }, { timeout: 10_000 });
  await ff.navigate(panel, `${extensionOrigin}/popup.html`);
  await until('popup shows language warning', async () =>
    (await text('warning')) === 'Instagram capture only works with Instagram set to English for now, so nothing from it is being sent.');
  assert.equal(batches.length, beforeLanguage);
  await ff.navigate(tab, 'https://www.instagram.com/');
  await until('language warning cleared', async () => !(await status()).rulesWarning, { timeout: 10_000 });
  await ff.navigate(panel, options);

  step('home feed: only visible, allowed posts are captured, without authors');
  await ff.navigate(tab, `${R}/`);
  await until('first batch', () => ['t3_home1', 't3_home2', 't3_home3'].every(id => receivedIds().has(id)), { timeout: 20_000 });
  assert.deepEqual([...new Set(received().filter(entry => entry.sourcePlatform === 'reddit').map(entry => entry.sourceId))].sort(),
    ['t3_home1', 't3_home2', 't3_home3']);
  const home = Object.fromEntries(received().map(item => [item.sourceId, item]));
  assert.equal(home.t3_home1.url, `${R}/r/FixtureGarden/comments/home1/`);
  assert.equal(home.t3_home1.title, 'An invented self post');
  assert.equal(home.t3_home1.content, 'Invented body text ☕');
  assert.equal(home.t3_home1.published, '2026-12-10T08:00:00.123Z');
  assert.deepEqual(home.t3_home1.engagement, { score: 42, comments: 7 });
  assert.equal(home.t3_home1.capture.outboundUrl, undefined, 'a self post links to itself, not outbound');
  assert.equal(home.t3_home2.capture.outboundUrl, 'https://example.test/invented-article');
  assert.deepEqual(home.t3_home2.engagement, { score: -3, comments: 0 });
  assert.equal(home.t3_home3.capture.outboundUrl, undefined, 'Reddit-hosted media is not an outbound link');

  step('scrolling captures the post that comes into view');
  await ff.evaluate(tab, 'window.scrollTo(0, document.body.scrollHeight)');
  await until('scrolled post', () => receivedIds().has('t3_below1'), { timeout: 20_000 });

  step('a post added later by the page is captured once it renders');
  await ff.evaluate(tab, `(() => {
    const post = document.createElement('shreddit-post');
    for (const [name, value] of Object.entries({ id: 't3_late1', permalink: '/r/FixtureGarden/comments/late1/x/',
      'subreddit-prefixed-name': 'r/FixtureGarden', score: '2', 'comment-count': '0' })) post.setAttribute(name, value);
    document.querySelector('shreddit-feed').append(post);
    setTimeout(() => post.setAttribute('post-title', 'A late fixture post'), 300);
  })()`);
  await until('late post', () => receivedIds().has('t3_late1'), { timeout: 20_000 });

  step('subreddit listing: posts from other subreddits are refused');
  await ff.navigate(tab, `${R}/r/FixtureGarden/new/`);
  await until('listing post', () => receivedIds().has('t3_list1'), { timeout: 20_000 });
  assert.ok(!receivedIds().has('t3_list2'));

  step('post page: the post and visible comments, nested, without skipped ones');
  await ff.navigate(tab, `${R}/r/FixtureGarden/comments/thread1/an_invented_thread/?sort=top`);
  await until('comments queued', async () => (await status()).comments >= 3);
  await ff.evaluate(tab, 'window.scrollTo(0, document.body.scrollHeight)');
  await until('thread synced', () => ['t3_thread1', 't1_top1', 't1_reply1', 't1_deep1', 't1_below1'].every(id => receivedIds().has(id)),
    { timeout: 25_000 });
  const thread = Object.fromEntries(received().map(item => [item.sourceId, item]));
  assert.deepEqual(thread.t1_top1.thread, { root: 't3_thread1', parent: 't3_thread1' });
  assert.deepEqual(thread.t1_reply1.thread, { root: 't3_thread1', parent: 't1_top1' });
  assert.deepEqual(thread.t1_deep1.thread, { root: 't3_thread1', parent: 't1_reply1' });
  assert.equal(thread.t1_deep1.content, 'An invented deeper reply.');
  assert.equal(thread.t1_deep1.url, `${R}/r/FixtureGarden/comments/thread1/_/deep1/`);
  assert.deepEqual(thread.t1_deep1.engagement, { score: -1 });
  for (const id of ['t1_mod1', 't1_modreply', 't1_deleted1', 't1_removed1', 't1_collapsed1', 't1_undercollapsed']) {
    assert.ok(!receivedIds().has(id), `${id} is skipped`);
  }

  step('old Reddit: old.reddit.com listing and www old-design comments capture in the same shape');
  await ff.navigate(tab, 'https://old.reddit.com/r/ExampleGarden/new/');
  await until('old listing', () => ['t3_oldhome1', 't3_oldhome2'].every(id => receivedIds().has(id)), { timeout: 20_000 });
  const oldHome = Object.fromEntries(received().map(item => [item.sourceId, item]));
  assert.equal(oldHome.t3_oldhome1.url, `${R}/r/ExampleGarden/comments/oldhome1/`);
  assert.equal(oldHome.t3_oldhome1.title, 'An invented old link post');
  assert.equal(oldHome.t3_oldhome1.published, '2026-12-10T08:00:00.000Z');
  assert.deepEqual(oldHome.t3_oldhome1.engagement, { score: 42, comments: 7 });
  assert.equal(oldHome.t3_oldhome1.capture.outboundUrl, 'https://example.test/old-article');
  assert.equal(oldHome.t3_oldhome2.content, undefined, 'collapsed listing self text is not taken');
  assert.equal(oldHome.t3_oldhome2.capture.outboundUrl, undefined);
  for (const id of ['t3_oldpromo1', 't3_oldnsfw1', 't3_oldspoil1', 't3_oldcross1', 't3_oldblock1']) {
    assert.ok(!receivedIds().has(id), `${id} is skipped`);
  }
  await delay(5500);
  assert.equal((await status()).rulesWarning, false, 'an old-Reddit page with posts does not warn');

  await ff.navigate(tab, `${R}/r/ExampleGarden/comments/oldthread1/an_invented_old_thread/?sort=top`);
  await until('old comments', () => ['t3_oldthread1', 't1_oldtop1', 't1_oldreply1', 't1_olddeep1']
    .every(id => receivedIds().has(id)), { timeout: 25_000 });
  const oldThread = Object.fromEntries(received().map(item => [item.sourceId, item]));
  assert.equal(oldThread.t3_oldthread1.content, "The old thread's invented body.");
  assert.equal(oldThread.t3_oldthread1.published, '2026-12-10T07:00:00.000Z');
  assert.equal(oldThread.t3_oldthread1.capture.outboundUrl, undefined);
  assert.deepEqual(oldThread.t1_oldtop1.thread, { root: 't3_oldthread1', parent: 't3_oldthread1' });
  assert.equal(oldThread.t1_oldtop1.content, 'An invented old top-level comment.');
  assert.deepEqual(oldThread.t1_oldtop1.engagement, { score: 10 });
  assert.deepEqual(oldThread.t1_oldreply1.thread, { root: 't3_oldthread1', parent: 't1_oldtop1' });
  assert.deepEqual(oldThread.t1_olddeep1.thread, { root: 't3_oldthread1', parent: 't1_oldreply1' });
  assert.equal(oldThread.t1_olddeep1.content, 'An invented old deeper reply.');
  assert.equal(oldThread.t1_olddeep1.url, `${R}/r/ExampleGarden/comments/oldthread1/_/olddeep1/`);
  assert.deepEqual(oldThread.t1_olddeep1.engagement, { score: -1 });
  for (const id of ['t1_oldmod1', 't1_oldmodreply', 't1_oldsticky1', 't1_oldundersticky1', 't1_oldcollapsed1',
    't1_oldundercollapsed1', 't1_olddeleted1', 't1_oldremoved1', 't1_oldhidden1', 't1_oldhidden2']) {
    assert.ok(!receivedIds().has(id), `${id} is skipped`);
  }
  assert.equal((await status()).rulesWarning, false);
  await until('old captures drained', async () => (await status()).queued === 0, { timeout: 20_000 });

  step('excluded routes and hosts are never read, including single-page navigation');
  const before = await status();
  for (const path of ['/user/fixture-user/', '/message/inbox/', '/chat', '/notifications', '/settings/', '/submit',
    '/search/?q=fixture', '/r/FixtureGarden/about/', '/r/FixtureGarden/wiki/', '/r/popular/', '/mod/queue']) {
    await ff.navigate(tab, R + path);
    await delay(400);
  }
  for (const href of ['https://old.reddit.com/user/fixture-user/', 'https://old.reddit.com/r/FixtureGarden/about/',
    'https://sh.reddit.com/']) {
    await ff.navigate(tab, href);
    await delay(400);
  }
  for (const path of ['/explore/', '/reel/InventedReel_1/', '/p/OutOfScope_1/', '/example.photographer/',
    '/stories/example.photographer/1/', '/direct/inbox/', '/accounts/edit/', '/notifications/', '/reels/']) {
    await ff.navigate(tab, 'https://www.instagram.com' + path);
    await delay(400);
  }
  assert.ok(!receivedIds().has('Excluded_99-z'), 'out-of-scope Instagram article is never captured');
  await ff.navigate(tab, `${R}/`);
  await delay(500);
  await ff.evaluate(tab, `(() => {
    history.pushState({}, '', '/user/fixture-user/');
    const post = document.createElement('shreddit-post');
    for (const [name, value] of Object.entries({ id: 't3_spa1', permalink: '/r/FixtureGarden/comments/spa1/x/', 'post-title': 'After pushState',
      'subreddit-prefixed-name': 'r/FixtureGarden', score: '1', 'comment-count': '0' })) post.setAttribute(name, value);
    document.querySelector('shreddit-feed').prepend(post);
  })()`);
  await delay(2500);
  const after = await status();
  assert.deepEqual([after.posts, after.comments, after.instagramPosts],
    [before.posts, before.comments, before.instagramPosts]);

  step('unrecognized markup on a supported page turns the badge amber and sends nothing');
  await ff.navigate(tab, `${R}/r/EmptyFixture/`);
  await until('rules warning', async () => (await status()).rulesWarning, { timeout: 10_000 });
  assert.equal(await ff.value(panel, 'browser.action.getBadgeText({})'), '!');
  await ff.navigate(tab, `${R}/`);
  await until('warning cleared', async () => !(await status()).rulesWarning);

  step('offline: captures wait in the queue and sync once the server is back');
  await until('queue drained', async () => (await status()).queued === 0, { timeout: 20_000 });
  offline = true;
  const offlineFrom = batches.length;
  await ff.navigate(tab, `${R}/r/FixtureGarden/hot/`);
  await until('sync failed', async () => /^Server unreachable/.test((await status()).lastResult), { timeout: 20_000 });
  assert.ok((await status()).queued >= 1);
  assert.equal(batches.length, offlineFrom);
  offline = false;
  await until('queue drained after reconnecting', async () => (await status()).queued === 0, { timeout: 30_000 });
  assert.ok(batches.slice(offlineFrom).some(batch => batch.items.some(item => item.sourceId === 't3_list1')));

  step('Instagram off removes its permission, purges queued Instagram items, leaves Reddit items alone, and stops sending');
  await ff.navigate(panel, options);
  assert.equal(await ff.value(panel, "document.getElementById('capture-instagram').checked"), true);
  offline = true;
  await ff.navigate(tab, 'https://www.instagram.com/?expanded=1');
  await until('instagram queued offline', async () => {
    const queued = await ff.value(panel, "browser.storage.local.get('state')");
    return queued.state.queue.some(entry => entry.item.sourcePlatform === 'instagram');
  }, { timeout: 15_000 });
  await ff.navigate(tab, `${R}/r/FixtureGarden/hot/`);
  await until('both sites queued offline', async () => {
    const queued = await ff.value(panel, "browser.storage.local.get('state')");
    return queued.state.queue.some(entry => entry.item.sourcePlatform === 'instagram') &&
      queued.state.queue.some(entry => entry.item.sourcePlatform !== 'instagram');
  }, { timeout: 15_000 });
  await ff.click(panel, '#capture-instagram');
  await until('instagram toggled off', async () => (await status()).captureInstagram === false);
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['https://www.instagram.com/*'] })`), false);
  const afterOffQueue = await ff.value(panel, "browser.storage.local.get('state')");
  assert.ok(!afterOffQueue.state.queue.some(entry => entry.item.sourcePlatform === 'instagram'),
    'queued Instagram items are purged');
  assert.ok(afterOffQueue.state.queue.some(entry => entry.item.sourcePlatform !== 'instagram'),
    'queued Reddit items are left alone');
  offline = false;
  await until('reddit item still syncs with instagram off', async () => (await status()).queued === 0, { timeout: 30_000 });
  await ff.click(panel, '#capture-instagram');
  await until('instagram toggled on again', async () => (await status()).captureInstagram === true);
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['https://www.instagram.com/*'] })`), true);
  await ff.value(panel, `browser.runtime.sendMessage({ kind: 'site', site: 'instagram', enabled: false })`);
  await until('instagram disabled without removing permission', async () => (await status()).captureInstagram === false);
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['https://www.instagram.com/*'] })`), true,
    'the host permission remains, but the site toggle is off');
  const igOffFrom = batches.length;
  await ff.navigate(tab, 'https://www.instagram.com/');
  await until('instagram content script loaded while toggled off', async () => (await status()).connectedTabs >= 1);
  await ff.evaluate(tab, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const toggledOffQueue = await ff.value(panel, "browser.storage.local.get('state')");
  assert.ok(!toggledOffQueue.state.queue.some(entry => entry.item.sourcePlatform === 'instagram'),
    'nothing from toggled-off Instagram is queued');
  assert.equal(batches.length, igOffFrom, 'nothing is sent from a toggled-off Instagram');
  await ff.navigate(tab, `${R}/new/`);
  await until('reddit captured with Instagram off', () => batches.slice(igOffFrom).some(batch =>
    batch.items.some(entry => entry.sourcePlatform === 'reddit')), { timeout: 25_000 });
  await ff.value(panel, `browser.permissions.remove({ origins: ['https://www.instagram.com/*'] })`);

  step('options turns Instagram off when its permission was revoked outside');
  await ff.navigate(panel, options);
  await ff.click(panel, '#capture-instagram');
  await until('instagram on before revoke', async () => (await status()).captureInstagram === true);
  assert.equal(await ff.value(panel, `browser.permissions.contains({ origins: ['https://www.instagram.com/*'] })`), true);
  assert.equal(await ff.value(panel, `browser.permissions.remove({ origins: ['https://www.instagram.com/*'] })`), true);
  const missing = await status();
  assert.equal(missing.captureInstagram, false);
  assert.equal(missing.instagramPermissionMissing, true);
  await ff.navigate(panel, options);
  await until('options shows instagram off after revoke', async () =>
    (await ff.value(panel, "document.getElementById('capture-instagram').checked")) === false &&
    /no longer has permission/.test(await text('result')));
  const savedOff = await ff.value(panel, "browser.storage.local.get('settings')");
  assert.equal(savedOff.settings.captureInstagram, false);

  step('pause: nothing is captured or queued');
  await ff.navigate(panel, options);
  await ff.click(panel, '#paused');
  await until('paused', async () => (await status()).paused);
  const pausedFrom = batches.length;
  await ff.navigate(tab, `${R}/r/FixtureGarden/comments/thread1/an_invented_thread/`);
  await delay(2500);
  assert.equal((await status()).queued, 0);
  assert.equal(await ff.value(panel, 'browser.action.getBadgeText({})'), 'off');
  await ff.click(panel, '#paused');
  await until('resumed', async () => !(await status()).paused);
  await until('resumed capture queued', async () => (await status()).queued > 0, { timeout: 10_000 });
  await until('resumed capture synced', () => batches.length > pausedFrom, { timeout: 20_000 });

  step('popup shows the counts and the last sync');
  await ff.navigate(panel, `${extensionOrigin}/popup.html`);
  await until('popup filled', async () => (await text('mode')) === 'On');
  assert.equal(Number(await text('posts')), (await status()).posts);
  assert.ok(Number(await text('comments')) >= 4);
  assert.equal(Number(await text('instagram-posts')), (await status()).instagramPosts);
  assert.ok(received().filter(entry => entry.sourcePlatform === 'instagram').length >= 3);
  assert.equal(await text('dropped'), '0');
  assert.match(await text('result'), /^Synced/);

  step('unpair removes the token and the queue');
  await ff.navigate(panel, options);
  offline = true;
  await ff.navigate(tab, `${R}/r/FixtureGarden/new/`);
  await until('queued while offline', async () => (await status()).queued > 0);
  await ff.click(panel, '#unpair');
  await until('unpaired', async () => !(await status()).paired);
  assert.equal((await status()).queued, 0);
  assert.equal((await ff.value(panel, "browser.storage.local.get('settings')")).settings.token, '');
  assert.equal(await text('paired'), 'Not paired.');
  offline = false;
  const unpairedFrom = batches.length;
  await ff.navigate(tab, `${R}/`);
  await delay(3000);
  assert.equal((await status()).queued, 0);
  assert.equal(batches.length, unpairedFrom);

  step('every request was well-formed and carried no cookies or authors');
  assert.ok(batches.every(batch => batch.source === 'browser-capture' && batch.errors.length === 0 && batch.items.length <= 100),
    JSON.stringify(batches.map(batch => batch.errors)));
  assert.ok(requests.every(request => !request.headers.cookie && request.headers.authorization === `Bearer ${TOKEN}`));
  assert.ok(!JSON.stringify(batches).includes('fixture-author'));
  assert.ok(!receivedIds().has('t3_excl1') && !receivedIds().has('t1_excl1') && !receivedIds().has('t3_spa1'));
  for (const id of ['t3_nsfw1', 't3_blur1', 't3_ad1', 't3_promo1', 't3_spoil1', 't3_cross1', 't3_quar1', 't3_block1',
    't3_hidden1', 't3_wrongid', 't3_outside', 't3_oldpromo1', 't3_oldnsfw1', 't3_oldspoil1', 't3_oldcross1', 't3_oldblock1',
    'Invented_05-e', 'Invented_06-f', 'Invented_07-g', 'Invented_08-h', 'Excluded_99-z',
    'SpaPost_99-z', 'SpaTwo_98-y']) {
    assert.ok(!receivedIds().has(id), `${id} is skipped`);
  }
  assert.ok(ff.served.every(url => /^https:\/\/(?:(?:www|old|sh)\.reddit\.com|www\.instagram\.com)\//.test(url)),
    'only fixture URLs were requested by the tab');
  console.log(`Firefox fixtures → extension → fake core passed: ${batches.length} batches, ${received().length} items.`);
} catch (error) {
  console.error(ff.stderr.filter(line => !/NS_ERROR_CONTENT_BLOCKED|Experiment|JSWindowActorChild/.test(line)).slice(-30).join('\n'));
  throw error;
} finally {
  await ff.close();
  core.close();
  core.closeAllConnections();
}
