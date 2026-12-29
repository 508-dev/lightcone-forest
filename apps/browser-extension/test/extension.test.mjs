// Unit tests for the extension's shared modules, in Node with no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ingestItemSchema, REDDIT_DOMAINS } from '../../../packages/schema/src/index.ts';

await import('../scope.js');
await import('../rules.js');
await import('../queue.js');
const { GFscope: scope, GFrules: rules, GFqueue: queue } = globalThis;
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
  queue.enqueue(state, { ...item('t3_a'), title: 'newer' }, day + 1000);
  assert.deepEqual(state.queue.map(entry => entry.item.sourceId), ['t3_a', 't1_b']);
  assert.equal(state.queue[0].item.title, 'newer');
  assert.equal(state.queue[0].at, day, 'the first arrival time is kept');
  assert.deepEqual([state.posts, state.comments], [1, 1]);
  queue.enqueue(state, item('t3_a'), day + 120_000);
  assert.deepEqual([state.day, state.posts, state.comments], ['2026-12-11', 1, 0]);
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
  assert.equal(manifest.version, '0.7.0');
  assert.deepEqual(manifest.content_scripts.map(script => script.matches),
    [['https://www.reddit.com/*', 'https://old.reddit.com/*']]);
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
