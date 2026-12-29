// #13: the edition's markup, its date, the stored-edition path, "Why is this here?" and the feeds.
// Invented stories on *.example.test hosts. No model is called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, enrichFor, fakeModels } from './run-fixtures.ts';
import { Browser } from './ui-helpers.ts';
import { setSetting } from '../src/edition/settings.ts';
import { sanitizeEditionHtml } from '../src/account/import.ts';
import { renderEditionEmail } from '../src/mail/edition-render.ts';
import { renderEdition, renderLead, renderedWords, whyMarker, type EditionRenderInput, type LeadStory, type BriefStory } from '../src/edition/render.ts';
import { dayInWords, editionName } from '../src/edition/day.ts';
import { forFeed, renderAtom, renderJsonFeed, type EditionForFeed } from '../src/feed/render.ts';
import { ledgerOf, ledeOf, type WhyStory } from '../src/server/ui/edition-why.ts';

let t: TestDb;
let models: Awaited<ReturnType<typeof fakeModels>>;
before(async () => { t = await setupTestDb(); models = await fakeModels(); });
after(async () => { if (models) await models.close(); if (t) await teardownTestDb(t); });

function dom<T>(body: string, fn: (document: Document) => T): T { const d = new JSDOM(body); try { return fn(d.window.document); } finally { d.window.close(); } }
const ISO_DAY = /\b\d{4}-\d{2}-\d{2}\b/;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function lead(n: number, over: Partial<LeadStory> = {}): LeadStory {
  return {
    itemId: id(n), anchor: `story-${id(n)}`, section: 'Hacker News', rank: n, title: `Lead ${n} שלום & more`, url: `https://story-${n}.example.test/a`, domain: `story-${n}.example.test`,
    points: 10 * n, comments: 3, discussionUrl: `https://news.ycombinator.com/item?id=${n}`, summary: `Summary of lead ${n}.`, keyPoints: [],
    narrative: 'Commenters weighed the trade-offs.',
    quotes: [{ author: 'ann', text: 'First quote.', commentId: '11' }, { author: 'bo', text: 'Second quote.', commentId: '12' }],
    likeHref: `http://127.0.0.1:47801/f/like${n}.sig`, lessHref: `http://127.0.0.1:47801/f/less${n}.sig`,
    themeLinks: [{ theme: 'Ferries', likeHref: `http://127.0.0.1:47801/f/tl${n}.sig`, lessHref: `http://127.0.0.1:47801/f/ts${n}.sig` },
      { theme: 'Batteries', likeHref: `http://127.0.0.1:47801/f/tl2${n}.sig`, lessHref: `http://127.0.0.1:47801/f/ts2${n}.sig` }],
    archived: false,
    reactions: [
      { network: 'Bluesky', gist: 'Bluesky liked it.', stance: 'supportive', quotes: [{ text: 'Great.', handle: 'a.example', url: 'https://bsky.example.test/p/1' }, { text: 'Also great.', handle: 'b.example', url: 'https://bsky.example.test/p/2' }] },
      { network: 'Mastodon', gist: null, stance: 'mixed', quotes: [{ text: 'Mixed.', handle: 'c@m.example', url: 'https://m.example.test/p/3' }] },
    ],
    ...over,
  };
}
function brief(n: number, over: Partial<BriefStory> = {}): BriefStory {
  return { itemId: id(n), anchor: `story-${id(n)}`, title: `Brief ${n}`, url: `https://brief-${n}.example.test/a`, domain: `brief-${n}.example.test`, points: n, oneLine: `One line ${n}.`,
    likeHref: `http://127.0.0.1:47801/f/bl${n}.sig`, lessHref: `http://127.0.0.1:47801/f/bs${n}.sig`, ...over };
}
function input(over: Partial<EditionRenderInput> = {}): EditionRenderInput {
  return { day: '2026-12-18', leads: [lead(1), lead(2, { quotes: [], narrative: '', reactions: [], themeLinks: [] })],
    briefs: [], omittedCount: 0, models: ['demo-chat'], style: 'editorial', showThemeLinks: true, storyCount: 9, minutes: 4,
    sections: [{ name: 'Science', isHn: false, omittedCount: 2, briefs: [3, 4, 5, 6, 7].map(n => brief(n)) }, { name: 'Hacker News', isHn: true, omittedCount: 1, briefs: [brief(8), brief(9)] }],
    social: { summary: 'A summary of the day.', topics: [] },
    leftOut: { count: 12, href: 'http://127.0.0.1:47801/editions/e1/left-out', tally: { lowered: 2, notReady: 1, grouped: 3, didntFit: 6, held: 0 } },
    ...over };
}

// ── the date, in words ──────────────────────────────────────────────────────

test('the day is in words, from the calendar date, and an ISO date is never shown', () => {
  assert.equal(dayInWords('2026-12-18'), 'Friday 18 December 2026');
  assert.equal(dayInWords('2026-02-29'), '2026-02-29', 'not a date: unchanged');
  assert.equal(editionName('daily', '2026-12-18', 'Daily edition — 2026-12-18'), 'Daily edition, Friday 18 December 2026');
  assert.equal(editionName('hn', '2026-12-18', 'Stored'), 'Stored');
  // The fragment carries no day heading at all: the page and the feed entry carry the date.
  const text = dom(renderEdition(input()), d => d.body.textContent!);
  assert.doesNotMatch(text, ISO_DAY);
  assert.doesNotMatch(text, /Friday|December/);
});

// ── the markup ──────────────────────────────────────────────────────────────

test('leads are story articles: h2 sections, h3 stories, h4 Discussion and Reactions, titles with dir="auto"', () => {
  dom(renderEdition(input()), doc => {
    assert.deepEqual([...doc.querySelectorAll('h2')].map(h => h.id), ['open-h', 'inside-h', 'front-h', 'brief-h', 'colo-h', '']);
    const articles = [...doc.querySelectorAll('article.story')];
    assert.equal(articles.length, 2);
    const first = articles[0]!;
    assert.ok(first.classList.contains('lead') && first.classList.contains('story--splash'));
    assert.equal(first.id, `story-${id(1)}`);
    for (const part of ['.story__head', '.story__main', '.story__foot']) assert.ok(first.querySelector(`:scope > ${part}`), part);
    assert.ok(first.querySelector(':scope > details.lead-more .story__rail'), 'the reactions rail sits inside the lead disclosure');
    assert.equal(first.querySelector('h3.story__title')!.tagName, 'H3');
    assert.deepEqual([...first.querySelectorAll('h4')].map(h => h.textContent), ['Discussion', 'Reactions']);
    // The second lead has nothing beyond its summary: a short lead, without discussion or rail.
    assert.ok(articles[1]!.classList.contains('story--short'));
    assert.equal(articles[1]!.querySelector('.discussion, .story__rail'), null);
    // dir="auto" on every title and summary, so Hebrew and Arabic read right to left.
    for (const el of doc.querySelectorAll('.story__title a, .brief h4 a, .brief__sum, .story__summary')) assert.equal(el.getAttribute('dir'), 'auto', el.textContent!);
    // Kicker and tag are separate words, not run together.
    assert.match(doc.querySelector('.story__head .kicker')!.textContent!, /^Hacker News$/);
  });
});

