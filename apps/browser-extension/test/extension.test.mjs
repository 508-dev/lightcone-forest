// Unit tests for the extension's shared modules, in Node with no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ingestItemSchema, REDDIT_DOMAINS } from '../../../packages/schema/src/index.ts';

await import('../scope.js');
await import('../rules.js');
await import('../instagram-rules.js');
await import('../queue.js');
const { GFscope: scope, GFrules: rules, GFinstagramRules: instagramRules, GFqueue: queue } = globalThis;
const R = 'https://www.reddit.com';
globalThis.innerHeight = 900;
globalThis.innerWidth = 1200;

test('route accepts the home feed, subreddit listings and post pages', () => {
  for (const path of ['/', '/best/', '/hot', '/new/', '/top/?t=week', '/rising/', '/?feed=home']) {
    assert.deepEqual(scope.route(R + path), { kind: 'home' }, path);
  }
  for (const path of ['/r/FixtureGarden/', '/r/FixtureGarden', '/r/FixtureGarden/new/', '/r/FixtureGarden/top/?t=day', '/r/fixture_garden/hot']) {
    assert.equal(scope.route(R + path)?.kind, 'listing', path);
  }
  assert.deepEqual(scope.route(`${R}/r/FixtureGarden/comments/abc123/a_slug/?sort=new#c`),
    { kind: 'post', subreddit: 'FixtureGarden', root: 't3_abc123' });
  for (const path of ['/r/FixtureGarden/comments/abc123/', '/r/FixtureGarden/comments/abc123']) {
    assert.equal(scope.route(R + path)?.root, 't3_abc123', path);
    assert.equal('focus' in scope.route(R + path), false, path);
  }
  for (const path of ['/r/FixtureGarden/comments/abc123/slug/def456/', '/r/FixtureGarden/comments/abc123/slug/comment/def456/']) {
    assert.deepEqual(scope.route(R + path),
      { kind: 'post', subreddit: 'FixtureGarden', root: 't3_abc123', focus: 't1_def456' }, path);
  }
  assert.deepEqual(scope.route('https://old.reddit.com/'), { kind: 'home' });
  assert.equal(scope.route('https://old.reddit.com/r/FixtureGarden/new/')?.kind, 'listing');
  assert.deepEqual(scope.route('https://old.reddit.com/r/FixtureGarden/comments/abc123/a_slug/'),
    { kind: 'post', subreddit: 'FixtureGarden', root: 't3_abc123' });
  assert.deepEqual(scope.route('https://old.reddit.com/r/FixtureGarden/comments/abc123/a_slug/def456/'),
    { kind: 'post', subreddit: 'FixtureGarden', root: 't3_abc123', focus: 't1_def456' });
});

test('route rejects every excluded path, host and scheme', () => {
  const excluded = [
    '/user/someone/', '/user/someone/comments/', '/user/someone/m/multi/', '/u/someone/', '/message/inbox/',
    '/message/messages/abc', '/message/compose/', '/chat', '/chat/room/abc', '/notifications', '/notifications/',
    '/settings', '/settings/account', '/settings/privacy/', '/submit', '/submit/', '/r/FixtureGarden/submit',
    '/search/?q=fixture', '/search', '/r/FixtureGarden/search/?q=x', '/mod/queue', '/mod/FixtureGarden/queue/',
    '/r/FixtureGarden/about/', '/r/FixtureGarden/about/modqueue/', '/r/FixtureGarden/about/edit/', '/r/FixtureGarden/wiki/',
    '/r/FixtureGarden/wiki/index', '/r/all/', '/r/popular/', '/r/mod/', '/r/All/new/', '/r/popular/comments/abc/',
    '/r/FixtureGarden/comments/', '/r/FixtureGarden/comments/ABC/', '/r/FixtureGarden/duplicates/abc/', '/r/x/',
    '/r/FixtureGarden/comments/abc/slug/extra/more/', '/login', '/account/', '/prefs/', '/premium', '/coins',
    '/media?url=https://example.test/', '/api/me.json', '/svc/shreddit/feeds', '/best/extra/', '/r/FixtureGarden/controversial/',
    '/subreddits/', '/explore/', '/answers/', '/drafts/', '/saved/', '/report',
  ];
  for (const path of excluded) assert.equal(scope.route(R + path), null, path);
  for (const href of ['https://sh.reddit.com/', 'https://sh.reddit.com/r/FixtureGarden/', 'https://new.reddit.com/',
    'https://np.reddit.com/r/FixtureGarden/', 'http://old.reddit.com/', 'https://reddit.com/', 'http://www.reddit.com/',
    'https://www.reddit.com:8443/', 'https://user:pw@www.reddit.com/', 'https://user:pw@old.reddit.com/',
    'https://www.reddit.com.example.test/', 'https://old.reddit.com.example.test/', 'https://example.test/r/FixtureGarden/',
    'about:blank', 'not a url', '']) {
    assert.equal(scope.route(href), null, href);
  }
});

test('permalinks are canonicalized and must match the id and subreddit', () => {
  const canonical = `${R}/r/FixtureGarden/comments/abc123/`;
  for (const href of ['/r/FixtureGarden/comments/abc123/a_slug/?utm_source=x', '/r/fixturegarden/comments/abc123',
    `${R}/r/FixtureGarden/comments/abc123/slug/#top`, '/r/FixtureGarden/comments/abc123/slug/comment/def/',
    'https://old.reddit.com/r/FixtureGarden/comments/abc123/a_slug/?utm_source=x']) {
    assert.equal(scope.permalink(href, 'FixtureGarden', 't3_abc123'), canonical, href);
  }
  for (const [href, sub, id] of [
    ['/r/FixtureGarden/comments/zzz/', 'FixtureGarden', 't3_abc123'],
    ['/r/OtherFixture/comments/abc123/', 'FixtureGarden', 't3_abc123'],
    ['https://sh.reddit.com/r/FixtureGarden/comments/abc123/', 'FixtureGarden', 't3_abc123'],
    ['https://example.test/r/FixtureGarden/comments/abc123/', 'FixtureGarden', 't3_abc123'],
    ['/r/FixtureGarden/comments/abc123/', 'FixtureGarden', 't1_abc123'],
    ['/r/FixtureGarden/comments/abc123/', 'FixtureGarden', 'abc123'],
    ['/r/FixtureGarden/comments/abc123/', 'bad/name', 't3_abc123'],
    ['/r/FixtureGarden/', 'FixtureGarden', 't3_abc123'],
    ['', 'FixtureGarden', 't3_abc123'],
  ]) assert.equal(scope.permalink(href, sub, id), null, `${href} ${sub} ${id}`);
  assert.equal(scope.commentPermalink('FixtureGarden', 't3_abc123', 't1_def'), `${R}/r/FixtureGarden/comments/abc123/_/def/`);
  assert.equal(scope.commentPermalink('FixtureGarden', 't1_abc123', 't1_def'), null);
});

test('outbound links are external http(s) only, and server origins are bare', () => {
  assert.equal(scope.outbound('https://example.test/story?x=1'), 'https://example.test/story?x=1');
  for (const href of ['https://www.reddit.com/r/x/comments/abc/', 'https://i.redd.it/a.png', 'https://v.redd.it/x',
    'https://preview.redd.it/x.jpg', 'https://redd.it/abc', 'https://REDDIT.com./', 'https://external-preview.redd.it/x',
    'https://www.redditmedia.com/x', 'http://151.101.1.140/', 'http://[2a04:4e42::396]/', 'http://0x97.0x65.1.140/', 'javascript:alert(1)', 'data:text/html,x', 'ftp://example.test/', 'https://u:p@example.test/', '']) {
    assert.equal(scope.outbound(href), null, href);
  }
  assert.deepEqual([...scope.REDDIT_DOMAINS], [...REDDIT_DOMAINS], 'scope.js mirrors the core host list');
  assert.equal(scope.serverOrigin('http://127.0.0.1:47801'), 'http://127.0.0.1:47801');
  assert.equal(scope.serverOrigin(' https://lf.example.test/ '), 'https://lf.example.test');
  assert.equal(scope.permissionPattern('http://127.0.0.1:47801'), 'http://127.0.0.1/*', 'match patterns carry no port');
  assert.equal(scope.permissionPattern('https://lf.example.test'), 'https://lf.example.test/*');
  for (const value of ['http://127.0.0.1:47801/api', 'http://u:p@127.0.0.1/', 'http://127.0.0.1/?x', 'file:///tmp', 'ws://127.0.0.1', '']) {
    assert.equal(scope.serverOrigin(value), null, value);
  }
});

test('timestamps and text caps', () => {
  assert.equal(scope.publishedAt('2026-12-10T12:00:00.123456+0000'), '2026-12-10T12:00:00.123Z');
  assert.equal(scope.publishedAt('2026-12-10T12:00:00+02:00'), '2026-12-10T10:00:00.000Z');
  assert.equal(scope.publishedAt('2026-12-10T12:00:00.000Z'), '2026-12-10T12:00:00.000Z');
  for (const value of ['yesterday', '2026-12-10', '2026-12-10T12:00:00', null]) assert.equal(scope.publishedAt(value), null);
  assert.equal(scope.publishedAtEpoch('1796889600000'), '2026-12-10T08:00:00.000Z');
  for (const value of ['', null, 'yesterday', '1796889600.5', '-1', '9999999999999999']) assert.equal(scope.publishedAtEpoch(value), null);
  assert.equal(scope.capText('ab\u{1F600}', 3), 'ab');
  assert.equal(scope.capText('abc', 2), 'ab');
});

