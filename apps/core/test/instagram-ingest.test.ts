// Instagram captures: strict ingest, re-capture rules, safety cap, export and deletion. Invented data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { ingestPersonal, ingestShared, INSTAGRAM_POSTS_PER_DAY } from '../src/ingest.ts';
import { createPlan, assignPlan, workspaceUsage } from '../src/quotas.ts';
import { exportAccount } from '../src/account/export.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { readZip } from '../src/archive/zip.ts';
import { MAX_IMPORT_ZIP_BYTES } from '../src/account/import.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const AT = '2026-12-30T10:00:00.000Z';
const shortcode = 'Invented_01-a';
const handle = 'example.photographer';
const captionLink = 'http://news.example.test/story/?utm_source=invented#part';
function instagram(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourcePlatform: 'instagram',
    sourceId: shortcode,
    type: 'note',
    url: `https://www.instagram.com/p/${shortcode}/`,
    content: `An invented caption about a harbor lantern festival. ${captionLink}`,
    actor: { handle, url: `https://www.instagram.com/${handle}/` },
    published: AT,
    fetchedAt: AT,
    engagement: { likes: 12, comments: 3 },
    capture: {
      kind: 'post',
      altText: ['An invented alt text for a harbor photo'],
      links: [captionLink, 'https://news.example.test/not-in-the-caption'],
      capturedAt: AT,
    },
    ...overrides,
  };
}
const captionWith = (text: string, altText: string[] = [], links: string[] = []) => ({
  content: text,
  capture: { kind: 'post', altText, links, capturedAt: AT },
});

test('ingest stores the lowercased Instagram handle, caption links and device provenance', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram ingest', 'reader');
  const outcome = await ingestPersonal({ appDb: t.appDb, ...ws, deviceName: 'Synthetic Browser', items: [
    instagram({ actor: { handle: 'Example.Photographer', url: 'https://www.instagram.com/Example.Photographer/' } }),
  ] });
  assert.equal(outcome.accepted, 1);
  assert.equal(outcome.rejected, 0);
  const row = (await sql<{
    source_platform: string; actor: { handle: string; url: string }; raw: { social: Record<string, unknown> };
    content_text: string; provenance: { device?: string }; source_key: string; source_platform_source: string;
    owner_workspace_id: string;
  }>`select i.source_platform, i.actor, i.raw, i.content_text, i.provenance, s.key as source_key,
      s.platform as source_platform_source, i.owner_workspace_id
    from item i join source s on s.id = i.source_id where i.source_item_id = ${shortcode}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.source_platform, 'instagram');
  assert.equal(row.source_key, 'capture:instagram');
  assert.equal(row.source_platform_source, 'instagram');
  assert.equal(row.owner_workspace_id, ws.workspaceId);
  assert.deepEqual(row.actor, { handle, url: `https://www.instagram.com/${handle}/` });
  assert.deepEqual(row.provenance, { device: 'Synthetic Browser' });
  assert.equal(row.content_text, `An invented caption about a harbor lantern festival. ${captionLink}`);
  assert.equal(row.raw.social.uri, `https://www.instagram.com/p/${shortcode}/`);
  // Only links present in the caption text are kept, then canonicalised.
  assert.deepEqual(row.raw.social.links, ['https://news.example.test/story']);
  assert.deepEqual(row.raw.social.mediaDescriptions, ['An invented alt text for a harbor photo']);
  assert.deepEqual(row.raw.social.languages, []);
  assert.deepEqual(row.raw.social.labels, []);
  assert.notEqual(row.raw.social.visibility, 'public');
  assert.equal(row.raw.social.visibility, 'private');
});

