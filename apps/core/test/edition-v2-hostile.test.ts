// #42 h2n: the serve-time v2 adapter must handle a real stored edition with hostile text safely and
// produce the same page as a fresh v3 render of the same input.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, enrichFor, fakeModels } from './run-fixtures.ts';
import { renderEdition as renderV3, type EditionRenderInput } from '../src/edition/render.ts';
import { HOSTILE_TEXT, HOSTILE_V2_HTML, hostileEditionInput } from './fixtures/edition-v2-hostile.ts';

let t: TestDb;
let models: Awaited<ReturnType<typeof fakeModels>>;
before(async () => { t = await setupTestDb(); models = await fakeModels(); });
after(async () => { if (models) await models.close(); if (t) await teardownTestDb(t); });

const norm = (html: string): string => {
  const dom = new JSDOM(`<body>${html}</body>`);
  const body = dom.window.document.body;
  for (const el of body.querySelectorAll('*')) {
    const attrs = [...el.attributes].map(a => [a.name, a.value] as const).sort(([a], [b]) => a.localeCompare(b));
    for (const [name] of attrs) el.removeAttribute(name);
    for (const [name, value] of attrs) el.setAttribute(name, value);
  }
  // The stored v2 colophon was rendered before the serial comma; the comma is not what this test checks.
  const result = body.innerHTML.replace(/>\s+</g, '><').replace('what ranked, and what is shown', 'what ranked and what is shown');
  dom.window.close();
  return result;
};

function traceOf(input: EditionRenderInput) {
  let n = 0;
  return {
    weights: { engagement: 1, storySimilarity: 1, themeSimilarity: 1 }, coverageWeight: 0.2, socialWeight: 0.1,
    sectionWeights: {}, sectionOrder: ['Hacker News', ...(input.sections ?? []).map(s => s.name)],
    stories: [
      ...input.leads.map((l, i) => ({ itemId: l.itemId, title: l.title, section: l.section, decision: 'lead', score: 0.9 - i / 10, coverage: 1, features: { engagement: 0.9 }, reasons: ['lead reason'] })),
      ...(input.sections ?? []).flatMap(s => s.briefs.map(b => ({ itemId: b.itemId, title: b.title, section: s.name, decision: 'brief', score: 0.5 + (n++) / 100, coverage: 1, features: { engagement: 0.5 }, reasons: [] }))),
    ],
  };
}

test('hostile stored v2 edition: adapter escapes everything, matches v3, and leaves the stored row unchanged (S3, N7, N2)', async () => {
  const a = await signedIn(t, 'Hostile v2 adapter', { enrich: enrichFor(models.url) });
  const input = hostileEditionInput();
  const v2 = HOSTILE_V2_HTML;
  const v3 = renderV3(input);
  assert.ok(v2.startsWith('<!--lf:edition:2-->'), 'fixture came from the v2 renderer');
  assert.ok(v3.startsWith('<!--lf:edition:3-->'));
  const trace = traceOf(input);
  const store = async (period: string, html: string) => (await sql<{ id: string }>`insert into edition(workspace_id,kind,period,title,html,trace)
    values (${a.workspaceId},'daily',${period},${`Daily edition — ${period}`},${html},${JSON.stringify(trace)}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const r2 = await store('2026-12-17', v2);
  const r3 = await store('2026-12-18', v3);
  const res2 = await a.browser.request(`/editions/${r2}`);
  const res3 = await a.browser.request(`/editions/${r3}`);
  assert.equal(res2.status, 200);
  assert.equal(res3.status, 200);
  const body2 = await res2.text();
  const body3 = await res3.text();
  assert.equal(res2.headers.get('content-security-policy'), res3.headers.get('content-security-policy'));
  const doc = new JSDOM(body2).window.document;
  const doc3 = new JSDOM(body3).window.document;
  const edition2 = doc.querySelector('#edition')!;
  const edition3 = doc3.querySelector('#edition')!;
  assert.equal(norm(edition2.innerHTML.replace('<!--lf:edition:2-->', '<!--lf:edition:3-->')), norm(edition3.innerHTML), 'adapted v2 matches the v3 render');
  // The hostile text stays text, never elements or handlers.
  assert.equal(edition2.querySelectorAll('script, img, style, svg, [onerror], [onmouseover], [onload]').length, 0);
  assert.equal(edition2.querySelectorAll('h1').length, 0);
  assert.ok(edition2.textContent!.includes('<img src=x onerror=alert(1)>'));
  assert.ok(edition2.textContent!.includes('</details><script>alert(1)</script>'));
  assert.ok(edition2.textContent!.includes('שלום'));
  assert.ok(edition2.textContent!.includes('مرحبا'));
  assert.ok(!/<script>alert\(1\)/.test(body2.split('<main')[1] ?? body2), 'no raw script from the fixture');
  // Folds and contents are the same as v3, including the three Contents links and rel attributes.
  assert.equal(edition2.querySelectorAll('details.opening__full').length, 1);
  assert.equal(edition2.querySelectorAll('details.lead-more').length, 1);
  assert.equal(edition2.querySelectorAll('p.contents-link').length, 3);
  for (const a2 of edition2.querySelectorAll('p.contents-link a')) assert.equal(a2.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(edition2.querySelector('.more-line')?.className, edition3.querySelector('.more-line')?.className);
  // Internal anchors resolve and ids are unique.
  const ids = [...doc.querySelectorAll('[id]')].map(e => e.id);
  assert.equal(new Set(ids).size, ids.length, 'ids unique');
  for (const link of edition2.querySelectorAll('a[href^="#"]')) {
    const hash = link.getAttribute('href')!.slice(1);
    if (hash) assert.ok(doc.getElementById(hash), `anchor #${hash} resolves`);
  }
  // Feedback links are relative like a normal page; why disclosures are filled like v3.
  const votes = [...edition2.querySelectorAll('a.vote')].map(x => x.getAttribute('href') ?? '');
  assert.ok(votes.length > 0 && votes.every(h => h.startsWith('/f/')), 'feedback links are relative');
  assert.equal(edition2.querySelectorAll('details.why').length, edition3.querySelectorAll('details.why').length);
  assert.ok(edition2.querySelectorAll('details.why').length >= 2);
  // The stored HTML is byte-for-byte unchanged.
  const stored = (await sql<{ html: string }>`select html from edition where id=${r2}`.execute(t.systemDb)).rows[0]!.html;
  assert.equal(stored, v2);
  assert.ok(HOSTILE_TEXT.includes('<img src=x onerror=alert(1)>'));
});