const listing = { kind: 'listing', subreddit: 'FixtureGarden' };
const postPage = { kind: 'post', subreddit: 'fixturegarden', root: 't3_abc123' };
function rawPost(overrides = {}) {
  return { sourcePlatform: 'reddit', sourceId: 't3_abc123', title: '  An invented post title ', url: `${R}/r/FixtureGarden/comments/abc123/`,
    content: 'Invented body text.', published: '2026-12-10T12:00:00.000000+0000', engagement: { score: 12, comments: 3 },
    capture: { kind: 'post', subreddit: 'FixtureGarden', outboundUrl: 'https://example.test/story' }, ...overrides };
}
function rawComment(overrides = {}) {
  return { sourcePlatform: 'reddit', sourceId: 't1_def456', content: 'An invented comment.', thread: { root: 't3_abc123', parent: 't3_abc123' },
    engagement: { score: -2 }, capture: { kind: 'comment', subreddit: 'FixtureGarden' }, ...overrides };
}

test('cleanItem builds exactly what the core accepts and drops author fields', () => {
  const now = new Date('2026-12-11T00:00:00.000Z');
  const post = scope.cleanItem({ ...rawPost(), actor: { name: 'private-fixture' }, author: 'private-fixture', raw: { author: 'private-fixture' },
    capture: { ...rawPost().capture, author: 'private-fixture' }, engagement: { score: 12, comments: 3, author: 'private-fixture' } }, listing, now);
  assert.deepEqual(post, {
    sourcePlatform: 'reddit', sourceId: 't3_abc123', type: 'note', title: 'An invented post title', url: `${R}/r/FixtureGarden/comments/abc123/`,
    engagement: { score: 12, comments: 3 }, content: 'Invented body text.', published: '2026-12-10T12:00:00.000Z', fetchedAt: now.toISOString(),
    capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: now.toISOString(), outboundUrl: 'https://example.test/story' },
  });
  assert.ok(!JSON.stringify(post).includes('private-fixture'));
  assert.ok(ingestItemSchema.safeParse(post).success);
  const comment = scope.cleanItem({ ...rawComment(), author: 'private-fixture' }, postPage, now);
  assert.equal(comment.url, `${R}/r/FixtureGarden/comments/abc123/_/def456/`);
  assert.ok(!JSON.stringify(comment).includes('private-fixture'));
  assert.deepEqual(ingestItemSchema.safeParse(comment).error?.issues, undefined);
  const reply = scope.cleanItem(rawComment({ sourceId: 't1_ghi', thread: { root: 't3_abc123', parent: 't1_def456' } }), postPage, now);
  assert.ok(ingestItemSchema.safeParse(reply).success);
  // A cleaned item stays the same when the relay cleans it again.
  assert.deepEqual(scope.cleanItem(post, listing, now), post);
  assert.deepEqual(scope.cleanItem(comment, postPage, now), comment);
  // Link posts with no visible text omit content; Reddit-hosted "outbound" links are refused.
  const linkOnly = scope.cleanItem(rawPost({ content: '' }), { kind: 'home' }, now);
  assert.equal('content' in linkOnly, false);
  assert.ok(ingestItemSchema.safeParse(linkOnly).success);
  assert.equal(scope.cleanItem(rawPost({ capture: { kind: 'post', subreddit: 'FixtureGarden', outboundUrl: 'https://i.redd.it/x.png' } }), listing), null);
});

test('cleanItem refuses anything out of scope or over a cap', () => {
  const refused = [
    [rawPost({ sourceId: 't1_abc123' }), listing], [rawPost({ url: `${R}/r/FixtureGarden/comments/abc123/slug/` }), listing],
    [rawPost({ url: 'https://example.test/r/FixtureGarden/comments/abc123/' }), listing], [rawPost({ title: ' ' }), listing],
    [rawPost({ title: 'x'.repeat(301) }), listing], [rawPost({ content: 'x'.repeat(8001) }), listing],
    [rawPost({ engagement: { score: 1.5, comments: 0 } }), listing], [rawPost({ engagement: { score: 1, comments: -1 } }), listing],
    [rawPost({ engagement: { score: 2 ** 31, comments: 0 } }), listing], [rawPost(), { kind: 'listing', subreddit: 'OtherFixture' }],
    [rawPost({ sourceId: 't3_other', url: `${R}/r/FixtureGarden/comments/other/` }), postPage],
    [rawPost({ capture: { kind: 'story', subreddit: 'FixtureGarden' } }), listing], [rawPost({ sourcePlatform: 'rss' }), listing],
    [rawComment(), listing], [rawComment(), { kind: 'home' }], [rawComment({ content: 'x'.repeat(2001) }), postPage],
    [rawComment({ content: '  ' }), postPage], [rawComment({ thread: { root: 't3_other', parent: 't3_other' } }), postPage],
    [rawComment({ thread: { root: 't3_abc123', parent: 't3_other' } }), postPage], [rawComment({ thread: { root: 't3_abc123', parent: '' } }), postPage],
    [rawComment({ sourceId: 't3_def456' }), postPage], [rawComment({ engagement: {} }), postPage], [rawPost(), null],
  ];
  for (const [item, page] of refused) assert.equal(scope.cleanItem(item, page), null, JSON.stringify(item).slice(0, 160));
  const capped = scope.cleanItem(rawComment({ content: 'x'.repeat(2000) }), postPage);
  assert.ok(ingestItemSchema.safeParse(capped).success);
});

const attributes = values => name => values[name] ?? null;
test('post skip rules: NSFW, promoted, spoilers, crossposts, quarantine and the blocklist', () => {
  for (const name of ['promoted', 'is-promoted', 'over-18', 'nsfw', 'is-nsfw', 'spoiler', 'is-spoiler', 'is-crosspost', 'crosspost-root', 'quarantined', 'is-quarantined']) {
    assert.equal(rules.postSkipReason(attributes({ [name]: '' }), []), name);
    assert.equal(rules.postSkipReason(attributes({ [name]: 'false' }), []), null, `${name}="false" is not a flag`);
  }
  assert.equal(rules.postSkipReason(attributes({ 'post-type': 'crosspost' }), []), 'post-type');
  assert.equal(rules.postSkipReason(attributes({ 'subreddit-prefixed-name': 'r/BlockedFixture' }), ['blockedfixture']), 'blocklist');
  assert.equal(rules.postSkipReason(attributes({ 'subreddit-name': 'BlockedFixture' }), ['blockedfixture']), 'blocklist');
  assert.equal(rules.postSkipReason(attributes({ 'subreddit-prefixed-name': 'r/FixtureGarden', 'post-type': 'text' }), ['blockedfixture']), null);
});

test('comment skip rules: deleted, removed, collapsed, stickies and bots', () => {
  for (const name of ['deleted', 'is-deleted', 'removed', 'is-removed', 'collapsed', 'is-collapsed', 'stickied', 'is-stickied']) {
    assert.ok(rules.commentSkipReason(attributes({ [name]: '' })), name);
  }
  for (const author of ['AutoModerator', 'automoderator', '[deleted]', '[removed]']) {
    assert.equal(rules.commentSkipReason(attributes({ author })), 'bot-or-deleted', author);
  }
  assert.equal(rules.commentSkipReason(attributes({ author: 'someone', score: '3' })), null);
  assert.equal(rules.ancestorSkipReason(attributes({ collapsed: '' })), 'collapsed');
  assert.equal(rules.ancestorSkipReason(attributes({ author: 'AutoModerator' })), 'bot');
  assert.equal(rules.ancestorSkipReason(attributes({ deleted: '' })), null, 'a reply to a deleted comment is still captured');
  assert.equal(rules.integer('-12'), -12);
  for (const value of ['1.5', '1k', '', null, '12345678901']) assert.equal(rules.integer(value), null);
});

const classSet = (...names) => { const set = new Set(names); return name => set.has(name); };

test('old Reddit post skip rules: flags, classes, crossposts, quarantine and the blocklist', () => {
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-promoted': 'true' }), []), 'promoted');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-promoted': 'false' }), []), null);
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-nsfw': 'true' }), []), 'nsfw');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-spoiler': 'true' }), []), 'spoiler');
  assert.equal(rules.oldPostSkipReason(attributes({}), [], classSet('promoted')), 'promoted');
  assert.equal(rules.oldPostSkipReason(attributes({}), [], classSet('over18')), 'nsfw');
  assert.equal(rules.oldPostSkipReason(attributes({}), [], classSet('spoiler')), 'spoiler');
  assert.equal(rules.oldPostSkipReason(attributes({}), [], classSet('crosspost')), 'crosspost');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-target-root-fullname': 't3_source' }), []), 'crosspost');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-crosspost-root-title': 'An original' }), []), 'crosspost');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-num-crossposts': '9' }), []), null,
    'data-num-crossposts counts how often the post was crossposted, not that it is one');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-subreddit-type': 'quarantined' }), []), 'quarantined');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-subreddit-prefixed': 'r/BlockedFixture' }), ['blockedfixture']), 'blocklist');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-subreddit': 'BlockedFixture' }), ['blockedfixture']), 'blocklist');
  assert.equal(rules.oldPostSkipReason(attributes({ 'data-subreddit-prefixed': 'r/ExampleGarden',
    'data-subreddit-type': 'public', 'data-promoted': 'false', 'data-nsfw': 'false', 'data-spoiler': 'false' }), ['blockedfixture']), null);
});