test('caption links must appear in the caption text', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram links', 'reader');
  const id = 'Links_01-a';
  const present = 'http://news.example.test/kept/?utm_source=invented';
  await ingestPersonal({ appDb: t.appDb, ...ws, items: [instagram({
    sourceId: id, url: `https://www.instagram.com/p/${id}/`,
    content: `Only this link is in the caption: ${present}`,
    capture: { kind: 'post', altText: [], links: [present, 'https://news.example.test/dropped'], capturedAt: AT },
  })] });
  const row = (await sql<{ raw: { social: { links: string[] } } }>`select raw from item where source_item_id = ${id}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(row.raw.social.links, ['https://news.example.test/kept']);
});

test('re-capturing merges alt text, refreshes engagement, and compares captions after normalising', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram recapture', 'reader');
  const tool = (overrides: Record<string, unknown> = {}) => ingestPersonal({ appDb: t.appDb, ...ws, items: [instagram(overrides)] });
  const read = async () => (await sql<{ content_text: string; engagement: unknown; raw: { social: { mediaDescriptions: string[] } } }>`
    select content_text, engagement, raw from item where source_item_id = ${shortcode}
      and owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal((await tool()).accepted, 1);

  // A longer caption replaces the old one; alt text is unioned, deduplicated and capped.
  const longer = `An invented caption that the reader expanded with more words about the harbor lantern festival. ${captionLink}`;
  assert.equal((await tool({ ...captionWith(longer, ['Updated invented alt text', 'An invented alt text for a harbor photo', 'Updated invented alt text'], [captionLink]),
    engagement: { likes: 40, comments: 9 } })).updated, 1);
  let row = await read();
  assert.equal(row.content_text, longer);
  assert.deepEqual(row.engagement, { likes: 40, comments: 9 });
  assert.deepEqual(row.raw.social.mediaDescriptions, ['An invented alt text for a harbor photo', 'Updated invented alt text']);

  // Longer truncated capture with the "more" affordance normalises to a prefix of the stored caption: keep stored.
  const truncated = `${longer.slice(0, 48)}… more`;
  assert.equal((await tool({ ...captionWith(truncated, ['Another invented alt text'], []), engagement: { likes: 41, comments: 10 } })).updated, 1);
  row = await read();
  assert.equal(row.content_text, longer);
  assert.deepEqual(row.raw.social.mediaDescriptions, ['An invented alt text for a harbor photo', 'Updated invented alt text', 'Another invented alt text']);
  assert.deepEqual(row.engagement, { likes: 41, comments: 10 });
  // An empty alt-text array keeps the stored alt text.
  assert.equal((await tool({ ...captionWith(longer, [], [captionLink]), engagement: { likes: 42, comments: 11 } })).updated, 1);
  row = await read();
  assert.deepEqual(row.raw.social.mediaDescriptions, ['An invented alt text for a harbor photo', 'Updated invented alt text', 'Another invented alt text']);

  // The "more" boundary: a suffix equal to the stored caption after normalising keeps the stored caption.
  assert.equal((await tool({ ...captionWith(`${longer}… more`, ['Fourth alt text'], []), engagement: { likes: 43, comments: 12 } })).updated, 1);
  row = await read();
  assert.equal(row.content_text, longer);
  assert.ok(row.raw.social.mediaDescriptions.includes('Fourth alt text'));

  // A short full caption that is not a prefix replaces a longer truncated one.
  const shorter = 'Lantern festival tonight.';
  assert.equal((await tool({ ...captionWith(shorter, [], []) })).updated, 1);
  row = await read();
  assert.equal(row.content_text, shorter);
  // Any other different caption replaces the stored one, even when shortened, and same-length ties replace too.
  const edited = 'A harbor lantern festival tonight, not downtown.';
  assert.equal((await tool({ ...captionWith(edited, [], []) })).updated, 1);
  row = await read();
  assert.equal(row.content_text, edited);
  const tie = 'A harbor lantern festival tomorrow, not downtown.';
  assert.equal((await tool({ ...captionWith(tie, [], []) })).updated, 1);
  row = await read();
  assert.equal(row.content_text, tie);
  // An author shortening to a different caption replaces it.
  const shortenedEdit = 'Harbor lanterns tomorrow.';
  assert.equal((await tool({ ...captionWith(shortenedEdit, [], []) })).updated, 1);
  row = await read();
  assert.equal(row.content_text, shortenedEdit);

  // Stored and new alt texts unioned across captures are capped at 20.
  const firstAlts = Array.from({ length: 15 }, (_, i) => `Alt text ${i}`);
  const secondAlts = Array.from({ length: 15 }, (_, i) => `Alt text ${i + 12}`);
  const altPost = (altText: string[]) => instagram({
    sourceId: 'Alt_20-a', url: 'https://www.instagram.com/p/Alt_20-a/',
    ...captionWith('An invented caption for alt text cap.', altText, []),
  });
  await ingestPersonal({ appDb: t.appDb, ...ws, items: [altPost(firstAlts)] });
  await ingestPersonal({ appDb: t.appDb, ...ws, items: [altPost(secondAlts)] });
  const capped = (await sql<{ raw: { social: { mediaDescriptions: string[] } } }>`
    select raw from item where source_item_id = 'Alt_20-a' and owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(capped.raw.social.mediaDescriptions.length, 20);
  assert.deepEqual(capped.raw.social.mediaDescriptions.slice(0, 2), ['Alt text 0', 'Alt text 1']);
  assert.deepEqual(capped.raw.social.mediaDescriptions.slice(12, 15), ['Alt text 12', 'Alt text 13', 'Alt text 14']);
  assert.ok(!capped.raw.social.mediaDescriptions.includes('Alt text 20'));
});

test('ingestShared rejects Instagram items', async () => {
  const outcome = await ingestShared({
    systemDb: t.systemDb, sourceId: '00000000-0000-4000-8000-000000000000', sourcePlatform: 'instagram',
    items: [instagram({ sourceId: 'Shared_01', url: 'https://www.instagram.com/p/Shared_01/' })],
  });
  assert.equal(outcome.accepted, 0);
  assert.equal(outcome.rejected, 1);
  assert.match(outcome.errors[0]!.error, /personal source/);
});

test('Instagram has a fixed 500-post daily cap per workspace, and recaptures do not count', async () => {
  assert.equal(INSTAGRAM_POSTS_PER_DAY, 500);
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram cap', 'reader');
  const item = (i: number) => {
    const id = `Cap_${String(i).padStart(4, '0')}`;
    return instagram({ sourceId: id, url: `https://www.instagram.com/p/${id}/`, ...captionWith(`An invented caption number ${i}.`) });
  };
  const first = await ingestPersonal({ appDb: t.appDb, ...ws, items: Array.from({ length: INSTAGRAM_POSTS_PER_DAY }, (_, i) => item(i)) });
  assert.equal(first.accepted, INSTAGRAM_POSTS_PER_DAY);
  assert.equal(first.rejected, 0);
  assert.equal(first.overLimit, undefined);

  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb });
  const token = (await makeToken(t.systemDb, { workspaceSlug: ws.slug, userHandle: ws.handle, name: 'Synthetic Browser', scopes: ['ingest'] })).token;
  const response = await app.request('/api/v1/ingest', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ items: [item(INSTAGRAM_POSTS_PER_DAY)] }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.accepted, 0);
  assert.equal(body.updated, 0);
  assert.equal(body.rejected, 1);
  assert.equal(body.overLimit, 1);
  assert.match(String(body.notice), /Instagram capture limit/);
  assert.ok(Number.isFinite(Date.parse(String(body.overLimitResetAt))));
  const stored = (await sql<{ n: number }>`select count(*)::int as n from item
    where owner_workspace_id = ${ws.workspaceId} and source_platform = 'instagram'`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(stored, INSTAGRAM_POSTS_PER_DAY);

  // Re-capturing an already stored post updates it and does not consume the cap.
  const recapture = await ingestPersonal({ appDb: t.appDb, ...ws, items: [instagram({
    sourceId: 'Cap_0000', url: 'https://www.instagram.com/p/Cap_0000/', ...captionWith('An invented caption number 0.', [], []),
    engagement: { likes: 99, comments: 1 },
  })] });
  assert.equal(recapture.updated, 1);
  assert.equal(recapture.accepted, 0);
  assert.equal(recapture.rejected, 0);
  assert.equal(recapture.overLimit, undefined);
});

