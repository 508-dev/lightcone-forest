import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  countWords,
  domainOf,
  escapeHtml,
  renderEdition,
  safeHref,
  type EditionRenderInput,
  type LeadStory,
} from '../src/edition/render.ts';
import { editionUrn, forFeed, renderAtom, renderJsonFeed, type EditionForFeed } from '../src/feed/render.ts';

function lead(overrides: Partial<LeadStory> = {}): LeadStory {
  return {
    rank: 1,
    title: '<script>alert(1)</script>',
    url: 'https://example.com/?a=1&b=2',
    domain: 'example.com',
    points: 5,
    comments: 2,
    discussionUrl: 'https://news.ycombinator.com/item?id=1',
    summary: '<b>bold</b> & more',
    keyPoints: ['<i>point</i>'],
    narrative: 'pushback narrative',
    quotes: [{ author: 'a<b>', text: '"quoted" & stuff', commentId: '9' }],
    likeHref: 'http://127.0.0.1:47801/f/tok.like',
    lessHref: 'http://127.0.0.1:47801/f/tok.less',
    themeLinks: [{ theme: 'post-quantum <crypto>', likeHref: 'http://x/f/t1', lessHref: 'http://x/f/t2' }],
    archived: false,
    ...overrides,
  };
}

function input(overrides: Partial<EditionRenderInput> = {}): EditionRenderInput {
  return {
    day: '2026-12-09',
    leads: [lead()],
    briefs: [
      {
        title: 'a brief',
        url: 'https://example.com/brief',
        domain: 'example.com',
        points: 3,
        oneLine: '<i>gist</i>',
        likeHref: 'http://x/f/b1',
      },
    ],
    omittedCount: 4,
    models: ['qwen36-35b'],
    style: 'editorial',
    showThemeLinks: true,
    storyCount: 2,
    minutes: 3,
    ...overrides,
  };
}

test('escapeHtml escapes the five special characters', () => {
  assert.equal(escapeHtml('<>&"\''), '&lt;&gt;&amp;&quot;&#39;');
});

test('domainOf extracts the hostname', () => {
  assert.equal(domainOf('https://example.com/path?q=1'), 'example.com');
  assert.equal(domainOf('not a url'), '');
});

test('renderEdition escapes every untrusted string', () => {
  const html = renderEdition(input());
  assert.equal(html.includes('<script>'), false);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;b&gt;bold&lt;/b&gt;'));
  assert.ok(html.includes('a=1&amp;b=2'));
  assert.ok(html.includes('&quot;quoted&quot;'));
  assert.ok(html.includes('post-quantum &lt;crypto&gt;'));
});

test('safeHref only lets absolute http(s) URLs through', () => {
  assert.equal(safeHref('https://example.com/a', '#'), 'https://example.com/a');
  assert.equal(safeHref('http://example.com/', '#'), 'http://example.com/');
  assert.equal(safeHref('javascript:alert(1)', '#'), '#');
  assert.equal(safeHref('JaVaScRiPt:alert(1)', '#'), '#');
  assert.equal(safeHref('data:text/html,<b>x</b>', '#'), '#');
  assert.equal(safeHref('/relative', '#'), '#');
  assert.equal(safeHref(null, 'fallback'), 'fallback');
});

test('renderEdition never links a non-http(s) story URL', async () => {
  const html = renderEdition(
    input({
      leads: [lead({ url: 'javascript:alert(1)' })],
      briefs: [{ title: 'b', url: 'data:text/html,x', domain: '', points: 1, oneLine: 'x', likeHref: 'http://x/f/b' }],
    }),
  );
  assert.equal(/javascript:/i.test(html), false);
  assert.equal(html.includes('data:text/html'), false);
  const { JSDOM } = await import('jsdom');
  assert.equal(new JSDOM(html).window.document.querySelector('h3.story__title a')!.getAttribute('href'), 'https://news.ycombinator.com/item?id=1');
});

test('renderEdition shows the header with story count and reading time', () => {
  const html = renderEdition(input());
  assert.match(html, /2 stories · about 3 minutes/);
});

test('renderEdition renders the discussion narrative and quotes as blockquotes', () => {
  const html = renderEdition(input());
  assert.ok(html.includes('<h4>Discussion</h4>'));
  assert.ok(html.includes('pushback narrative'));
  assert.ok(html.includes('<blockquote class="quote">'));
  assert.ok(html.includes('https://news.ycombinator.com/item?id=9'));
});