test('old Reddit comment skip rules: collapsed, stickied, deleted, removed and bots', () => {
  assert.equal(rules.oldCommentSkipReason(attributes({ 'data-author': 'someone' }), classSet('noncollapsed')), null);
  assert.equal(rules.oldCommentSkipReason(attributes({ 'data-author': 'someone' }), classSet('collapsed')), 'collapsed');
  assert.equal(rules.oldCommentSkipReason(attributes({ 'data-author': 'someone' }), classSet()), 'collapsed');
  assert.equal(rules.oldCommentSkipReason(attributes({ 'data-author': 'someone' }), classSet('noncollapsed', 'stickied')), 'stickied');
  assert.equal(rules.oldCommentSkipReason(attributes({ 'data-author': '[deleted]' }), classSet('noncollapsed', 'deleted')), 'deleted');
  assert.equal(rules.oldCommentSkipReason(attributes({ 'data-author': 'someone' }), classSet('noncollapsed', 'removed')), 'removed');
  for (const author of ['AutoModerator', 'automoderator', '[deleted]', '[removed]']) {
    assert.equal(rules.oldCommentSkipReason(attributes({ 'data-author': author }), classSet('noncollapsed')), 'bot-or-deleted', author);
  }
  assert.equal(rules.oldAncestorSkipReason(attributes({ 'data-author': 'someone' }), classSet('noncollapsed')), null);
  assert.equal(rules.oldAncestorSkipReason(attributes({ 'data-author': 'someone' }), classSet('collapsed')), 'collapsed');
  assert.equal(rules.oldAncestorSkipReason(attributes({ 'data-author': 'someone' }), classSet('noncollapsed', 'stickied')), 'stickied');
  assert.equal(rules.oldAncestorSkipReason(attributes({ 'data-author': 'AutoModerator' }), classSet('noncollapsed')), 'bot');
  assert.equal(rules.oldAncestorSkipReason(attributes({ 'data-author': '[deleted]' }), classSet('noncollapsed', 'deleted')), null,
    'a reply to a deleted comment is still captured');
});

function fakeTextElement(text, visible = true, closestComment = null) {
  return {
    innerText: text,
    closest(selector) { return selector === rules.selectors.comment ? closestComment : null; },
    checkVisibility: () => visible,
    getBoundingClientRect: () => ({ width: 10, height: 10, top: 1, left: 1, bottom: 11, right: 11 }),
  };
}
function fakeDocument({ oldLayout = true, newLayout = false, quarantine = false } = {}) {
  const doc = {
    posts: [],
    elements: [],
    querySelector(selector) {
      if (selector === rules.oldSelectors.layout) return oldLayout ? {} : null;
      if (selector === rules.newLayout) return newLayout ? {} : null;
      if (selector === rules.selectors.quarantinePage) return quarantine ? {} : null;
      if (selector === rules.oldSelectors.quarantineInterstitial || selector === rules.oldSelectors.quarantineForm ||
          selector === rules.oldSelectors.quarantineClass) return doc.allElements().find(element => element.matches(selector)) ?? null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === rules.oldSelectors.postInPage || selector === rules.oldSelectors.feedPost) {
        return doc.posts.filter(element => element.matches(rules.oldSelectors.post));
      }
      if (selector === rules.selectors.post) return doc.posts.filter(element => element.matches(rules.selectors.post));
      if (selector === rules.oldSelectors.quarantineClass) return doc.allElements().filter(element => element.matches(selector));
      return [];
    },
    allElements() {
      const result = [];
      const walk = element => { result.push(element); for (const child of element.children) walk(child); };
      for (const element of doc.elements) walk(element);
      return result;
    },
  };
  return doc;
}
function fakeElement(doc, { tag = 'div', classes = [], attrs = {}, parent = null, title = null, body = null,
  bodyVisible = true, score } = {}) {
  const classesSet = new Set(classes);
  const classValue = () => [...classesSet, attrs.class ?? ''].join(' ');
  const matchesOne = selector => {
    if (selector === rules.oldSelectors.post) return tag === 'div' && classesSet.has('thing') && classesSet.has('link');
    if (selector === rules.oldSelectors.comment) return tag === 'div' && classesSet.has('thing') && classesSet.has('comment');
    if (selector === rules.selectors.post) return tag === 'shreddit-post';
    if (selector === rules.selectors.comment) return tag === 'shreddit-comment';
    if (selector === rules.oldSelectors.quarantineClass) return classValue().toLowerCase().includes('quarantine');
    if (selector === rules.oldSelectors.quarantineForm) {
      return tag === 'form' && String(attrs.action ?? '').toLowerCase().includes('quarantine');
    }
    if (selector === rules.oldSelectors.quarantineInterstitial) {
      return classesSet.has('interstitial') || classesSet.has('interstitial-page');
    }
    if (selector.startsWith('.')) return selector.slice(1).split('.').every(name => classesSet.has(name));
    return false;
  };
  const element = {
    tag,
    ownerDocument: doc,
    parentElement: parent,
    children: [],
    innerText: body,
    getAttribute: name => (Object.hasOwn(attrs, name) ? String(attrs[name]) : null),
    matches(selector) {
      return selector.split(',').map(part => part.trim()).some(matchesOne);
    },
    closest(selector) {
      for (let node = element; node; node = node.parentElement) if (node.matches(selector)) return node;
      return null;
    },
    descendants() {
      const result = [];
      for (const child of element.children) { result.push(child); result.push(...child.descendants()); }
      return result;
    },
    querySelectorAll(selector) {
      if (selector === rules.selectors.commentBody) {
        return body === null ? [] : [fakeTextElement(body, bodyVisible, element)];
      }
      if (selector === rules.oldSelectors.quarantineClass) {
        return element.descendants().filter(child => child.matches(selector));
      }
      return [];
    },
    querySelector(selector) {
      if (selector === rules.oldSelectors.postTitle) return title === null ? null : { textContent: title };
      if (selector === rules.oldSelectors.postBody || selector === rules.oldSelectors.commentBody) {
        return body === null ? null : fakeTextElement(body, bodyVisible);
      }
      if (selector === rules.oldSelectors.commentScore) {
        return score === null ? null : { getAttribute: name => (name === 'title' ? score : null) };
      }
      if (selector === rules.selectors.postBody) return body === null ? null : fakeTextElement(body, bodyVisible);
      if (selector === rules.oldSelectors.quarantineClass) {
        return element.descendants().find(child => child.matches(selector)) ?? null;
      }
      if (selector === rules.selectors.postSkipChild) return null;
      return null;
    },
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ width: 10, height: 10, top: 1, left: 1, bottom: 11, right: 11 }),
  };
  if (parent) parent.children.push(element);
  else doc?.elements?.push(element);
  return element;
}
function fakePost(doc, { attrs = {}, classes = ['thing', 'link'], title = 'An invented old post', body = null,
  bodyVisible = true, fullname = 't3_old1', subreddit = 'ExampleGarden' } = {}) {
  const post = fakeElement(doc, { classes, attrs: {
    'data-fullname': fullname, 'data-subreddit': subreddit, 'data-subreddit-prefixed': `r/${subreddit}`,
    'data-subreddit-type': 'public', 'data-author': 'old-fixture-author', 'data-author-fullname': 't2_oldfullname',
    'data-timestamp': '1796889600000', 'data-score': '42', 'data-comments-count': '7',
    'data-permalink': `/r/${subreddit}/comments/${fullname.slice(3)}/a_slug/`,
    'data-url': `https://www.reddit.com/r/${subreddit}/comments/${fullname.slice(3)}/a_slug/`,
    ...attrs }, title, body, bodyVisible });
  doc.posts.push(post);
  return post;
}
function fakeComment(doc, { attrs = {}, classes = ['thing', 'comment', 'noncollapsed'], parent = null,
  body = 'An invented old comment.', bodyVisible = true, score = '1', fullname = 't1_old' } = {}) {
  return fakeElement(doc, { classes, parent, body, bodyVisible, score, attrs: {
    'data-fullname': fullname, 'data-subreddit': 'ExampleGarden', 'data-subreddit-type': 'public',
    'data-author': 'old-fixture-author', 'data-author-fullname': 't2_oldfullname', ...attrs } });
}
function fakeNewPost(doc, { attrs = {}, title = 'An invented old post', body = null, bodyVisible = true,
  fullname = 't3_old1', subreddit = 'ExampleGarden' } = {}) {
  const post = fakeElement(doc, { tag: 'shreddit-post', attrs: {
    thingid: fullname, 'subreddit-prefixed-name': `r/${subreddit}`,
    permalink: `/r/${subreddit}/comments/${fullname.slice(3)}/a_slug/`,
    'post-title': title,
    'content-href': `https://www.reddit.com/r/${subreddit}/comments/${fullname.slice(3)}/a_slug/`,
    'created-timestamp': '2026-12-10T08:00:00.000000+0000',
    score: '42', 'comment-count': '7', 'post-type': 'link', author: 'old-fixture-author',
    ...attrs }, body, bodyVisible });
  doc.posts.push(post);
  return post;
}
function fakeNewComment(doc, { attrs = {}, parent = null, body = 'An invented old comment.', bodyVisible = true,
  fullname = 't1_old' } = {}) {
  return fakeElement(doc, { tag: 'shreddit-comment', parent, body, bodyVisible, attrs: {
    thingid: fullname, author: 'old-fixture-author', score: '1', 'subreddit-prefixed-name': 'r/ExampleGarden',
    ...attrs } });
}
function stripTimes(item) {
  return { ...item, fetchedAt: undefined, capture: { ...item.capture, capturedAt: undefined } };
}