test('Instagram volume does not count toward captures_per_day or hold back Reddit captures', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram not capture quota', 'reader');
  await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const plan = `instagram-plan-${process.pid}`;
  try {
    await createPlan(t.systemDb, plan, { captures_per_day: 1 });
    await assignPlan(t.systemDb, ws.workspaceId, plan);
    const insta = await ingestPersonal({ appDb: t.appDb, ...ws, items: [
      instagram(),
      instagram({ sourceId: 'Second_01', url: 'https://www.instagram.com/p/Second_01/', ...captionWith('A second invented caption.') }),
    ] });
    assert.equal(insta.accepted, 2);
    assert.equal(insta.overLimit, undefined);
    assert.equal((await sql`select 1 from quota_exclusion where workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows.length, 0);
    assert.equal((await workspaceUsage(t.systemDb, ws.workspaceId)).entries.find(e => e.key === 'captures_per_day')!.used, 0);

    const reddit = (id: string) => ({
      sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note', title: `Captured post ${id}`, content: 'A captured self post.',
      url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`,
      capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: AT }, engagement: { score: 2, comments: 0 },
    });
    const firstReddit = await ingestPersonal({ appDb: t.appDb, ...ws, items: [reddit('kept')] });
    assert.equal(firstReddit.accepted, 1);
    assert.equal(firstReddit.overLimit, undefined);
    assert.equal((await workspaceUsage(t.systemDb, ws.workspaceId)).entries.find(e => e.key === 'captures_per_day')!.used, 1);
    const secondReddit = await ingestPersonal({ appDb: t.appDb, ...ws, items: [reddit('held')] });
    assert.equal(secondReddit.accepted, 1);
    assert.equal(secondReddit.overLimit, 1);
    assert.match(secondReddit.notice ?? '', /capture limit/);
  } finally {
    await sql`delete from instance_setting where key = 'feature.quotas'`.execute(t.systemDb);
  }
});

test('export includes the Instagram post with its handle, and deleting the workspace removes it', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram export', 'reader');
  await ingestPersonal({ appDb: t.appDb, ...ws, items: [instagram()] });
  const archive = await exportAccount(t.systemDb, ws.workspaceId, ws.userId);
  const chunks: Buffer[] = [];
  for await (const chunk of archive.chunks) chunks.push(chunk);
  const files = readZip(Buffer.concat(chunks), { maxZipBytes: MAX_IMPORT_ZIP_BYTES, maxEntries: 5000,
    maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 });
  const captures = JSON.parse(files.get('captures.json')!.toString('utf8')) as { items: Array<Record<string, unknown>> };
  const post = captures.items.find(item => item.sourcePlatform === 'instagram');
  assert.ok(post, 'Instagram post is in captures.json');
  assert.equal(post.sourceItemId, shortcode);
  assert.deepEqual(post.actor, { handle, url: `https://www.instagram.com/${handle}/` });
  assert.equal(post.contentText, `An invented caption about a harbor lantern festival. ${captionLink}`);

  const deleted = await deleteAccount(t.systemDb, ws.userId, { recordDeletion: false });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deletedWorkspaces, 1);
  const remaining = (await sql<{ n: number }>`select count(*)::int as n from item where owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(remaining, 0);
  const sources = (await sql<{ n: number }>`select count(*)::int as n from source where owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(sources, 0);
});