test('reactions are one block per network with a real blockquote per quote; extra quotes fold', () => {
  dom(renderLead(lead(1), 'editorial', true), doc => {
    const networks = [...doc.querySelectorAll('.story__rail .network')];
    assert.deepEqual(networks.map(n => n.querySelector('h5')!.textContent), ['Bluesky', 'Mastodon']);
    assert.equal(doc.querySelectorAll('.story__rail blockquote.rquote').length, 3);
    assert.equal(doc.querySelectorAll('.story__rail > section > blockquote, .story__rail .network > blockquote').length, 1, 'one quote in view');
    assert.equal(doc.querySelectorAll('details.more').length, 3, 'discussion, Bluesky and Mastodon each fold their extras');
    assert.match(networks[1]!.querySelector('p')!.textContent!, /People you follow on Mastodon were divided/, 'no gist: a plain stance phrase');
    assert.equal(doc.querySelector('.story__rail footer a')!.getAttribute('href'), 'https://bsky.example.test/p/1');
  });
});

test('a story shows two controls; theme votes sit behind "Tune themes (n)"; names include the story title', () => {
  dom(renderLead(lead(1), 'editorial', true), doc => {
    const foot = doc.querySelector('.story__foot')!;
    const direct = [...foot.querySelectorAll(':scope > .votes a.vote')];
    assert.deepEqual(direct.map(a => a.textContent), ['Like', 'Less like this']);
    assert.equal(foot.querySelectorAll('a.vote').length, 2 + 4, 'the four theme votes are in the foot, but only inside the disclosure');
    const tune = foot.querySelector(':scope > details.tune')!;
    assert.equal(tune.querySelectorAll('a.vote').length, 4);
    assert.match(tune.querySelector('summary')!.textContent!, /^Tune themes \(2\)$/);
    assert.deepEqual([...foot.querySelectorAll(':scope > .votes a.vote')].map(a => a.getAttribute('aria-label')),
      ['Like: Lead 1 שלום & more', 'Less like this: Lead 1 שלום & more']);
    for (const a of foot.querySelectorAll('a.vote')) assert.ok(a.getAttribute('aria-label')!.startsWith(a.textContent!), 'the visible words start the name');
    assert.equal(foot.textContent!.replace(/\s+/g, ' ').includes('Like · Less like this'), true, 'plain text keeps the separator');
  });
  assert.doesNotMatch(renderLead(lead(1), 'editorial', false), /Tune themes/);
});

test('in brief: a headline, one line, and the controls on the meta line; long sections fold their tail; each has a Why is this here? slot', () => {
  const html = renderEdition(input());
  dom(html, doc => {
    const science = doc.querySelector('section.brief-section#brief-science')!;
    assert.equal(science.querySelectorAll('li.brief').length, 5);
    assert.equal(science.querySelectorAll(':scope > ul.briefs > li').length, 2, 'two in view');
    assert.equal(science.querySelectorAll(':scope > details.more-briefs li.brief').length, 3);
    assert.match(science.querySelector('summary')!.textContent!, /^3 more stories in Science$/);
    const hn = doc.querySelector('#brief-hacker-news')!;
    assert.equal(hn.querySelector('details.more-briefs'), null, 'a short section shows everything');
    const meta = science.querySelector('li.brief .brief__meta')!;
    assert.equal(meta.querySelectorAll('a.vote').length, 2, 'controls are on the meta line, never mid-sentence');
    assert.equal(science.querySelector('li.brief p.brief__sum')!.querySelector('a'), null);
    assert.match(html, new RegExp(`<!--lf:why-link:${id(3)}-->`));
  });
  assert.match(html, /2 left out of <span dir="auto">Science<\/span>/);
  assert.doesNotMatch(html, /and 2 more|left out here/);
});

test('the colophon previews the tally and links to what was left out; an empty edition says so', () => {
  dom(renderEdition(input()), doc => {
    const colophon = doc.querySelector('section.colophon')!;
    assert.deepEqual([...colophon.querySelectorAll('.tally > div')].map(d => d.textContent), ['lowered by your feedback2', 'weren’t ready1', 'grouped with another story3', 'didn’t fit the word budget6']);
    assert.equal(colophon.querySelector('a.btn')!.getAttribute('href'), 'http://127.0.0.1:47801/editions/e1/left-out');
    assert.match(colophon.textContent!, /considered 21 stories and showed 9/);
    assert.match(colophon.textContent!, /Models: demo-chat/);
  });
  dom(renderEdition(input({ leads: [], sections: [], social: undefined, storyCount: 0, leftOut: undefined })), doc => {
    assert.match(doc.querySelector('.edition__empty')!.textContent!, /No stories made this edition/);
    assert.equal(doc.querySelector('.inside, .colophon, .edition__stats'), null);
  });
});