test('old Reddit captures posts with fields and no authors', () => {
  const doc = fakeDocument();
  const post = fakePost(doc, { title: '  An invented old post  ', body: 'Invented old body.' });
  globalThis.document = doc;
  try {
    const result = rules.extract(post, { kind: 'home' }, []);
    assert.ok(result.item, JSON.stringify(result));
    assert.deepEqual(result.item.capture, { kind: 'post', subreddit: 'ExampleGarden',
      capturedAt: result.item.capture.capturedAt });
    assert.equal(result.item.sourceId, 't3_old1');
    assert.equal(result.item.title, 'An invented old post');
    assert.equal(result.item.url, `${R}/r/ExampleGarden/comments/old1/`);
    assert.equal(result.item.published, '2026-12-10T08:00:00.000Z');
    assert.deepEqual(result.item.engagement, { score: 42, comments: 7 });
    assert.equal(result.item.content, 'Invented old body.');
    assert.ok(ingestItemSchema.safeParse(result.item).success);
    assert.ok(!JSON.stringify(result.item).includes('old-fixture-author'));
    assert.ok(!JSON.stringify(result.item).includes('oldfullname'));

    const link = fakePost(doc, { fullname: 't3_old2', attrs: { 'data-url': 'https://example.test/old-article' } });
    const linked = rules.extract(link, { kind: 'home' }, []);
    assert.equal(linked.item.capture.outboundUrl, 'https://example.test/old-article');

    const protocolRelative = fakePost(doc, { fullname: 't3_old5', attrs: { 'data-url': '//example.test/proto-relative' } });
    assert.equal(rules.extract(protocolRelative, { kind: 'home' }, []).item.capture.outboundUrl,
      'https://example.test/proto-relative');
    const protocolRelativeReddit = fakePost(doc, { fullname: 't3_old6',
      attrs: { 'data-url': '//www.reddit.com/r/ExampleGarden/comments/old6/x/' } });
    assert.equal('outboundUrl' in rules.extract(protocolRelativeReddit, { kind: 'home' }, []).item.capture, false);

    const selfCollapsed = fakePost(doc, { fullname: 't3_old3', body: 'Hidden old self text.', bodyVisible: false });
    const selfResult = rules.extract(selfCollapsed, { kind: 'home' }, []);
    assert.equal('content' in selfResult.item, false);
    assert.equal('outboundUrl' in selfResult.item.capture, false);

    const blocked = fakePost(doc, { fullname: 't3_old4', subreddit: 'BlockedFixture' });
    assert.deepEqual(rules.extract(blocked, { kind: 'home' }, ['blockedfixture']), { skip: 'blocklist' });
  } finally {
    delete globalThis.document;
  }
});

test('new and old Reddit extract equivalent posts and comments to the same item shape', () => {
  const page = { kind: 'post', subreddit: 'ExampleGarden', root: 't3_thread' };
  const oldDoc = fakeDocument({ oldLayout: true });
  const oldPost = fakePost(oldDoc, { fullname: 't3_thread', title: 'An invented parity post', body: 'Invented parity body.',
    attrs: { 'data-score': '12', 'data-comments-count': '3', 'data-permalink': '/r/ExampleGarden/comments/thread/a_slug/',
      'data-url': 'https://example.test/parity-article' } });
  const oldTop = fakeComment(oldDoc, { fullname: 't1_top', score: '10', body: 'An invented parity comment.' });
  const oldReply = fakeComment(oldDoc, { fullname: 't1_reply', parent: oldTop, score: '4', body: 'An invented parity reply.' });
  const newDoc = fakeDocument({ oldLayout: false, newLayout: true });
  const newPost = fakeNewPost(newDoc, { fullname: 't3_thread', title: 'An invented parity post', body: 'Invented parity body.',
    attrs: { score: '12', 'comment-count': '3', 'content-href': 'https://example.test/parity-article' } });
  const newTop = fakeNewComment(newDoc, { fullname: 't1_top', attrs: { score: '10' }, body: 'An invented parity comment.' });
  const newReply = fakeNewComment(newDoc, { fullname: 't1_reply', attrs: { score: '4', parentid: 't1_top' },
    body: 'An invented parity reply.' });
  try {
    globalThis.document = oldDoc;
    const oldItems = [rules.extract(oldPost, page, []).item, rules.extract(oldTop, page, []).item, rules.extract(oldReply, page, []).item];
    globalThis.document = newDoc;
    const newItems = [rules.extract(newPost, page, []).item, rules.extract(newTop, page, []).item, rules.extract(newReply, page, []).item];
    for (let index = 0; index < oldItems.length; index++) {
      assert.ok(oldItems[index], `old item ${index}`);
      assert.ok(newItems[index], `new item ${index}`);
      assert.deepEqual(stripTimes(oldItems[index]), stripTimes(newItems[index]), `item ${index}`);
      assert.ok(ingestItemSchema.safeParse(oldItems[index]).success);
    }
    assert.deepEqual(oldItems[1].thread, { root: 't3_thread', parent: 't3_thread' });
    assert.deepEqual(oldItems[2].thread, { root: 't3_thread', parent: 't1_top' });
  } finally {
    delete globalThis.document;
  }
});

test('old Reddit captures comments with thread parents and skips hidden scores and dropped comments', () => {
  const doc = fakeDocument();
  const post = fakePost(doc, { fullname: 't3_thread', attrs: { 'data-permalink': '/r/ExampleGarden/comments/thread/a_slug/' } });
  const page = { kind: 'post', subreddit: 'ExampleGarden', root: 't3_thread' };
  const top = fakeComment(doc, { fullname: 't1_top', score: '10', body: 'An invented old top-level comment.' });
  const reply = fakeComment(doc, { fullname: 't1_reply', parent: top, score: '4', body: 'An invented old nested reply.' });
  globalThis.document = doc;
  try {
    const topResult = rules.extract(top, page, []);
    assert.equal(topResult.item.content, 'An invented old top-level comment.');
    assert.deepEqual(topResult.item.thread, { root: 't3_thread', parent: 't3_thread' });
    assert.deepEqual(topResult.item.engagement, { score: 10 });
    assert.equal(topResult.item.url, `${R}/r/ExampleGarden/comments/thread/_/top/`);
    assert.ok(ingestItemSchema.safeParse(topResult.item).success);
    const replyResult = rules.extract(reply, page, []);
    assert.equal(replyResult.item.content, 'An invented old nested reply.');
    assert.deepEqual(replyResult.item.thread, { root: 't3_thread', parent: 't1_top' });
    assert.equal(replyResult.item.engagement.score, 4);
    for (const result of [topResult, replyResult]) {
      assert.ok(!JSON.stringify(result.item).includes('old-fixture-author'));
      assert.ok(!JSON.stringify(result.item).includes('oldfullname'));
    }

    const skipped = [
      [fakeComment(doc, { fullname: 't1_hiddenmissing', score: null }), 'score-hidden'],
      [fakeComment(doc, { fullname: 't1_hiddenmasked', score: '•' }), 'score-hidden'],
      [fakeComment(doc, { fullname: 't1_collapsed', classes: ['thing', 'comment', 'collapsed'] }), 'collapsed'],
      [fakeComment(doc, { fullname: 't1_sticky', classes: ['thing', 'comment', 'noncollapsed', 'stickied'] }), 'stickied'],
      [fakeComment(doc, { fullname: 't1_deleted', classes: ['thing', 'comment', 'noncollapsed', 'deleted'],
        attrs: { 'data-author': '[deleted]' }, body: '[deleted]' }), 'deleted'],
      [fakeComment(doc, { fullname: 't1_removed', classes: ['thing', 'comment', 'noncollapsed', 'removed'], body: '[removed]' }), 'removed'],
      [fakeComment(doc, { fullname: 't1_bot', attrs: { 'data-author': 'AutoModerator' } }), 'bot-or-deleted'],
      [fakeComment(doc, { fullname: 't1_bodydeleted', body: '[deleted]' }), 'deleted'],
    ];
    for (const [card, reason] of skipped) {
      assert.deepEqual(rules.extract(card, page, []), { skip: reason }, card.getAttribute('data-fullname'));
    }
    const collapsedParent = fakeComment(doc, { fullname: 't1_collapsedparent', classes: ['thing', 'comment', 'collapsed'] });
    const stickyParent = fakeComment(doc, { fullname: 't1_stickyparent', classes: ['thing', 'comment', 'noncollapsed', 'stickied'] });
    const botParent = fakeComment(doc, { fullname: 't1_botparent', attrs: { 'data-author': 'AutoModerator' } });
    assert.deepEqual(rules.extract(fakeComment(doc, { fullname: 't1_under1', parent: collapsedParent }), page, []), { skip: 'parent-collapsed' });
    assert.deepEqual(rules.extract(fakeComment(doc, { fullname: 't1_under2', parent: stickyParent }), page, []), { skip: 'parent-stickied' });
    assert.deepEqual(rules.extract(fakeComment(doc, { fullname: 't1_under3', parent: botParent }), page, []), { skip: 'parent-bot' });
    const more = fakeElement(doc, { classes: ['thing', 'morechildren'], attrs: { 'data-fullname': 't1_more' } });
    assert.deepEqual(rules.extract(more, page, []), { skip: 'not-a-card' });

    const focusedPage = { ...page, focus: 't1_focus' };
    const focusedTop = fakeComment(doc, { fullname: 't1_focus', score: '3', body: 'The focused comment.' });
    const focusedChild = fakeComment(doc, { fullname: 't1_focuschild', parent: focusedTop, score: '2',
      body: 'A descendant of the focused comment.' });
    assert.deepEqual(rules.extract(focusedTop, focusedPage, []), { skip: 'parent-unknown' });
    const focusedChildResult = rules.extract(focusedChild, focusedPage, []);
    assert.equal(focusedChildResult.item.content, 'A descendant of the focused comment.');
    assert.deepEqual(focusedChildResult.item.thread, { root: 't3_thread', parent: 't1_focus' });
  } finally {
    delete globalThis.document;
  }
});