test('bullets style renders key points instead of the narrative summary', () => {
  const html = renderEdition(input({ style: 'bullets' }));
  assert.ok(html.includes('<ul>'));
  assert.ok(html.includes('&lt;i&gt;point&lt;/i&gt;'));
  assert.equal(html.includes('<b>bold</b>'), false);
});

test('showThemeLinks=false hides theme links', () => {
  const withThemes = renderEdition(input());
  assert.ok(withThemes.includes('<details class="tune">'), 'theme tuning sits in a disclosure');
  assert.ok(withThemes.includes('<span class="theme">post-quantum &lt;crypto&gt;</span>'));
  assert.ok(withThemes.includes('aria-label="More like theme post-quantum &lt;crypto&gt;: '));
  assert.ok(withThemes.includes('aria-label="Less like theme post-quantum &lt;crypto&gt;: '));
  const without = renderEdition(input({ showThemeLinks: false }));
  assert.equal(without.includes('like theme'), false);
  assert.equal(without.includes('tune'), false);
});

test('the omitted footer says how many were left out and links to the left-out page or the HN front page', () => {
  const html = renderEdition(input());
  assert.match(html, /4 left out of <span dir="auto">In brief<\/span>/);
  assert.ok(html.includes('https://news.ycombinator.com/front?day=2026-12-09'));
  assert.doesNotMatch(html, /and 4 more|left out here/);
  const left = renderEdition(input({ leftOut: { count: 4, href: 'http://127.0.0.1:47801/editions/e1/left-out' } }));
  assert.match(left, /href="http:\/\/127\.0\.0\.1:47801\/editions\/e1\/left-out#left-out-in-brief"><span>4 left out of <span dir="auto">In brief<\/span><\/span><\/a>/);
  assert.doesNotMatch(left, /and 4 more|left out here|news\.ycombinator\.com\/front/);
  const none = renderEdition(input({ omittedCount: 0 }));
  assert.equal(none.includes('left out of'), false);
});

test('countWords counts whitespace-separated words', () => {
  assert.equal(countWords('one two three'), 3);
  assert.equal(countWords('  a   b '), 2);
});

function assertWellFormedXml(xml: string): void {
  const tags = xml.match(/<\/?[a-zA-Z][^>]*>/g) ?? [];
  const name = (tag: string): string =>
    tag
      .replace(/^<\/?/, '')
      .replace(/>$/, '')
      .trim()
      .split(/\s/)[0]!;
  const stack: string[] = [];
  for (const tag of tags) {
    if (tag.startsWith('<?')) continue;
    if (tag.startsWith('</')) {
      assert.equal(stack.pop(), name(tag), `mismatched ${tag}`);
    } else if (!tag.endsWith('/>')) {
      stack.push(name(tag));
    }
  }
  assert.equal(stack.length, 0, 'unclosed tags');
}

test('renderAtom produces well-formed XML with escaped content', () => {
  const edition: EditionForFeed = {
    id: 'e1',
    workspace_id: 'w1',
    kind: 'hn',
    period: '2026-12-09',
    title: 'HN — 2026-12-09',
    html: renderEdition(input()),
    created_at: new Date('2026-12-10T00:00:00Z'),
  };
  const atom = renderAtom([edition], 'w1');
  assert.ok(atom.startsWith('<?xml version="1.0"'));
  assertWellFormedXml(atom);
  assert.equal(atom.includes('<script>'), false);
  assert.ok(atom.includes(editionUrn('w1', 'hn', '2026-12-09')));
});

test('renderJsonFeed returns JSON Feed 1.1 with stable URN ids', () => {
  const edition: EditionForFeed = {
    id: 'e1',
    workspace_id: 'w1',
    kind: 'hn',
    period: '2026-12-09',
    title: 't',
    html: '<p>hi</p>',
    created_at: new Date('2026-12-10T00:00:00Z'),
  };
  const feed = renderJsonFeed([edition], 'w1') as {
    version: string;
    items: Array<{ id: string; content_html: string }>;
  };
  assert.equal(feed.version, 'https://jsonfeed.org/version/1.1');
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0]!.id, editionUrn('w1', 'hn', '2026-12-09'));
  assert.equal(feed.items[0]!.content_html, '<p>hi</p>');
});

