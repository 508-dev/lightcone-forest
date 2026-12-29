// Instagram captures: strict ingest, re-capture rules, quotas, export and deletion. Invented data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { ingestPersonal } from '../src/ingest.ts';
import { createPlan, assignPlan, workspaceUsage } from '../src/quotas.ts';
import { exportAccount } from '../src/account/export.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { readZip } from '../src/archive/zip.ts';
import { MAX_IMPORT_ZIP_BYTES } from '../src/account/import.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const AT = '2026-12-30T10:00:00.000Z';
const shortcode = 'Invented_01-a';
const handle = 'example.photographer';
function instagram(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourcePlatform: 'instagram',
    sourceId: shortcode,
    type: 'note',
    url: `https://www.instagram.com/p/${shortcode}/`,
    content: 'An invented caption about a harbor lantern festival.',
    actor: { handle, url: `https://www.instagram.com/${handle}/` },
    published: AT,
    fetchedAt: AT,
    engagement: { likes: 12, comments: 3 },
    capture: {
      kind: 'post',
      altText: ['An invented alt text for a harbor photo'],
      links: ['http://news.example.test/story/?utm_source=invented#part'],
      capturedAt: AT,
    },
    ...overrides,
  };
}

test('ingest stores the Instagram handle, social payload and device provenance', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram ingest', 'reader');
  const outcome = await ingestPersonal({ appDb: t.appDb, ...ws, deviceName: 'Synthetic Browser', items: [instagram()] });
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
  assert.equal(row.content_text, 'An invented caption about a harbor lantern festival.');
  assert.equal(row.raw.social.uri, `https://www.instagram.com/p/${shortcode}/`);
  assert.deepEqual(row.raw.social.links, ['https://news.example.test/story']);
  assert.deepEqual(row.raw.social.mediaDescriptions, ['An invented alt text for a harbor photo']);
  assert.deepEqual(row.raw.social.languages, []);
  assert.deepEqual(row.raw.social.labels, []);
  assert.notEqual(row.raw.social.visibility, 'public');
  assert.equal(row.raw.social.visibility, 'private');
});

test('re-capturing an Instagram post refreshes engagement and a longer caption, never a shorter truncated one', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram recapture', 'reader');
  const tool = (overrides: Record<string, unknown> = {}) => ingestPersonal({ appDb: t.appDb, ...ws, items: [instagram(overrides)] });
  assert.equal((await tool()).accepted, 1);
  const longer = 'An invented caption that the reader expanded with more words about the harbor lantern festival and the crowd.';
  assert.equal((await tool({ content: longer, engagement: { likes: 40, comments: 9 },
    capture: { kind: 'post', altText: ['Updated invented alt text'], capturedAt: AT } })).updated, 1);
  let row = (await sql<{ content_text: string; engagement: unknown; raw: { social: { mediaDescriptions: string[] } } }>`
    select content_text, engagement, raw from item where source_item_id = ${shortcode}
      and owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.content_text, longer);
  assert.deepEqual(row.engagement, { likes: 40, comments: 9 });
  assert.deepEqual(row.raw.social.mediaDescriptions, ['Updated invented alt text']);
  // A later capture with the collapsed "more" caption must not replace the longer one.
  assert.equal((await tool({ content: 'An invented caption that the reader expanded', engagement: { likes: 41, comments: 10 },
    capture: { kind: 'post', altText: ['Another invented alt text'], capturedAt: AT } })).updated, 1);
  row = (await sql<{ content_text: string; engagement: unknown; raw: { social: { mediaDescriptions: string[] } } }>`
    select content_text, engagement, raw from item where source_item_id = ${shortcode}
      and owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.content_text, longer);
  assert.deepEqual(row.engagement, { likes: 41, comments: 10 });
  assert.deepEqual(row.raw.social.mediaDescriptions, ['Another invented alt text']);
});

test('quotas count Instagram posts and hold the over-limit one', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Instagram quota', 'reader');
  await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const plan = `instagram-plan-${process.pid}`;
  try {
    await createPlan(t.systemDb, plan, { captures_per_day: 1 });
    await assignPlan(t.systemDb, ws.workspaceId, plan);
    const second = 'Invented_02-b';
    const outcome = await ingestPersonal({ appDb: t.appDb, ...ws, items: [
      instagram(),
      instagram({ sourceId: second, url: `https://www.instagram.com/p/${second}/`, content: 'A second invented caption.' }),
    ] });
    assert.equal(outcome.accepted, 2);
    assert.equal(outcome.overLimit, 1);
    assert.match(outcome.notice ?? '', /capture limit/);
    const held = (await sql<{ n: number }>`select count(*)::int as n from quota_exclusion q join item i on i.id = q.item_id
      where i.source_item_id = ${second} and q.reason = 'captures' and q.workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.n;
    assert.equal(held, 1);
    const usage = await workspaceUsage(t.systemDb, ws.workspaceId);
    assert.equal(usage.entries.find(e => e.key === 'captures_per_day')!.used, 2);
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
  assert.equal(post.contentText, 'An invented caption about a harbor lantern festival.');

  const deleted = await deleteAccount(t.systemDb, ws.userId, { recordDeletion: false });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deletedWorkspaces, 1);
  const remaining = (await sql<{ n: number }>`select count(*)::int as n from item where owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(remaining, 0);
  const sources = (await sql<{ n: number }>`select count(*)::int as n from source where owner_workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.n;
  assert.equal(sources, 0);
});