test('old Reddit quarantine fails closed for post marks and whole-page interstitials', () => {
  const page = { kind: 'post', subreddit: 'ExampleGarden', root: 't3_thread' };
  const run = (doc, card, targetPage = page, blocklist = []) => {
    globalThis.document = doc;
    try { return rules.extract(card, targetPage, blocklist); } finally { delete globalThis.document; }
  };
  // A quarantine class on the thing, a stamp inside it, and the subreddit type all skip the post.
  const classDoc = fakeDocument();
  const classPost = fakePost(classDoc, { fullname: 't3_thread', classes: ['thing', 'link', 'quarantine'] });
  assert.deepEqual(run(classDoc, classPost), { skip: 'quarantined' });

  const stampDoc = fakeDocument();
  const stampPost = fakePost(stampDoc, { fullname: 't3_thread' });
  fakeElement(stampDoc, { tag: 'span', classes: ['quarantine-stamp'], parent: stampPost });
  assert.deepEqual(run(stampDoc, stampPost), { skip: 'quarantined' });

  const typeDoc = fakeDocument();
  const typePost = fakePost(typeDoc, { fullname: 't3_thread', attrs: { 'data-subreddit-type': 'quarantined' } });
  assert.deepEqual(run(typeDoc, typePost), { skip: 'quarantined' });

  // A quarantine class inside one post does not quarantine another post on a mixed listing.
  const mixedDoc = fakeDocument();
  const markedPost = fakePost(mixedDoc, { fullname: 't3_marked' });
  fakeElement(mixedDoc, { tag: 'span', classes: ['quarantine-stamp'], parent: markedPost });
  const cleanPost = fakePost(mixedDoc, { fullname: 't3_clean' });
  assert.deepEqual(run(mixedDoc, markedPost, { kind: 'home' }), { skip: 'quarantined' });
  assert.ok(run(mixedDoc, cleanPost, { kind: 'home' }).item);

  // A quarantine class outside a post thing, an interstitial, or a quarantine form skips the page.
  for (const pageElement of [
    { classes: ['quarantine-banner'] },
    { classes: ['quarantine'] },
    { classes: ['interstitial'] },
    { tag: 'form', attrs: { action: '/r/ExampleGarden/quarantine' } },
  ]) {
    const doc = fakeDocument();
    const post = fakePost(doc, { fullname: 't3_thread' });
    const comment = fakeComment(doc, { fullname: 't1_top', body: 'An invented comment.' });
    fakeElement(doc, pageElement);
    assert.deepEqual(run(doc, post), { skip: 'quarantined' }, JSON.stringify(pageElement));
    assert.deepEqual(run(doc, comment), { skip: 'quarantined' }, JSON.stringify(pageElement));
  }
});

test('layout recognizes old, new, neither, and rejects ambiguous old plus shreddit markup', () => {
  assert.equal(rules.layout(fakeDocument({ oldLayout: true, newLayout: false })), 'old');
  assert.equal(rules.layout(fakeDocument({ oldLayout: false, newLayout: true })), 'new');
  assert.equal(rules.layout(fakeDocument({ oldLayout: false, newLayout: false })), null);
  assert.equal(rules.layout(fakeDocument({ oldLayout: true, newLayout: true })), null);
  let scanned = false;
  const noScan = {
    querySelector: () => null,
    querySelectorAll: selector => { if (selector === '*') scanned = true; return []; },
  };
  assert.equal(rules.layout(noScan), null);
  assert.equal(scanned, false, 'layout checks only known shreddit-* selectors');
});

test('new-design comments keep using parentid on a focused comment page', () => {
  const doc = fakeDocument({ oldLayout: false, newLayout: true });
  fakeNewPost(doc, { fullname: 't3_thread' });
  const comment = fakeNewComment(doc, { fullname: 't1_newfocus', attrs: { parentid: 't1_focus', score: '2' },
    body: 'A new-design comment on a focused page.' });
  const page = { kind: 'post', subreddit: 'ExampleGarden', root: 't3_thread', focus: 't1_focus' };
  globalThis.document = doc;
  try {
    const result = rules.extract(comment, page, []);
    assert.ok(result.item);
    assert.deepEqual(result.item.thread, { root: 't3_thread', parent: 't1_focus' });
  } finally {
    delete globalThis.document;
  }
});

const item = (id, kind = 'post') => ({ sourceId: id, capture: { kind } });
test('queue caps at 5,000 items, drops the oldest and counts the drops', () => {
  const state = queue.initial();
  for (let i = 0; i < queue.CAP + 25; i++) queue.enqueue(state, item(`t3_${i.toString(36)}`), 1_000);
  assert.equal(state.queue.length, 5000);
  assert.equal(state.dropped, 25);
  assert.equal(state.queue[0].item.sourceId, `t3_${(25).toString(36)}`);
  assert.equal(state.posts, 5025);
});

test('queue keeps one latest snapshot per id in place, and counts per UTC day', () => {
  const state = queue.initial();
  const day = Date.parse('2026-12-10T23:59:00.000Z');
  queue.enqueue(state, item('t3_a'), day);
  queue.enqueue(state, item('t1_b', 'comment'), day);
  queue.enqueue(state, { ...item('Invented_01-a'), sourcePlatform: 'instagram' }, day); // Instagram posts are counted separately.
  queue.enqueue(state, { ...item('t3_a'), title: 'newer' }, day + 1000);
  assert.deepEqual(state.queue.map(entry => entry.item.sourceId), ['t3_a', 't1_b', 'Invented_01-a']);
  assert.equal(state.queue[0].item.title, 'newer');
  assert.equal(state.queue[0].at, day, 'the first arrival time is kept');
  assert.deepEqual([state.posts, state.comments, state.instagramPosts], [1, 1, 1]);
  queue.enqueue(state, item('t3_a'), day + 120_000);
  assert.deepEqual([state.day, state.posts, state.comments, state.instagramPosts], ['2026-12-11', 1, 0, 0]);
});

test('batches of up to 100, due after ~10 s or at once with 50 waiting', () => {
  const state = queue.initial();
  assert.equal(queue.delay(state, 0), null);
  queue.enqueue(state, item('t3_first'), 1_000);
  assert.equal(queue.delay(state, 1_000), 10_000);
  assert.equal(queue.delay(state, 8_000), 3_000);
  assert.equal(queue.delay(state, 12_000), 0);
  for (let i = 0; i < 48; i++) queue.enqueue(state, item(`t3_${i}`), 2_000);
  assert.equal(queue.delay(state, 2_000), 3_000 + 6_000);
  queue.enqueue(state, item('t3_fiftieth'), 2_000);
  assert.equal(queue.delay(state, 2_000), 0);
  for (let i = 0; i < 100; i++) queue.enqueue(state, item(`t3_more${i}`), 2_000);
  const sent = queue.batch(state);
  assert.equal(sent.length, 100);
  // A newer snapshot of a sent id arrives mid-request and must survive the success.
  queue.enqueue(state, { ...item('t3_first'), title: 'newer' }, 3_000);
  queue.success(state, sent, 2, 4_000);
  assert.equal(state.queue.length, 51);
  assert.equal(state.queue.find(entry => entry.item.sourceId === 't3_first').item.title, 'newer');
  assert.equal(state.rejected, 2);
  assert.match(state.lastResult, /rejected 2 of 100/);
});

test('over-limit captures are saved but reported at once', () => {
  const state = queue.initial();
  const day = Date.parse('2026-12-10T12:00:00.000Z');
  queue.enqueue(state, item('t3_a'), day);
  queue.enqueue(state, item('t3_b'), day);
  const sent = queue.batch(state);
  queue.success(state, sent, 0, day + 1000, 2);
  assert.equal(state.queue.length, 0);
  assert.equal(state.overLimit, 2);
  assert.match(state.lastResult, /2 saved over today's limit/);
  assert.match(state.lastResult, /not in today's edition/);
  // The count resets when the server's workspace-local day ends, not at UTC midnight.
  const resetAt = '2026-12-10T13:00:00.000Z';
  queue.success(state, [], 0, day + 2000, 1, resetAt);
  assert.equal(queue.overLimitCount(state, day + 3000), 3);
  assert.equal(queue.overLimitCount(state, Date.parse(resetAt)), 0);
  queue.enqueue(state, item('t3_c'), Date.parse(resetAt) + 1000);
  assert.equal(state.overLimit, 0);
});

test('failures back off exponentially up to five minutes and reset on success', () => {
  const state = queue.initial();
  queue.enqueue(state, item('t3_a'), 0);
  const waits = [];
  for (let i = 0; i < 8; i++) {
    queue.failure(state, 'Server unreachable', 100_000);
    waits.push(queue.delay(state, 100_000));
  }
  assert.deepEqual(waits, [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  assert.match(state.lastResult, /^Server unreachable; retrying in 300 s$/);
  assert.equal(queue.delay(state, 400_000), 0, 'retries as soon as the backoff passes');
  queue.success(state, queue.batch(state), 0, 400_000);
  assert.deepEqual([state.failures, state.nextAttempt, state.queue.length], [0, 0, 0]);
  queue.enqueue(state, item('t3_b'), 0);
  queue.clear(state);
  assert.equal(state.queue.length, 0);
});

test('manifest keeps the permission surface narrow', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions.sort(), ['alarms', 'storage']);
  assert.equal(manifest.host_permissions, undefined);
  const text = JSON.stringify(manifest);
  for (const banned of ['<all_urls>', 'cookies', 'identity', 'webRequest', 'tabs', 'scripting', 'content_security_policy']) {
    assert.ok(!text.includes(banned), banned);
  }
  assert.equal(manifest.name, 'Lightcone Forest — captures');
  assert.equal(manifest.version, '0.8.0');
  assert.equal(manifest.description,
    'Sends the Reddit and Instagram posts you see to your own Lightcone Forest server. No Reddit usernames.');
  assert.equal(manifest.browser_specific_settings.gecko.id, 'reddit-capture@great-filter.local');
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions,
    { required: ['websiteContent', 'browsingActivity'] });
  assert.deepEqual(manifest.content_scripts.map(script => script.matches),
    [['https://www.reddit.com/*', 'https://old.reddit.com/*'], ['https://www.instagram.com/*']]);
  assert.deepEqual(manifest.content_scripts.map(script => script.js), [
    ['scope.js', 'rules.js', 'capture.js'], ['scope.js', 'instagram-rules.js', 'capture.js'],
  ]);
  assert.deepEqual(manifest.optional_host_permissions.sort(), ['http://*/*', 'https://*/*']);
  const { readdir } = await import('node:fs/promises');
  for (const file of (await readdir(new URL('..', import.meta.url))).filter(name => /\.(js|html)$/.test(name))) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'eval(', 'new Function', 'document.write', 'console.']) {
      assert.ok(!source.includes(banned), `${file} uses ${banned}`);
    }
    if (file.endsWith('.html')) assert.doesNotMatch(source, /<script(?![^>]*\ssrc=")|\son\w+=|https?:\/\/(?!127\.0\.0\.1)/, file);
  }
});