test('"In this edition" counts each part and links to it; ids are unique', () => {
  dom(renderEdition(input()), doc => {
    const rows = [...doc.querySelectorAll('.inside > ul > li > a')].map(a => a.textContent!.replace(/\s+/g, ' ').trim());
    assert.deepEqual(rows, ['Front page 2', 'In brief 7', 'What was left out 12']);
    assert.deepEqual([...doc.querySelectorAll('.inside ul ul a')].map(a => a.getAttribute('href')), ['#brief-science', '#brief-hacker-news']);
    const ids = [...doc.querySelectorAll('[id]')].map(e => e.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});


// ── the phone edition (h2n): opening, lead fold, In brief labels ─────────────

test('the phone opening folds a long summary at a boundary, keeps the full summary in the page, and needs no script (I6)', () => {
  const summary = 'North Sound electric ferries lead today after cutting winter fuel bills 61%, with people you follow praising the buffers and noting refit costs. On the software side, compaction cut tail latency by 80%.';
  const html = renderEdition(input({ social: { summary, topics: [] } }));
  assert.doesNotMatch(html, /<script|\son[a-z]+\s*=|style="/i);
  dom(html, doc => {
    const peek = doc.querySelector('.opening__text--peek')!;
    const fold = doc.querySelector('details.opening__full')!;
    assert.ok(peek, 'the phone preview is shown');
    assert.ok(fold, 'the full summary is a native disclosure');
    assert.equal(fold.hasAttribute('open'), false, 'closed by default');
    assert.equal(fold.querySelector('summary')!.textContent, 'Read the full summary');
    assert.equal(fold.querySelector('p.opening__text')!.textContent, summary, 'the full summary stays in the page for search, copy and screen readers');
    const preview = peek.textContent!;
    assert.ok(summary.startsWith(preview));
    assert.ok(preview.length > 0 && preview.length < summary.length);
    const next = summary.slice(preview.length);
    assert.ok(/[.!?]$/.test(preview) || /^[,;:—–\s]/.test(next), `cut at a sentence or clause boundary, got "${preview}"`);
    assert.ok(!/[\p{L}\p{N}]/u.test(next[0] ?? ''), 'never cut mid-word');
  });
  // A short summary stays one plain paragraph with no disclosure.
  const short = renderEdition(input({ social: { summary: 'A short summary.', topics: [] } }));
  assert.match(short, /<p class="opening__text" dir="auto">A short summary\.<\/p>/);
  assert.doesNotMatch(short, /opening__full/);
});

test('the edition folds are native details with no script or inline handler (I6)', () => {
  const summary = 'A long opening summary that goes past the phone preview limit, with a comma boundary in the middle, and then a second sentence that carries on for a while.';
  const html = renderEdition(input({ social: { summary, topics: [] } }));
  dom(html, doc => {
    assert.equal(doc.querySelectorAll('script, style, [onclick], [onchange], [oninput]').length, 0);
    const folds = [...doc.querySelectorAll('details.opening__full, details.lead-more, details.more-briefs')];
    assert.ok(folds.length >= 3);
    for (const fold of folds) {
      assert.equal(fold.hasAttribute('open'), false, 'closed by default');
      assert.ok(fold.querySelector(':scope > summary'), 'each fold has its native summary control');
    }
    assert.ok(doc.querySelector('details.opening__full > p.opening__text'), 'the full summary is in the page');
    assert.ok(doc.querySelector('details.lead-more > .story__rail'));
  });
});

test('a lead with reactions folds Reactions and extra quotes into one closed disclosure (I6)', () => {
  dom(renderEdition(input()), doc => {
    const articles = [...doc.querySelectorAll('article.story')];
    const first = articles[0]!;
    assert.equal(first.querySelectorAll(':scope > details.lead-more').length, 1);
    const fold = first.querySelector(':scope > details.lead-more')!;
    assert.equal(fold.hasAttribute('open'), false, 'closed by default');
    assert.equal(fold.querySelector('summary')!.textContent!.replace(/\s+/g, ' ').trim(), 'Reactions and a quote (4)');
    assert.ok(fold.querySelector('.discussion-rest'), 'the extra discussion quote is in the fold');
    assert.equal(fold.querySelectorAll('.discussion-rest blockquote.quote').length, 1);
    assert.equal(fold.querySelectorAll('.story__rail .network').length, 2, 'both reaction networks are in the fold');
    for (const n of [3, 4, 5, 6, 7]) assert.equal(fold.querySelector(`#story-${id(n)}`), null, 'the fold is per lead, not global');
    // Headline, summary, discussion link and the feedback controls stay outside the fold.
    const visible = first.cloneNode(true) as Element;
    visible.querySelector(':scope > details.lead-more')!.remove();
    assert.match(visible.textContent!, /Lead 1/);
    assert.match(visible.textContent!, /Summary of lead 1/);
    assert.match(visible.textContent!, /Hacker News discussion/);
    assert.match(visible.textContent!, /Discussion/);
    assert.match(visible.textContent!, /First quote\./);
    assert.match(visible.textContent!, /Like/);
    assert.match(visible.textContent!, /Less like this/);
    assert.doesNotMatch(visible.textContent!, /Reactions|Bluesky liked it\.|Mastodon/);
    // The lead with neither reactions nor a quote is a short lead and has no fold.
    const second = articles[1]!;
    assert.ok(second.classList.contains('story--short'));
    assert.equal(second.querySelector('details'), null);
  });
  // Reactions with no extra discussion quote still fold behind one summary.
  const reactionOnly = renderLead(lead(1, { quotes: [], narrative: '' }), 'editorial', true);
  dom(reactionOnly, doc => {
    const fold = doc.querySelector('details.lead-more')!;
    assert.ok(fold);
    assert.match(fold.querySelector('summary')!.textContent!, /^Reactions \(3\)$/);
    assert.equal(fold.querySelector('.discussion-rest'), null);
  });
});

test('In brief labels its folded stories and its left-out link separately, with and without a left-out page (I7)', () => {
  dom(renderEdition(input()), doc => {
    const science = doc.querySelector('section.brief-section#brief-science')!;
    const fold = science.querySelector(':scope > details.more-briefs')!;
    assert.equal(fold.hasAttribute('open'), false);
    assert.match(fold.querySelector('summary')!.textContent!.replace(/\s+/g, ' ').trim(), /^3 more stories in Science$/);
    const line = science.querySelector(':scope > p.more-line')!;
    const link = line.querySelector('a')!;
    assert.equal(link.textContent, '2 left out of Science');
    assert.match(link.getAttribute('href')!, /\/left-out#left-out-science$/);
    assert.equal(link.querySelector('span[dir]')!.getAttribute('dir'), 'auto', 'the section name is isolated for RTL');
    assert.equal(link.childNodes.length, 1, 'one element inside the inline-flex link, so the space before the name survives');
    assert.equal(link.firstElementChild!.textContent, '2 left out of Science');
    assert.equal(fold.contains(line), false, 'the left-out label is separate from the disclosure');
    assert.doesNotMatch(science.textContent!, /and \d+ more|left out here/);
    const hn = doc.querySelector('#brief-hacker-news')!;
    assert.equal(hn.querySelector('details.more-briefs'), null, 'a short section keeps one control: none, it shows all its stories');
    assert.equal(hn.querySelector('p.more-line a')!.textContent, '1 left out of Hacker News');
  });
  dom(renderEdition(input({ leftOut: undefined })), doc => {
    const science = doc.querySelector('#brief-science')!;
    assert.equal(science.querySelector('p.more-line a'), null);
    assert.equal(science.querySelector('p.more-line')!.textContent, '2 left out of Science');
    const hn = doc.querySelector('#brief-hacker-news')!;
    assert.equal(hn.querySelector('p.more-line a')!.textContent, '1 left out of Hacker News');
    assert.match(hn.querySelector('p.more-line a')!.getAttribute('href')!, /news\.ycombinator\.com\/front\?day=2026-12-18/);
  });
  const noOmitted = input();
  noOmitted.sections = noOmitted.sections!.map(s => s.name === 'Science' ? { ...s, omittedCount: 0 } : s);
  dom(renderEdition(noOmitted), doc => {
    assert.equal(doc.querySelector('#brief-science p.more-line'), null, 'a section with nothing left out gets no left-out label');
  });
});

test('renderedWords does not count the opening fold summary, so the word budget is unchanged (B1)', () => {
  const summary = 'A long opening summary that crosses the phone preview limit, with a comma in the middle so the fold can cut there. It keeps going with another sentence and a few more words.';
  const folded = renderEdition(input({ social: { summary, topics: [] } }));
  const oldMarkup = folded.replace(
    /<p class="opening__text opening__text--peek"[^>]*>[\s\S]*?<\/p><details class="opening__full"><summary>[\s\S]*?<\/summary>([\s\S]*?)<\/details>/,
    '$1',
  );
  assert.notEqual(oldMarkup, folded);
  assert.equal(renderedWords(folded), renderedWords(oldMarkup), 'the long summary fold counts the same as the old plain paragraph');
  const oldOnly = '<p class="edition__stats">1 story · about 1 minute</p><section class="opening" aria-labelledby="open-h"><div><h2 id="open-h" class="label">At a glance</h2><p class="opening__text" dir="auto">One two three, four.</p></div></section>';
  const foldedOnly = oldOnly.replace(
    '<p class="opening__text" dir="auto">One two three, four.</p>',
    '<p class="opening__text opening__text--peek" dir="auto">One two</p><details class="opening__full"><summary>Read the full summary</summary><p class="opening__text" dir="auto">One two three, four.</p></details>',
  );
  assert.equal(renderedWords(oldOnly), 13, 'hand-count of the old markup');
  assert.equal(renderedWords(foldedOnly), 13, 'the summary control adds no words');
});

test('feed output unwraps the phone folds, drops the preview and Contents links, and keeps the whole story (S4)', () => {
  const summary = 'A long opening summary that crosses the phone preview limit, with a comma in the middle so the fold can cut there. It keeps going with another sentence and a few more words.';
  const html = renderEdition(input({ social: { summary, topics: [] } }));
  const feed = forFeed(html);
  assert.doesNotMatch(feed, /opening__full|opening__text--peek|lead-more|contents-link|Read the full summary|#inside-h/);
  assert.doesNotMatch(feed, /<summary>One more quote<\/summary><\/details><\/details>/, 'the lead fold is not closed around its content');
  assert.equal((feed.match(new RegExp(summary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length, 1, 'the opening appears once');
  assert.match(feed, /Bluesky liked it\./);
  assert.match(feed, /First quote\./);
  assert.match(feed, /Second quote\./);
  assert.match(feed, /class="story__rail"/);
  dom(feed, doc => {
    assert.ok(doc.querySelector('section.discussion'));
    assert.ok(doc.querySelector('aside.story__rail'));
    assert.equal(doc.querySelector('details.lead-more'), null);
    assert.equal(doc.querySelector('details.opening__full'), null);
  });
});

// ── the ledger ──────────────────────────────────────────────────────────────

const whyStory = (over: Partial<WhyStory> = {}): WhyStory => ({ itemId: id(1), title: 'A story', decision: 'lead', section: 'Hacker News', score: 1.476, coverage: 4,
  features: { engagement: 1, coverage: 0.75, sectionPercentile: 1, social: 1, storySimilarity: 0, themeSimilarity: 0.88 }, reasons: [],
  preferences: { themeLike: { theme: 'Regional ferries', similarity: 0.85, interest: true } }, social: { authors: 6, attention: 1, networks: ['bluesky'], matches: [] }, ...over });
const ctx = { weights: { engagement: 1, storySimilarity: 1, themeSimilarity: 0.3 }, coverageWeight: 0.15, socialWeight: 0.1, sectionWeights: { 'Hacker News': 1 } };

test('the ledger adds up to the score, in words, with no ids; an old trace falls back to its reasons', () => {
  const rows = ledgerOf(whyStory(), ctx)!;
  assert.deepEqual(rows.map(r => r.name), ['Base', 'Coverage', 'Interest', 'Social', 'Score']);
  assert.deepEqual(rows.map(r => r.value), ['1.000', '+0.112', '+0.264', '+0.100', '1.476']);
  assert.match(rows[2]!.text, /^Matches your interest “Regional ferries”$/);
  assert.equal(ledgerOf(whyStory({ score: 3 }), ctx), null, 'rows that do not add up are not shown');
  assert.equal(ledgerOf(whyStory(), {}), null, 'no weights, no ledger');
  const turnedDown = ledgerOf(whyStory({ score: 1.476 - 2 * 0.264, features: { engagement: 1, coverage: 0.75, social: 1, themeSimilarity: -0.88 }, preferences: { themeLess: { theme: 'Gadget launches', similarity: 0.85, interest: true } } }), ctx)!;
  assert.equal(turnedDown[2]!.text, 'Matches a topic you have turned down “Gadget launches”', 'the same words as the lede, not "your interest"');
  assert.equal(ledeOf(whyStory()), 'Shown as a lead in Hacker News. It was carried by 4 sources, matches your interest “Regional ferries”, and was discussed by 6 people you follow.');
  assert.equal(ledeOf(whyStory({ coverage: 1, features: { engagement: 1 }, social: null })), 'Shown as a lead in Hacker News. It ranked well in its section on its own.');
});

// ── the page, the stored-edition path and the feeds ─────────────────────────

async function storeEdition(workspaceId: string, period: string, html: string, trace: unknown): Promise<string> {
  return (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace)
    values (${workspaceId},'daily',${period},${`Daily edition — ${period}`},${html},${JSON.stringify(trace)}) returning id`.execute(t.systemDb)).rows[0]!.id;
}
const stories = [
  { itemId: id(1), title: 'Lead 1', section: 'Hacker News', decision: 'lead', score: 0.9, coverage: 1, features: { engagement: 0.9, coverage: 0, sectionPercentile: 0.9, social: 0, storySimilarity: 0, themeSimilarity: 0 },
    group: { key: 'k1', sources: 1, members: [] }, reasons: ['Hacker News: percentile 0.90'], social: null, embedding: { id: id(900), model: 'embed', status: 'done' } },
  { itemId: id(2), title: 'Lead 2', section: 'Hacker News', decision: 'lead', score: 1.0, features: { engagement: 1 }, reasons: [] },
  ...[3, 4, 5, 6, 7].map(n => ({ itemId: id(n), title: `Brief ${n}`, section: 'Science', decision: 'brief', score: 0.9 - n / 100, coverage: 1, features: { engagement: 0.9 - n / 100 }, reasons: [] })),
  ...[8, 9].map(n => ({ itemId: id(n), title: `Brief ${n}`, section: 'Hacker News', decision: 'brief', score: 0.5, features: { engagement: 0.5 }, reasons: [] })),
];
const traceOf = { weights: { engagement: 1, storySimilarity: 1, themeSimilarity: 1 }, coverageWeight: 0.2, socialWeight: 0.1, sectionWeights: {}, sectionOrder: ['Hacker News', 'Science'], stories };

test('the edition page: a masthead with the date in words, "Why is this here?" in each lead, an index entry for each brief', async () => {
  const a = await signedIn(t, 'Edition page', { enrich: enrichFor(models.url) });
  const row = await storeEdition(a.workspaceId, '2026-12-18', renderEdition(input()), traceOf);
  const body = await a.browser.get(`/editions/${row}`);
  dom(body, doc => {
    assert.equal(doc.querySelectorAll('h1').length, 1);
    assert.equal(doc.querySelector('h1')!.textContent, 'Daily edition, Friday 18 December 2026');
    assert.match(doc.title, /^Daily edition, Friday 18 December 2026 · /);
    assert.doesNotMatch(doc.body.textContent!, ISO_DAY, 'no ISO date in anything a reader sees');
    assert.equal(doc.querySelector('.nameplate__title')!.getAttribute('href'), '/today');
    // A lead's closed note is one line in its feedback row, and opens to reasons, then the ledger, then the trace.
    const why = doc.querySelector(`#story-${id(1)} .story__foot > details.why`)!;
    assert.equal(why.querySelector('summary')!.textContent, 'Why is this here?');
    const order = [...why.querySelectorAll('.why__panel > *')].map(e => e.className || e.tagName.toLowerCase());
    assert.equal(order[0], 'why__lede');
    assert.equal(order.at(-1), 'why__raw', 'the raw trace is last');
    assert.equal(why.querySelector('.why__raw summary')!.textContent, 'Technical trace');
    assert.equal(why.querySelector('.ledger .ledger__total .val')!.textContent, '0.900');
    const changeLink = why.querySelector('.ledger + p a')!;
    assert.equal(changeLink.textContent, 'Change how much each part counts');
    assert.equal(changeLink.getAttribute('href'), '/settings/edition#scoring');
    assert.ok(doc.querySelector('#why details.entry .why__panel a[href="/settings/edition#scoring"]'), 'index entries link to scoring too');
    // No ids and no long floats outside the technical trace.
    const outside = why.cloneNode(true) as Element;
    outside.querySelector('.why__raw')!.remove();
    assert.doesNotMatch(outside.textContent!, /[0-9a-f]{8}-[0-9a-f]{4}|\d\.\d{4,}/);
    assert.match(why.querySelector('pre.raw')!.textContent!, new RegExp(id(900)), 'the trace itself keeps the id');
    // The "Why is this here?" link of every brief goes to its entry in the index, and the entry exists once.
    const links = [...doc.querySelectorAll('a.why-link')];
    assert.equal(links.length, 7);
    for (const link of links) {
      // The link carries `?why=` for a reader without scripts, and the fragment for everyone else.
      const [query, target] = link.getAttribute('href')!.split('#') as [string, string];
      assert.match(query, /^\?why=[0-9a-f-]{36}$/);
      assert.equal(query.slice(5), target.slice(4));
      assert.match(`#${target}`, /^#why-[0-9a-f-]{36}$/);
      assert.equal(doc.querySelectorAll(`details.entry#${target}`).length, 1, target);
      assert.equal(doc.querySelectorAll('details.why-group[open], details.entry[open]').length, 0, 'closed by default: the phone stays short');
      assert.match(link.getAttribute('aria-label')!, /^Why is this here\? Brief \d$/);
      assert.equal(link.textContent, 'Why is this here?');
    }
    // F10: Why these stories? is a real h2, and there is no second "How this edition was built" block.
    assert.equal(doc.querySelector('#why > h2')?.textContent, 'Why these stories?');
    assert.doesNotMatch(doc.body.textContent!, /How this edition was built/);
    // Leads carry their own: the index has the briefs only, in the edition's section order.
    assert.deepEqual([...doc.querySelectorAll('#why details.entry > summary .entry__title')].map(e => e.textContent), ['Brief 8', 'Brief 9', 'Brief 3', 'Brief 4', 'Brief 5', 'Brief 6', 'Brief 7']);
    assert.ok(doc.querySelector('.inside a[href="#why"]'), 'the contents list the index');
    assert.equal(doc.querySelectorAll('#edition a[href^="http://127.0.0.1:47801/f/"]').length, 0, 'votes are relative here');
    assert.ok(!/<!--lf:(why|why-link|why-index)/.test(body), 'every slot is filled or gone');
  });
  assert.match(await a.browser.get('/editions'), /Friday 18 December 2026/);
  assert.doesNotMatch(dom(await a.browser.get('/editions'), d => d.querySelector('main')!.textContent!), ISO_DAY);
});

test('the editions list labels an edition with no stories and dims it (F4)', async () => {
  const a = await signedIn(t, 'Edition list thin', { enrich: enrichFor(models.url) });
  const empty = renderEdition(input({ leads: [], sections: [], social: undefined, storyCount: 0, leftOut: undefined }));
  await storeEdition(a.workspaceId, '2026-12-03', empty, { stories: [], sectionOrder: [], leftOutCount: 0 });
  await storeEdition(a.workspaceId, '2026-12-18', renderEdition(input()), traceOf);
  const list = await a.browser.get('/editions');
  dom(list, doc => {
    const rows = [...doc.querySelectorAll('.editions-list > li')];
    const emptyRow = rows.find(row => (row.textContent ?? '').includes('Thursday 3 December 2026'))!;
    assert.ok(emptyRow.classList.contains('edition-row--empty'));
    assert.match(emptyRow.textContent!, /No stories/);
    assert.doesNotMatch(emptyRow.textContent!, /Built /);
    const fullRow = rows.find(row => (row.textContent ?? '').includes('Friday 18 December 2026'))!;
    assert.doesNotMatch(fullRow.className, /edition-row--empty/);
    assert.match(fullRow.textContent!, /9 stories/);
    assert.match(fullRow.textContent!, /about 4 minutes/);
    assert.match(fullRow.textContent!, /Lead 1/);
    const foot = doc.querySelector('.editions-foot')!;
    assert.match(foot.textContent!, /Read in a feed reader/);
    assert.ok(list.indexOf('editions-list') < list.indexOf('editions-foot'));
  });
});

test('an edition stored by the older renderer still shows: one column, its day heading dropped, every story in the index', async () => {
  const a = await signedIn(t, 'Edition legacy', { enrich: enrichFor(models.url) });
  const old = `<h2>Hacker News — 2026-01-05</h2>\n<p>2 stories · about 2 minutes</p>\n<h2><a rel="noopener noreferrer" href="https://old.example.test/a">An old lead</a></h2>\n<p>old.example.test · 1 points</p>\n<p>Old summary.</p>`;
  const row = await storeEdition(a.workspaceId, '2026-01-05', old, { stories: [{ itemId: id(1), title: 'An old lead', section: 'Hacker News', decision: 'lead', score: 0.7, reasons: ['coverage 1 source (+0.00)'] }] });
  const body = await a.browser.get(`/editions/${row}`);
  dom(body, doc => {
    assert.equal(doc.querySelector('article#edition')!.className, 'edition edition--legacy');
    assert.equal(doc.querySelector('h1')!.textContent, 'Daily edition, Monday 5 January 2026');
    assert.doesNotMatch(doc.body.textContent!, ISO_DAY);
    assert.match(doc.querySelector('#edition')!.textContent!, /An old lead/);
    assert.equal(doc.querySelectorAll('#edition h2').length, 1, 'the repeated day heading is gone');
    // With no slots in its markup, the lead's note is in the index, in words (its trace is too old for a ledger).
    assert.equal(doc.querySelectorAll('#why details.entry').length, 1);
    assert.match(doc.querySelector('#why details.entry .why__lede')!.textContent!, /^Shown as a lead in Hacker News\./);
    assert.match(doc.querySelector('#why details.entry .group-list')!.textContent!, /coverage 1 source/);
  });
  dom(await a.browser.get('/editions'), doc => {
    const row = doc.querySelector('.editions-list > li')!;
    assert.match(row.textContent!, /1 story/);
    assert.match(row.textContent!, /about 2 minutes/, 'legacy reading time is extracted from the stored HTML');
  });
});


test('an older stored edition gets the same phone folds and In brief labels at serve time, without rewriting the row (I6, I7)', async () => {
  const a = await signedIn(t, 'Edition old markup', { enrich: enrichFor(models.url) });
  const summary = 'An older stored edition keeps its long opening paragraph in the database and still previews about three lines on a phone, with the full summary one tap away, before a comma boundary. A second sentence follows the first one.';
  const oldHtml = `<!--lf:edition:2-->
<p class="edition__stats">9 stories · about 4 minutes</p>
<section class="opening" aria-labelledby="open-h"><div><h2 id="open-h" class="label">At a glance</h2><p class="opening__text" dir="auto">${summary}</p></div></section>
<section id="front" aria-labelledby="front-h"><h2 id="front-h" class="section-title"><span>Front page</span> <span class="label">1 lead story</span></h2>
<article class="story lead story--splash" id="story-${id(1)}"><div class="story__head"><h3 class="story__title">Old lead</h3></div>
<div class="story__main"><p class="story__summary" dir="auto">Old summary.</p><section class="discussion"><h4>Discussion</h4><p dir="auto">Old narrative.</p><blockquote class="quote"><p>“First old quote.”</p></blockquote><details class="more"><summary>One more quote</summary><blockquote class="quote"><p>“Second old quote.”</p></blockquote></details></section></div>
<aside class="story__rail" aria-label="Reactions from people you follow"><section class="reactions"><h4>Reactions</h4><div class="network"><h5>Bluesky</h5><p>Old gist.</p><blockquote class="rquote"><p>“Reaction one.”</p></blockquote><details class="more"><summary>One more quote</summary><blockquote class="rquote"><p>“Reaction two.”</p></blockquote></details></div><div class="network"><h5>Mastodon</h5><p>Another gist.</p><details class="more"><summary>A quote from Mastodon</summary><blockquote class="rquote"><p>“Reaction three.”</p></blockquote></details></div></section></aside>
<footer class="story__foot"><p class="votes"><a class="vote" href="http://127.0.0.1:47801/f/oldlike.sig">Like</a></p></footer></article></section>
<section id="in-brief" class="briefs-wrap"><h2 id="brief-h" class="section-title"><span>In brief</span></h2>
<section class="brief-section" id="brief-science" aria-labelledby="h-brief-science"><h3 id="h-brief-science"><span dir="auto">Science</span> <span class="label">5 stories</span></h3>
<ul class="briefs"><li class="brief"><h4>Old brief one</h4></li><li class="brief"><h4>Old brief two</h4></li></ul>
<details class="more-briefs"><summary><span>3 more stories in <span dir="auto">Science</span></span></summary><ul class="briefs"><li class="brief"><h4>Old brief three</h4></li></ul></details>
<p class="more-line"><a rel="noopener noreferrer" href="http://127.0.0.1:47801/editions/${id(99)}/left-out">and 2 more</a></p></section></section>
<section class="colophon" aria-labelledby="colo-h"><div><h2 id="colo-h">How this edition was made</h2><p>Old colophon.</p></div></section>`;
  const row = await storeEdition(a.workspaceId, '2026-12-16', oldHtml, { stories: [], sectionOrder: ['Hacker News', 'Science'], leftOutCount: 2 });
  const body = await a.browser.get(`/editions/${row}`);
  dom(body, doc => {
    assert.notEqual(doc.querySelector('article#edition')!.className, 'edition edition--legacy');
    const peek = doc.querySelector('.opening__text--peek')!;
    const opening = doc.querySelector('details.opening__full')!;
    assert.ok(peek && opening, 'the old opening gets the phone fold at serve time');
    assert.equal(opening.hasAttribute('open'), false);
    assert.equal(opening.querySelector('p.opening__text')!.textContent, summary, 'the full summary is still in the page');
    const fold = doc.querySelector('article.story.lead > details.lead-more')!;
    assert.ok(fold, 'the old lead gets one phone disclosure');
    assert.equal(fold.hasAttribute('open'), false);
    assert.equal(fold.querySelector('summary')!.textContent!.replace(/\s+/g, ' ').trim(), 'Reactions and a quote (4)');
    assert.ok(fold.querySelector('details.more.discussion-rest blockquote.quote'));
    assert.equal(fold.querySelectorAll('.story__rail .network').length, 2);
    assert.equal(doc.querySelectorAll('details.lead-more').length, 1);
    const line = doc.querySelector('#brief-science > p.more-line')!;
    assert.equal(line.querySelector('a')!.textContent, '2 left out of Science');
    assert.equal(line.querySelector('a')!.childNodes.length, 1, 'the adapted label is one element too, so the space survives');
    assert.match(line.querySelector('a')!.getAttribute('href')!, /\/editions\/[0-9a-f-]{36}\/left-out#left-out-science$/);
    assert.ok(doc.querySelector('#in-brief > p.contents-link a[href="#inside-h"]'), 'the old edition gets the quiet Contents link too');
    assert.equal(doc.querySelectorAll('#edition p.contents-link').length, 2, 'front page and end of In brief');
    assert.doesNotMatch(body, /and 2 more|left out here/);
    assert.doesNotMatch(doc.querySelector('#edition')!.innerHTML, /<script|\son[a-z]+=/i, 'nothing needs JavaScript');
  });
  // The database row is unchanged: the folds are applied only on the way to the page.
  const stored = (await sql<{ html: string }>`select html from edition where id=${row}`.execute(t.systemDb)).rows[0]!.html;
  assert.equal(stored, oldHtml);
});

test('build details fall back into an older stored colophon, and stand alone for a legacy edition without one (S4)', async () => {
  const a = await signedIn(t, 'Edition colophon fallback', { enrich: enrichFor(models.url) });
  const trace = { ...traceOf, social: { builtAt: '2026-12-18T22:30:00.000Z', counts: { posts: 0 }, clusters: [], topics: [], feeds: [], errors: [], settings: {}, usage: {} } };
  const oldHtml = renderEdition(input()).replace('<!--lf:how-->', '');
  const oldRow = await storeEdition(a.workspaceId, '2026-12-17', oldHtml, trace);
  dom(await a.browser.get(`/editions/${oldRow}`), doc => {
    const colophon = doc.querySelector('.colophon')!;
    assert.ok(colophon);
    const traceEl = colophon.querySelector('details.trace')!;
    assert.ok(traceEl, 'old stored modern edition gets build details inside its colophon');
    assert.equal(traceEl.querySelector('summary')!.textContent, 'Build details');
    assert.match(traceEl.textContent!, /Social signals/);
    assert.equal(doc.querySelectorAll('details.trace').length, 1);
  });
  const legacy = `<h2>Hacker News — 2026-01-07</h2>\n<p>2 stories · about 2 minutes</p>\n<h2><a rel="noopener noreferrer" href="https://old.example.test/b">An old lead</a></h2>\n<p>old.example.test · 1 points</p>\n<p>Old summary.</p>`;
  const legacyRow = await storeEdition(a.workspaceId, '2026-01-07', legacy, trace);
  dom(await a.browser.get(`/editions/${legacyRow}`), doc => {
    assert.equal(doc.querySelector('.colophon'), null);
    const traceEl = doc.querySelector('details.trace')!;
    assert.ok(traceEl, 'legacy edition without a colophon keeps a standalone Build details disclosure');
    assert.equal(traceEl.querySelector('summary')!.textContent, 'Build details');
    assert.match(traceEl.textContent!, /Social signals/);
  });
});

test('feeds carry the date in words, no web-only slots, and stay well formed', async () => {
  const html = renderEdition(input());
  assert.ok(html.includes('<!--lf:why:'), 'the stored edition has slots');
  const edition: EditionForFeed = { id: 'e', workspace_id: 'w', kind: 'daily', period: '2026-12-18', title: 'Daily edition — 2026-12-18', html, created_at: new Date('2026-12-19T00:00:00Z') };
  const xml = new JSDOM(renderAtom([edition], 'w'), { contentType: 'application/xml' });
  const entry = xml.window.document.querySelector('entry')!;
  assert.equal(entry.querySelector('title')!.textContent, 'Daily edition, Friday 18 December 2026');
  const content = entry.querySelector('content')!.textContent!;
  assert.ok(!content.includes('<!--lf:'), 'no slots in a feed');
  dom(content, doc => {
    assert.ok(doc.querySelector('article.story'));
    assert.ok(doc.querySelectorAll('blockquote').length >= 3);
    assert.doesNotMatch(doc.body.textContent!, ISO_DAY);
    assert.equal(doc.querySelector('.story__foot .votes')!.textContent, 'Like · Less like this');
  });
  const json = JSON.parse(JSON.stringify(renderJsonFeed([edition], 'w'))) as { version: string; items: Array<{ title: string; content_html: string }> };
  assert.equal(json.version, 'https://jsonfeed.org/version/1.1');
  assert.equal(json.items[0]!.title, 'Daily edition, Friday 18 December 2026');
  assert.equal(json.items[0]!.content_html, content);
  xml.window.close();
  // The feed route serves the same thing.
  const a = await signedIn(t, 'Edition feed', { enrich: enrichFor(models.url) });
  await storeEdition(a.workspaceId, '2026-12-18', html, traceOf);
  const created = await a.browser.post('/feed-reader', { name: 'Reader' }, a.csrf);
  const atomUrl = dom(await created.text(), d => d.querySelector('#atom-url')!.getAttribute('href')!);
  const served = await (await a.app.request(new URL(atomUrl).pathname)).text();
  assert.match(served, /<title>Daily edition, Friday 18 December 2026<\/title>/);
  assert.ok(!served.includes('lf:why'));
});

test('markers use only well-formed ids', () => {
  assert.equal(whyMarker('not-a-uuid'), '');
  assert.equal(whyMarker(id(5)), `<!--lf:why:${id(5)}-->`);
});

test('an imported edition keeps today\'s markup and its slots, and still drops everything else', () => {
  const html = renderEdition(input());
  const kept = sanitizeEditionHtml(html);
  const normal = (s: string) => dom(s, d => d.body.innerHTML);
  // The sanitiser rewrites hrefs and adds rel; everything the renderer emits otherwise survives.
  assert.equal(kept.startsWith('<!--lf:edition:3-->'), true);
  for (const part of ['article class="story lead story--splash"', 'dir="auto"', 'aside class="story__rail"', 'class="tune"', '<!--lf:why:', '<!--lf:why-link:', '<!--lf:why-index-->', '<!--lf:how-->', 'href="#brief-science"', 'aria-labelledby="inside-h"'])
    assert.ok(kept.includes(part) || normal(html).includes(part), part);
  assert.ok(kept.includes('<!--lf:how-->'), 'the build-details slot survives import');
  assert.equal(dom(kept, d => d.querySelectorAll('article.story').length), dom(html, d => d.querySelectorAll('article.story').length));
  assert.equal(sanitizeEditionHtml('<div dir="rtl" style="x" onclick="y()" id="main">t</div><!--x--><!--lf:why:not-an-id--><a href="#a b">z</a>'), '<div>t</div><a>z</a>');
});

test('"Why is this here?" without scripts: ?why= renders that entry and its group open, and nothing else', async () => {
  const a = await signedIn(t, 'Edition why open', { enrich: enrichFor(models.url) });
  const row = await storeEdition(a.workspaceId, '2026-12-18', renderEdition(input()), traceOf);
  const body = await a.browser.get(`/editions/${row}?why=${id(4)}`);
  dom(body, doc => {
    const open = [...doc.querySelectorAll('details.why-group[open], details.entry[open]')];
    assert.deepEqual(open.map(e => e.className + (e.id ? `#${e.id}` : '')), ['why-group', `entry#why-${id(4)}`]);
    assert.match(open[0]!.querySelector('summary')!.textContent!, /^Science/, 'the group the story is in');
    assert.ok(doc.querySelector(`#why-${id(4)} .why__panel`), 'its panel is in the page');
  });
  for (const bad of ['nope', '../../x', id(77), `${id(4)}%22%3E`]) {
    const page = await a.browser.get(`/editions/${row}?why=${bad}`);
    assert.equal(dom(page, d => d.querySelectorAll('details.why-group[open], details.entry[open]').length), 0, bad);
  }
});

test('an empty edition links to Today on the page and not in the feed; the opening has no dangling label', async () => {
  const empty = renderEdition(input({ leads: [], sections: [], social: undefined, storyCount: 0, leftOut: undefined }));
  const a = await signedIn(t, 'Edition empty page', { enrich: enrichFor(models.url) });
  const row = await storeEdition(a.workspaceId, '2026-12-03', empty, { stories: [], sectionOrder: [] });
  dom(await a.browser.get(`/editions/${row}`), doc => {
    assert.equal(doc.querySelector('.edition__empty a.btn')!.getAttribute('href'), '/today');
    assert.equal(doc.querySelectorAll('.edition__empty a').length, 1);
  });
  assert.ok(!forFeed(empty).includes('<a '), 'no web-only link in the feed');
  assert.doesNotMatch(forFeed(empty), /<!--lf:/);
  // Every aria-labelledby points at an id that is there, with and without a summary.
  for (const html of [renderEdition(input()), renderEdition(input({ social: undefined })), empty]) {
    dom(html, doc => {
      for (const el of doc.querySelectorAll('[aria-labelledby]')) assert.ok(doc.getElementById(el.getAttribute('aria-labelledby')!), `${el.tagName} ${el.getAttribute('aria-labelledby')}`);
    });
  }
  assert.equal(dom(renderEdition(input({ social: undefined })), d => d.querySelector('.opening')!.tagName), 'DIV', 'no summary: no section to name');
});

test('a lead without reactions is solo; "1 lead" is singular; the build time is in words, 24-hour, in the reader\'s zone', async () => {
  assert.ok(dom(renderLead(lead(1), 'editorial', true), d => !d.querySelector('article')!.classList.contains('lead--solo')));
  assert.ok(dom(renderLead(lead(2, { reactions: [] }), 'editorial', true), d => d.querySelector('article')!.classList.contains('lead--solo')));
  const a = await signedIn(t, 'Edition built time', { enrich: enrichFor(models.url) });
  const social = { builtAt: '2026-12-18T22:30:00.000Z', counts: { posts: 4, matched: 2 }, clusters: [], topics: [], feeds: [], errors: [], settings: {}, usage: {} };
  const row = await storeEdition(a.workspaceId, '2026-12-18', renderEdition(input()), { ...traceOf, stories: [stories[0]!], social });
  const page = await a.browser.get(`/editions/${row}`);
  const text = dom(page, d => d.querySelector('.colophon details.trace')!.textContent!.replace(/\s+/g, ' '));
  assert.match(text, /Built Friday 18 December 2026, 22:30 UTC/);
  assert.doesNotMatch(page, /2026-12-18T22:30/);
  assert.match(dom(page, d => d.querySelector('.dateline__stats')!.textContent!), /^Built \d\d:\d\d \w+$/);
  const list = await a.browser.get('/editions');
  assert.match(list, /1 story/);
  assert.doesNotMatch(list, /1 stories/);
  assert.match(list, /Lead 1/);
  assert.doesNotMatch(list, /Built /);
  assert.match(list, /Friday 18 December 2026/);
});

test('the word budget does not count the labels of folded briefs', () => {
  const sections = Array.from({ length: 7 }, (_, i) => ({ name: `Section ${i}`, isHn: false, omittedCount: 0, briefs: [1, 2, 3, 4, 5].map(n => brief(100 * (i + 1) + n)) }));
  const html = renderEdition(input({ leads: [], sections, social: undefined }));
  assert.equal((html.match(/class="more-briefs"/g) ?? []).length, 7);
  const labels = (html.match(/<details class="more-briefs"><summary>[\s\S]*?<\/summary>/g) ?? []).join(' ');
  const total = renderedWords(html);
  assert.equal(renderedWords(html.replace(/<details class="more-briefs"><summary>[\s\S]*?<\/summary>/g, '<details class="more-briefs">')), total);
  assert.ok(labels.replace(/<[^>]*>/g, ' ').trim().split(/\s+/).length >= 28, 'seven labels of at least four words');
});

test('the email\'s "Why is this here?" links resolve to an element on the web edition (#22)', async () => {
  const data = input();
  const editionUrl = 'http://127.0.0.1:47801/editions/00000000-0000-4000-8000-0000000000e1';
  const mail = renderEditionEmail({ editionId: 'e1', day: data.day, title: null, data, editionUrl,
    unsubscribeUrl: 'http://127.0.0.1:47801/unsubscribe/edition/token.sig', settingsUrl: 'http://127.0.0.1:47801/settings/edition#edition-mail' });
  const anchors = dom(mail.html, d => [...d.querySelectorAll('a')].filter(a => a.textContent === 'Why is this here?').map(a => a.getAttribute('href')!));
  assert.ok(anchors.length >= 4, `the email links ${anchors.length} stories to the web`);
  assert.ok(anchors.every(h => h.startsWith(`${editionUrl}#story-`)), 'the anchor scheme is story-<id>');
  const a = await signedIn(t, 'Edition mail anchors', { enrich: enrichFor(models.url) });
  const row = await storeEdition(a.workspaceId, '2026-12-18', renderEdition(data), traceOf);
  const page = await a.browser.get(`/editions/${row}`);
  dom(page, doc => {
    for (const href of anchors) {
      const target = doc.getElementById(href.split('#')[1]!);
      assert.ok(target, `${href} resolves on the web edition`);
      assert.ok(target.matches('article.story, li.brief'), `${href} is a story`);
    }
    // A brief inside a folded tail is still in the page (the script opens its disclosure; a wide screen shows it).
    assert.ok(doc.querySelector(`details.more-briefs li#story-${id(7)}`), 'a folded brief is a target too');
  });
});

test('an old edition keeps the ledger from the weights it was built with, and a signed-out request sees no link into settings', async () => {
  const a = await signedIn(t, 'Edition old weights', { enrich: enrichFor(models.url) });
  const withCoverage = stories.map(s => s.itemId === id(3)
    ? { ...s, score: 1, coverage: 2, features: { engagement: 0.9, coverage: 0.5, sectionPercentile: 0.9, social: 0, storySimilarity: 0, themeSimilarity: 0 } }
    : s);
  const row = await storeEdition(a.workspaceId, '2026-12-19', renderEdition(input()), { ...traceOf, coverageWeight: 0.2, stories: withCoverage });
  const coverageValue = (body: string) => dom(body, doc => doc.querySelector(`#why-${id(3)} .ledger`)!.textContent!.replace(/\s+/g, ' '));
  const before = coverageValue(await a.browser.get(`/editions/${row}`));
  assert.match(before, /CoverageCarried by 2 sources\+0\.100/);
  // The reader now counts coverage three times as much, and turns Base and Social up: the stored edition does not move.
  await setSetting(t.systemDb, a.workspaceId, 'scoring.coverage', 0.45);
  await setSetting(t.systemDb, a.workspaceId, 'edition.weight.engagement', 2);
  await setSetting(t.systemDb, a.workspaceId, 'scoring.social', 0.2);
  assert.equal(coverageValue(await a.browser.get(`/editions/${row}`)), before);

  // Nobody signed in gets sent to sign in, never a page with the link.
  const signedOut = new Browser(a.browser.app);
  const response = await signedOut.request(`/editions/${row}`);
  assert.ok(response.status === 401 || (response.status >= 300 && response.status < 400), `signed-out status ${response.status}`);
  assert.doesNotMatch(await response.text(), /settings\/edition#scoring|Change how much each part counts/);

  // An edition too old to have a ledger shows no ledger and no link below it.
  const old = await storeEdition(a.workspaceId, '2026-12-20', renderEdition(input()), { ...traceOf, weights: undefined });
  const body = await a.browser.get(`/editions/${old}`);
  assert.doesNotMatch(body, /Change how much each part counts/);
});