test('v2 styles escape sections and source labels, allow only HTTP(S), and round-trip through feeds', async () => {
  const { JSDOM } = await import('jsdom');
  for(const style of ['editorial','bullets'] as const){
    const html=renderEdition(input({style,leads:[lead({isHn:false,url:'javascript:bad()',discussionUrl:'data:text/plain,bad',
      domain:'',sourceTitle:'<img src=x>',alsoIn:['<script>bad</script>'],likeHref:'javascript:bad()',lessHref:'https://example.test/less'})],
      sections:[{name:'Science <script>&',isHn:false,omittedCount:3,briefs:[{
        isHn:false,title:'A <title>',url:'data:text/html,bad',domain:'',sourceTitle:'<feed>',points:0,
        oneLine:'<img onerror=bad>',likeHref:'https://example.test/like',lessHref:'javascript:bad()',alsoIn:['<other>']} ]},
        {name:'Hacker News',isHn:true,omittedCount:2,briefs:[]}],
    }));
    const dom=new JSDOM(html); const doc=dom.window.document;
    assert.equal(doc.querySelectorAll('script,style,img,iframe').length,0);
    for(const a of doc.querySelectorAll('a')) if(!a.getAttribute('href')!.startsWith('#')) assert.match(a.href,/^https?:\/\//);
    assert.match(doc.body.textContent!,/Science <script>&/);
    assert.doesNotMatch(html,/<h3[^>]*>Discussion|<blockquote>|like theme:/);
    assert.equal([...doc.querySelectorAll('a')].filter(a=>a.textContent?.includes('left out of')).length,1);
    const edition:EditionForFeed={id:'v2',workspace_id:'w',kind:'daily',period:'2026-12-10',title:'Daily <&>',html,created_at:new Date('2026-12-11T00:00:00Z')};
    const xml=new JSDOM(renderAtom([edition],'w'),{contentType:'application/xml'});
    assert.equal(xml.window.document.querySelector('content')!.textContent,forFeed(html));assert.notEqual(forFeed(html),html,'the web-only slots are dropped');
    assert.equal(xml.window.document.querySelector('author name')!.textContent,'Lightcone Forest');
    const json=JSON.parse(JSON.stringify(renderJsonFeed([edition],'w')));
    assert.equal(json.items[0].content_html,forFeed(html));assert.equal(json.version,'https://jsonfeed.org/version/1.1');
    assert.equal(json.feed_url,undefined);
    dom.window.close();xml.window.close();
  }
});


test('a short edition uses singular reading time and omits an empty brief heading',()=>{
 const html=renderEdition(input({minutes:1,sections:[{name:'Newsletters',isHn:false,briefs:[],omittedCount:0}]}));
 assert.match(html,/about 1 minute<\/p>/);assert.doesNotMatch(html,/In brief/);
});

test('vote links form one labelled group that still reads as plain text in feed readers', async () => {
  const { JSDOM } = await import('jsdom');
  const html = renderEdition(input());
  const doc = new JSDOM(html).window.document;
  const group = doc.querySelector('p.votes')!;
  assert.ok(group, 'lead votes are grouped');
  assert.deepEqual([...group.querySelectorAll('a.vote')].map(a => a.textContent), ['Like', 'Less like this']);
  assert.equal(group.textContent, 'Like · Less like this');
  const title = doc.querySelector('h3.story__title a')!.textContent!;
  assert.deepEqual([...group.querySelectorAll('a.vote')].map(a => a.getAttribute('aria-label')), [`Like: ${title}`, `Less like this: ${title}`],
    'every control names its story and starts with its visible words');
  assert.ok(group.querySelector('a.vote--less')?.textContent === 'Less like this');
  const tune = doc.querySelector('details.tune')!;
  assert.deepEqual([...tune.querySelectorAll('a.vote')].map(a => a.textContent), ['More', 'Less']);
  assert.match(tune.querySelector('a.vote')!.getAttribute('aria-label')!, /^More like theme post-quantum <crypto>: /);
  const row = tune.querySelector('li')!;
  assert.equal(row.querySelector('.theme')!.textContent, 'post-quantum <crypto>', 'each row keeps the theme text and both controls in one li');
  assert.deepEqual([...row.querySelectorAll('.pair a.vote')].map(a => a.textContent), ['More', 'Less']);
  const brief = doc.querySelector('.brief span.votes')!;
  assert.equal(brief.textContent, 'Like');
  assert.equal(brief.closest('.brief__meta')!.querySelector('.brief__src')!.textContent, 'example.com · 3 points');
  assert.equal(brief.querySelectorAll('a.vote').length, 1);
});