// Minimal DOM tree and selector matcher for the Instagram fixtures and fake cards.
// It supports only the element/attribute selectors the Instagram rules use.
function igParseHtml(html, lang = 'en') {
  if (!/<html[\s>]/i.test(html)) html = `<!doctype html><html lang="${lang}">${html}</html>`;
  const VOID = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
  const decode = value => value
    .replace(/&apos;|&#39;/g, "'").replace(/&quot;|&#34;/g, '"')
    .replace(/&lt;|&#60;/g, '<').replace(/&gt;|&#62;/g, '>').replace(/&amp;|&#38;/g, '&');
  const make = (tag, attrs, parent) => {
    const element = {
      tag, attrs, parentElement: parent, childNodes: [],
      get children() { return this.childNodes.filter(node => typeof node !== 'string'); },
      get textContent() { return this.childNodes.map(node => typeof node === 'string' ? node : node.textContent).join(''); },
      get innerText() { return this.textContent; },
      get lang() { return attrs.lang ?? ''; },
      getAttribute(name) { return Object.hasOwn(attrs, name) ? attrs[name] : null; },
      hasAttribute(name) { return Object.hasOwn(attrs, name); },
      contains(other) { for (let node = other; node; node = node.parentElement) if (node === this) return true; return false; },
      matches(selector) { return matchesSelector(this, selector); },
      closest(selector) {
        for (const part of selector.split(',')) {
          const single = part.trim();
          for (let node = this; node; node = node.parentElement) if (matchesComplex(node, single)) return node;
        }
        return null;
      },
      querySelectorAll(selector) {
        const result = [];
        const visit = node => {
          for (const child of node.children) {
            if (matchesSelector(child, selector)) result.push(child);
            visit(child);
          }
        };
        visit(this);
        return result;
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
      checkVisibility: () => true,
      getBoundingClientRect: () => ({ width: 100, height: 50, top: 0, left: 0, bottom: 50, right: 100 }),
    };
    return element;
  };
  const matchesCompound = (element, compound) => {
    const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(compound);
    if (tagMatch && element.tag !== tagMatch[0].toLowerCase()) return false;
    let rest = tagMatch ? compound.slice(tagMatch[0].length) : compound;
    const attrs = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
    let match;
    let consumed = 0;
    while ((match = attrs.exec(rest))) {
      if (match.index !== consumed) return false;
      consumed = attrs.lastIndex;
      const [, name, value] = match;
      if (!element.hasAttribute(name)) return false;
      if (value !== undefined && element.getAttribute(name) !== value) return false;
    }
    return consumed === rest.length;
  };
  const parseComplex = selector => {
    const tokens = selector.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean);
    const parts = [];
    let index = 0;
    while (index < tokens.length) {
      if (tokens[index] === '>') { index++; continue; }
      const compound = tokens[index++];
      let relation = ' ';
      if (tokens[index] === '>') { relation = '>'; index++; }
      parts.push({ compound, relation });
    }
    return parts;
  };
  const matchesComplex = (element, selector) => {
    const parts = parseComplex(selector);
    const rec = (node, index) => {
      if (!node || !matchesCompound(node, parts[index].compound)) return false;
      if (index === 0) return true;
      const relation = parts[index - 1].relation;
      if (relation === '>') return rec(node.parentElement, index - 1);
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (rec(parent, index - 1)) return true;
      }
      return false;
    };
    return rec(element, parts.length - 1);
  };
  const matchesSelector = (element, selector) =>
    selector.split(',').some(part => matchesComplex(element, part.trim()));
  const root = make('#document', {}, null);
  Object.defineProperty(root, 'documentElement', { get: () => root.querySelector('html') ?? root });
  const stack = [root];
  const append = value => {
    if (!value) return;
    const decoded = decode(value);
    if (decoded.trim() || decoded.includes(' ')) stack[stack.length - 1].childNodes.push(decoded);
  };
  const findTagEnd = start => {
    let quote = null;
    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') return i;
    }
    return html.length - 1;
  };
  let cursor = 0;
  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt < 0) { append(html.slice(cursor)); break; }
    append(html.slice(cursor, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      cursor = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2);
      cursor = end < 0 ? html.length : end + 1;
      continue;
    }
    const gt = findTagEnd(lt + 1);
    const raw = html.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim().toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === name) { stack.length = i; break; }
      }
      continue;
    }
    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1).trim() : raw;
    const tagMatch = /^([^\s/>]+)([\s\S]*)$/.exec(body);
    if (!tagMatch) continue;
    const tag = tagMatch[1].toLowerCase();
    if (tag === 'style' || tag === 'script') {
      const close = html.toLowerCase().indexOf(`</${tag}`, cursor);
      if (close >= 0) {
        const end = html.indexOf('>', close);
        cursor = end < 0 ? html.length : end + 1;
      }
      continue;
    }
    const attrs = {};
    const attrPattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let attr;
    while ((attr = attrPattern.exec(tagMatch[2]))) {
      attrs[attr[1].toLowerCase()] = decode(attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    const element = make(tag, attrs, stack[stack.length - 1]);
    stack[stack.length - 1].childNodes.push(element);
    if (!selfClose && !VOID.has(tag)) stack.push(element);
  }
  const attachDocument = node => {
    node.ownerDocument = root;
    for (const child of node.children) attachDocument(child);
  };
  attachDocument(root);
  return root;
}
const igPage = { platform: 'instagram', kind: 'home' };
async function igFixture(name) {
  return igParseHtml(await readFile(new URL(`fixtures/${name}`, import.meta.url), 'utf8'));
}
function igExtractFromHtml(html, lang = 'en') {
  const doc = igParseHtml(html, lang);
  const cards = doc.querySelectorAll('article');
  return cards.map(card => instagramRules.extract(card, igPage));
}

test('Instagram scope is only the www home feed root', () => {
  assert.deepEqual(scope.route('https://www.instagram.com/'), igPage);
  assert.deepEqual(scope.route('https://www.instagram.com/?hl=en'), igPage);
  assert.deepEqual(scope.route('https://www.instagram.com/#x'), igPage);
  assert.deepEqual(scope.route('https://www.instagram.com'), igPage);
  assert.deepEqual(scope.route('https://www.instagram.com/./'), igPage);
  assert.deepEqual(scope.route('https://www.instagram.com/?x=/explore/'), igPage);
  for (const path of ['/explore/', '/explore', '/reel/AbCdEfGh123/', '/reels/', '/p/AbCdEfGh123/',
    '/example.photographer/', '/example.photographer/reels/', '/stories/example.photographer/123/', '/direct/inbox/',
    '/accounts/edit/', '/notifications/', '/messages/', '/search/', '/tags/example/', '/audio/123/', '/about/',
    '//']) {
    assert.equal(scope.route('https://www.instagram.com' + path), null, path);
  }
  for (const href of ['http://www.instagram.com/', 'https://instagram.com/', 'https://m.instagram.com/',
    'https://www.instagram.com:8443/', 'https://user:pw@www.instagram.com/',
    'https://www.instagram.com.example.test/', 'https://example.test/', 'about:blank', 'not a url', '']) {
    assert.equal(scope.route(href), null, href);
  }
  assert.equal(scope.siteOfUrl('https://www.instagram.com/'), 'instagram');
  assert.equal(scope.siteOfUrl('https://www.instagram.com/explore/'), 'instagram');
  assert.equal(scope.siteOfUrl('https://www.reddit.com/'), 'reddit');
  assert.equal(scope.siteOfUrl('https://example.test/'), null);
  assert.equal(scope.siteOfUrl('http://www.instagram.com/'), null);
});

test('Instagram toggles default Reddit on and Instagram off, including old stored settings', () => {
  assert.equal(scope.siteEnabled(undefined, 'reddit'), true);
  assert.equal(scope.siteEnabled(undefined, 'instagram'), false);
  assert.equal(scope.siteEnabled({ captureReddit: true, captureInstagram: false }, 'reddit'), true);
  assert.equal(scope.siteEnabled({ captureReddit: true, captureInstagram: false }, 'instagram'), false);
  assert.equal(scope.siteEnabled({ captureReddit: false, captureInstagram: true }, 'reddit'), false);
  assert.equal(scope.siteEnabled({ captureReddit: false, captureInstagram: true }, 'instagram'), true);
  assert.deepEqual(scope.captureToggles({ server: 'http://127.0.0.1:47801', token: '', paused: false, blocklist: [] }),
    { captureReddit: true, captureInstagram: false }, 'old settings without toggle keys migrate');
  assert.deepEqual(scope.captureToggles(undefined), { captureReddit: true, captureInstagram: false });
  assert.deepEqual(scope.captureToggles({ captureReddit: false, captureInstagram: true }),
    { captureReddit: false, captureInstagram: true });
});

test('Instagram links are parsed, canonicalized and kept external', () => {
  const code = 'AbCdEfGh123';
  assert.deepEqual(scope.instagramPostLink(`/p/${code}/`),
    { kind: 'post', sourceId: code, url: `https://www.instagram.com/p/${code}/` });
  assert.deepEqual(scope.instagramPostLink(`/example.photographer/p/${code}/`),
    { kind: 'post', sourceId: code, url: `https://www.instagram.com/p/${code}/` });
  assert.deepEqual(scope.instagramPostLink('/reel/AbCdEfGh123/'), { kind: 'reel' });
  assert.deepEqual(scope.instagramPostLink('/example.photographer/reel/AbCdEfGh123/'), { kind: 'reel' });
  for (const href of ['/p/abc/', '/p/has space/', '/p/AbCdEfGh123/liked_by/', '/reel/', '/explore/',
    'https://example.test/p/AbCdEfGh123/', 'https://instagram.com/p/AbCdEfGh123/', '']) {
    if (href === '/reel/') { assert.deepEqual(scope.instagramPostLink(href), { kind: 'reel' }); continue; }
    assert.equal(scope.instagramPostLink(href), null, href);
  }
  assert.equal(scope.instagramProfileHandle('/example.photographer/'), 'example.photographer');
  assert.equal(scope.instagramProfileHandle('/example.photographer/?__tn__=x'), 'example.photographer');
  for (const href of ['/p/', '/reel/', '/explore/', '/stories/', '/direct/', '/accounts/', '/tags/', '/audio/',
    '/bad handle/', 'https://example.test/example.photographer/', '/example.photographer/p/AbCdEfGh123/', '']) {
    assert.equal(scope.instagramProfileHandle(href), null, href);
  }
  assert.equal(scope.instagramOutbound('https://example.test/story?x=1'), 'https://example.test/story?x=1');
  for (const href of ['https://www.instagram.com/p/AbCdEfGh123/', 'https://instagram.com/', 'https://instagr.am/x',
    'https://cdninstagram.com/x', 'https://ig.me/x', 'https://scontent.cdninstagram.com/x', 'https://151.101.1.140/',
    'http://[2a04:4e42::396]/', 'https://u:p@example.test/', 'javascript:alert(1)', 'data:text/html,x', 'ftp://example.test/', '']) {
    assert.equal(scope.instagramOutbound(href), null, href);
  }
});

function rawInstagram(overrides = {}) {
  return {
    sourcePlatform: 'instagram', sourceId: 'Invented_01-a', type: 'note',
    url: 'https://www.instagram.com/p/Invented_01-a/', content: '  An invented caption.  ',
    actor: { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/' },
    published: '2026-12-29T14:30:00.000Z', engagement: { likes: 12, comments: 3 },
    capture: { kind: 'post', altText: ['An invented alt.', 'An invented alt.', '  '], links: ['https://example.test/a'] },
    ...overrides,
  };
}

test('cleanItem builds the exact Instagram capture and refuses invalid shapes', () => {
  const now = new Date('2026-12-11T00:00:00.000Z');
  const clean = scope.cleanItem(rawInstagram({ extra: 'ignored', actor: { handle: 'example.photographer',
    url: 'https://www.instagram.com/example.photographer/', name: 'Invented Name', avatar: 'https://example.invalid/a.jpg' } }), igPage, now);
  assert.deepEqual(clean, {
    sourcePlatform: 'instagram', sourceId: 'Invented_01-a', type: 'note',
    url: 'https://www.instagram.com/p/Invented_01-a/', content: 'An invented caption.',
    actor: { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/' },
    published: '2026-12-29T14:30:00.000Z', fetchedAt: '2026-12-11T00:00:00.000Z',
    capture: { kind: 'post', altText: ['An invented alt.'], links: ['https://example.test/a'], capturedAt: '2026-12-11T00:00:00.000Z' },
    engagement: { likes: 12, comments: 3 },
  });
  assert.ok(ingestItemSchema.safeParse(clean).success);
  assert.deepEqual(scope.cleanItem(clean, igPage, now), clean, 'idempotent');
  const noCounts = scope.cleanItem(rawInstagram({ engagement: undefined, capture: { kind: 'post', altText: [] } }), igPage, now);
  assert.equal('engagement' in noCounts, false);
  assert.equal('links' in noCounts.capture, false);
  assert.equal(noCounts.capture.altText.length, 0);
  assert.ok(ingestItemSchema.safeParse(noCounts).success);
  const emptyCaption = scope.cleanItem(rawInstagram({ content: '   ', engagement: { likes: 0 } }), igPage, now);
  assert.equal(emptyCaption.content, '');
  assert.deepEqual(emptyCaption.engagement, { likes: 0 });
  assert.ok(ingestItemSchema.safeParse(emptyCaption).success);
  const refused = [
    [rawInstagram(), { kind: 'home' }], [rawInstagram(), { platform: 'reddit', kind: 'home' }],
    [rawInstagram({ sourceId: 'short' }), igPage], [rawInstagram({ url: 'https://www.instagram.com/p/Other_01-a/' }), igPage],
    [rawInstagram({ actor: { handle: 'p', url: 'https://www.instagram.com/p/' } }), igPage],
    [rawInstagram({ actor: { handle: 'example.photographer', url: 'https://www.instagram.com/other/' } }), igPage],
    [rawInstagram({ actor: { handle: 'bad handle', url: 'https://www.instagram.com/bad handle/' } }), igPage],
    [rawInstagram({ published: 'yesterday' }), igPage], [rawInstagram({ content: 'x'.repeat(4001) }), igPage],
    [rawInstagram({ capture: { kind: 'post', altText: ['x'.repeat(1001)] } }), igPage],
    [rawInstagram({ capture: { kind: 'post', altText: Array.from({ length: 21 }, (_, i) => `alt ${i}`) } }), igPage],
    [rawInstagram({ capture: { kind: 'post', altText: ['ok'], links: ['https://www.instagram.com/p/AbCdEfGh123/'] } }), igPage],
    [rawInstagram({ capture: { kind: 'post', altText: ['ok'], links: ['https://u:p@example.test/'] } }), igPage],
    [rawInstagram({ capture: { kind: 'post', altText: ['ok'], links: Array.from({ length: 11 }, (_, i) => `https://example.test/${i}`) } }), igPage],
    [rawInstagram({ capture: { kind: 'story', altText: [] } }), igPage],
    [rawInstagram({ engagement: { likes: -1 } }), igPage], [rawInstagram({ engagement: { comments: 1.5 } }), igPage],
    [rawInstagram({ engagement: { likes: 2 ** 31 } }), igPage], [rawInstagram({ type: 'article' }), igPage],
    [rawInstagram({ sourcePlatform: 'reddit' }), igPage],
  ];
  for (const [raw, page] of refused) assert.equal(scope.cleanItem(raw, page), null, JSON.stringify(raw).slice(0, 120));
});

test('Instagram feed fixtures extract fields, skip reasons and no commenters or liker names', async () => {
  globalThis.document = await igFixture('instagram-home.html');
  try {
    const cards = instagramRules.cards(igPage);
    assert.equal(cards.length, 8);
    const results = cards.map(card => instagramRules.extract(card, igPage));
    const items = results.filter(result => result.item).map(result => result.item);
    assert.deepEqual(items.map(entry => entry.sourceId), ['Invented_01-a', 'Invented_02-b', 'Invented_03-c']);
    const [normal, carousel, linked] = items;

    assert.deepEqual(normal, {
      sourcePlatform: 'instagram', sourceId: 'Invented_01-a', type: 'note',
      url: 'https://www.instagram.com/p/Invented_01-a/', content: 'An invented long caption about a quiet garden at dawn,',
      actor: { handle: 'example.photographer', url: 'https://www.instagram.com/example.photographer/' },
      published: '2026-12-29T14:30:00.000Z', fetchedAt: normal.fetchedAt,
      capture: { kind: 'post', altText: ['May be an image of an invented garden.'], capturedAt: normal.capture.capturedAt },
    });
    assert.ok(ingestItemSchema.safeParse(normal).success);

    assert.equal(carousel.actor.handle, 'example.painter');
    assert.equal(carousel.content, 'An invented carousel caption with three slides. 99 likes View all 9 comments.');
    assert.deepEqual(carousel.capture.altText, [
      'May be an image of three invented paintbrushes.',
      'A manual alt text with a mention for the second invented slide.',
      'May be a video of a third invented slide.',
    ]);
    assert.deepEqual(carousel.engagement, { likes: 2345, comments: 12 });
    assert.equal('links' in carousel.capture, false);
    assert.ok(ingestItemSchema.safeParse(carousel).success);
    const carouselJson = JSON.stringify(carousel);
    for (const forbidden of ['example.tagged', 'example.othertagged', 'An invented tagged avatar', 'example.commenter',
      'must never be captured', 'Fixture Place', 'Invented Audio Track', 'example.invalid', 'profile picture', 'Liked by',
      'Invented Painter', 'Invented Studio', 'one.fixture', 'two.fixture', 'three.fixture', 'manual.fixture',
      'Invented Creator', '@']) {
      assert.ok(!carouselJson.includes(forbidden), forbidden);
    }

    assert.equal(linked.actor.handle, 'example.linkpost');
    assert.deepEqual(linked.capture.links, ['https://example.invalid/invented-story', 'https://example.test/field-notes?x=1']);
    assert.deepEqual(linked.engagement, { likes: 13, comments: 3 });
    assert.equal(linked.capture.altText.length, 1);
    assert.deepEqual(linked.capture.altText, ['An image of two invented links.']);
    assert.ok(ingestItemSchema.safeParse(linked).success);
    assert.ok(!linked.capture.links.some(link => /instagram\.com/i.test(link)));
    assert.ok(!JSON.stringify(normal).includes('example.liker'));

    assert.deepEqual(results.slice(3), [
      { skip: 'no-permalink' }, { skip: 'sponsored' }, { skip: 'suggested' }, { skip: 'follow' }, { skip: 'reel' },
    ]);
    for (const result of results) if (result.item) {
      const json = JSON.stringify(result.item);
      for (const forbidden of ['Liked by', 'profile picture', 'example.invalid/media-', '@',
        'Invented Display Name', 'Invented Place', 'alpha.fixture', 'beta.fixture', 'gamma.fixture',
        'Invented Link Author', 'link.fixture', '88 likes']) {
        assert.ok(!json.includes(forbidden), forbidden);
      }
      assert.ok(result.item.capture.altText.every(text => !text.includes('@')));
    }
  } finally {
    delete globalThis.document;
  }
});

test('Instagram expanded caption is captured when more is expanded', async () => {
  const truncated = (await igFixture('instagram-home.html')).querySelectorAll('article')[0];
  const expanded = (await igFixture('instagram-expanded.html')).querySelectorAll('article')[0];
  const short = instagramRules.extract(truncated, igPage).item;
  const long = instagramRules.extract(expanded, igPage).item;
  assert.equal(short.sourceId, long.sourceId);
  assert.equal(short.content, 'An invented long caption about a quiet garden at dawn,');
  assert.equal(long.content, 'An invented long caption about a quiet garden at dawn, with a second sentence that keeps going past the truncation point.');
  assert.ok(long.content.startsWith(short.content));
  assert.equal('more' in { ...short }, false);
});

test('Instagram rules skip missing fields and cap alt text and links', () => {
  const base = (extra = '', linksHtml = '') => `<article>
    ${extra}
    ${linksHtml}
  </article>`;
  const valid = (header, caption = 'An invented caption.', time = '<time datetime="2026-12-29T10:00:00.000Z">2h</time>', link = '<a href="/p/Valid_01-a/">post</a>') => `
    <article>
      ${header}
      <a href="/example.photographer/" role="link"><span>example.photographer</span></a>
      ${link}${time}
      <div><span dir="auto"><div><span dir="auto">${caption}</span></div></span></div>
    </article>`;
  assert.deepEqual(igExtractFromHtml(valid('', 'An invented caption.', '')), [{ skip: 'no-time' }]);
  assert.deepEqual(igExtractFromHtml(valid('', 'An invented caption.', '<time datetime="2026-12-29T10:00:00.000Z">2h</time>', '')),
    [{ skip: 'no-permalink' }]);
  // a permalink and time with no profile link before the permalink fails closed as a broken author
  assert.deepEqual(igExtractFromHtml(`<article><a href="/p/NoAuthor_1/">post</a>
    <time datetime="2026-12-29T10:00:00.000Z">2h</time>
    <span dir="auto"><div><span dir="auto">Caption.</span></div></span></article>`), [{ broken: 'author' }]);
  assert.deepEqual(igExtractFromHtml(`<article><a href="/explore/">reserved</a><a href="/p/NoAuthor_2/">post</a>
    <time datetime="2026-12-29T10:00:00.000Z">2h</time>
    <span dir="auto"><div><span dir="auto">Caption.</span></div></span></article>`), [{ broken: 'author' }]);
  const hidden = igExtractFromHtml(valid('').replace('<article>', '<article hidden>'));
  assert.deepEqual(hidden, [{ skip: 'not-visible' }]);

  const longAlt = 'a'.repeat(1200);
  const imgs = Array.from({ length: 24 }, (_, i) => `<li><img alt="${i === 0 ? 'same alt' : i === 1 ? 'same alt' : i === 23 ? longAlt : `alt ${i}`}"></li>`).join('');
  const urls = Array.from({ length: 14 }, (_, i) => `https://example.test/${i}`).join(' ') +
    ' https://www.instagram.com/p/Nope_01-a/';
  const [capped] = igExtractFromHtml(`<article>
    <a href="/example.photographer/" role="link">example.photographer</a>
    <a href="/p/Valid_02-b/">post</a><time datetime="2026-12-29T10:00:00.000Z">2h</time>
    <ul>${imgs}</ul>
    <span dir="auto"><div><span dir="auto">${urls}</span></div></span>
  </article>`);
  assert.ok(capped.item, JSON.stringify(capped));
  assert.equal(capped.item.capture.altText.length, 20);
  assert.equal(capped.item.capture.altText[0], 'same alt');
  assert.ok(capped.item.capture.altText.every(text => text.length <= 1000));
  assert.equal(capped.item.capture.links.length, 10);
  assert.ok(capped.item.capture.links.every(link => link.startsWith('https://example.test/')));
  assert.ok(ingestItemSchema.safeParse(capped.item).success);
});

test('Instagram alt text strips generated names, places and tagging, and drops empty results', () => {
  assert.equal(instagramRules.cleanAltText(
    'Photo shared by Invented Person on December 29, 2026 in Invented Town tagging @one, @two, and @three. May be an image of a garden.'),
    'May be an image of a garden.');
  assert.equal(instagramRules.cleanAltText(
    'Photo shared by Invented Person on December 29, 2026 in Invented Town tagging @a, @b, and @c. May be an image of a garden.'),
    'May be an image of a garden.');
  assert.equal(instagramRules.cleanAltText(
    'Photo by Invented Person on December 29, 2026. May be a photo of a cat.'),
    'May be a photo of a cat.');
  assert.equal(instagramRules.cleanAltText(
    'Video by Invented Person on December 29, 2026 in Invented Park tagging @one. May be a video of a tree.'),
    'May be a video of a tree.');
  assert.equal(instagramRules.cleanAltText(
    'Reel shared by Invented Person on December 29, 2026 tagging @one, @two, and @three. May be a reel of clouds.'),
    'May be a reel of clouds.');
  assert.equal(instagramRules.cleanAltText('A manual description with @someone and @other.'), 'A manual description with and');
  assert.equal(instagramRules.cleanAltText('tagging @one, @two, and @three.'), '');
  assert.equal(instagramRules.cleanAltText('Photo shared by Invented Person on December 29, 2026 tagging @one.'), '');
  assert.equal(instagramRules.cleanAltText('   '), '');
});

test('Instagram non-English pages break every card with a language reason', async () => {
  const html = (await readFile(new URL('fixtures/instagram-language.html', import.meta.url), 'utf8'));
  const doc = igParseHtml(html);
  assert.equal(doc.documentElement.lang, 'fr');
  const results = doc.querySelectorAll('article').map(card => instagramRules.extract(card, igPage));
  assert.ok(results.length >= 2);
  assert.ok(results.every(result => result.broken === 'language'));
  const [english] = igExtractFromHtml(`<article>
    <a href="/example.photographer/" role="link">example.photographer</a>
    <a href="/p/Valid_03-c/">post</a><time datetime="2026-12-29T10:00:00.000Z">2h</time>
    <span dir="auto"><div><span dir="auto">Caption.</span></div></span>
  </article>`, 'en-GB');
  assert.ok(english.item, JSON.stringify(english));
  const [french] = igExtractFromHtml('<article></article>', 'fr');
  assert.deepEqual(french, { broken: 'language' });
});

test('Instagram count text parsing only trusts numbers', () => {
  assert.equal(instagramRules.likesFromText('1,234 likes'), 1234);
  assert.equal(instagramRules.likesFromText('1 like'), 1);
  assert.equal(instagramRules.likesFromText('Liked by an invented person and 12 others'), 13);
  assert.equal(instagramRules.likesFromText('Liked by an invented person and 1 other'), 2);
  assert.equal(instagramRules.likesFromText('Liked by an invented person and others'), null);
  assert.equal(instagramRules.likesFromText('12 others'), 12);
  assert.equal(instagramRules.likesFromText('0 likes'), 0);
  assert.equal(instagramRules.likesFromText('1.5 likes'), null);
  assert.equal(instagramRules.likesFromText(''), null);
  assert.equal(instagramRules.commentsFromText('View all 12 comments'), 12);
  assert.equal(instagramRules.commentsFromText('View all 1 comment'), 1);
  assert.equal(instagramRules.commentsFromText('View all comments'), null);
  assert.equal(instagramRules.commentsFromText('99999999999 comments'), null);
  assert.equal(instagramRules.cards(null).length, 0);
  assert.equal(instagramRules.cards({ platform: 'reddit', kind: 'home' }).length, 0);
  const throwingDoc = { querySelectorAll: () => { throw new Error('read DOM'); } };
  globalThis.document = throwingDoc;
  try {
    assert.equal(instagramRules.cards(null).length, 0);
    assert.equal(instagramRules.cards({ platform: 'instagram', kind: 'post' }).length, 0);
  } finally {
    delete globalThis.document;
  }
});


test('removing one site purges its queued items and leaves the other site alone', () => {
  const state = queue.initial();
  queue.enqueue(state, { sourceId: 't3_reddit', capture: { kind: 'post' } });
  queue.enqueue(state, { sourceId: 'Invented_01-a', sourcePlatform: 'instagram', capture: { kind: 'post' } });
  queue.enqueue(state, { sourceId: 't1_comment', capture: { kind: 'comment' } });
  assert.equal(queue.removeSite(state, 'instagram'), 1);
  assert.deepEqual(state.queue.map(entry => entry.item.sourceId), ['t3_reddit', 't1_comment']);
  assert.equal(queue.removeSite(state, 'reddit'), 2);
  assert.equal(state.queue.length, 0);
});

test('a disabled Instagram content script reads no DOM', async () => {
  const saved = new Map();
  const setGlobal = (key, value) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  };
  const messages = [];
  const touched = new Error('DOM was read while disabled');
  const doc = {
    visibilityState: 'visible',
    addEventListener() {},
    get body() { throw touched; },
    querySelector() { throw touched; },
    querySelectorAll() { throw touched; },
    getElementById() { throw touched; },
    documentElement: { lang: 'en' },
  };
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  setGlobal('document', doc);
  setGlobal('window', { addEventListener() {} });
  setGlobal('location', { href: 'https://www.instagram.com/' });
  setGlobal('IntersectionObserver', FakeObserver);
  setGlobal('MutationObserver', FakeObserver);
  setGlobal('requestAnimationFrame', callback => { callback(); return 1; });
  setGlobal('setInterval', () => 0);
  setGlobal('browser', {
    runtime: {
      id: 'test-extension',
      sendMessage(message) {
        messages.push(message);
        if (message.kind === 'capture-settings') return Promise.resolve({ paused: false, enabled: false, blocklist: [] });
        return Promise.resolve({ ok: true });
      },
      onMessage: { addListener() {} },
    },
  });
  try {
    await import('../capture.js?disabled-reads-no-dom');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(messages.some(message => message.kind === 'capture-settings'), 'asked for settings without reading DOM');
    assert.ok(messages.some(message => message.kind === 'rules-warning' && message.warning === false));
    assert.equal(messages.some(message => message.kind === 'capture'), false);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
