// Per-workspace quotas and usage caps (#26). Invented data, loopback fakes only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { withSystem } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { addFeed, resubscribeFeed } from '../src/feeds/admin.ts';
import { importOpml, importOpmlReport } from '../src/feeds/opml.ts';
import { ingestPersonal, ingestSource } from '../src/ingest.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { signedIn, enrichFor, deadUrl } from './run-fixtures.ts';
import { Browser } from './ui-helpers.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { createPlan, assignPlan, listPlans, QuotaError, workspaceUsage, localDayBounds, resetText, DEFAULT_PLAN_LIMITS, quotaLimitsSchema,
  checkSocialAccountAllowed, quotasEnabled, estimateChatTokens, estimateEmbeddingTokens } from '../src/quotas.ts';
import { enrichWindow } from '../src/feeds/enrich.ts';
import { loadWindowItems } from '../src/edition/window.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { setSetting } from '../src/edition/settings.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { exportAccount } from '../src/account/export.ts';
import { importAccountExport } from '../src/account/import.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { storeCredential } from '../src/social/credentials.ts';
import { modelJudge } from '../src/edition/group-store.ts';
import { features } from '../src/instance/features.ts';
import { embedMany } from '../src/enrich/embedding.ts';
import { requestReembed, runReembedJob, latestEmbeddingJob } from '../src/models/reembed.ts';

let t: TestDb;
const previousKey = process.env.LF_SECRETS_KEY;
const previousQuotas = process.env.LF_QUOTAS;
before(async () => {
  delete process.env.LF_QUOTAS;
  t = await setupTestDb();
});
after(async () => {
  if (t) await teardownTestDb(t);
  if (previousKey === undefined) delete process.env.LF_SECRETS_KEY; else process.env.LF_SECRETS_KEY = previousKey;
  if (previousQuotas === undefined) delete process.env.LF_QUOTAS; else process.env.LF_QUOTAS = previousQuotas;
});

async function quotas(on: boolean) {
  if (on) {
    await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
      on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  } else {
    await sql`delete from instance_setting where key='feature.quotas'`.execute(t.systemDb);
  }
}
let planSeq = 0;
async function planWith(workspaceId: string, limits: Record<string, number | undefined>) {
  const name = `plan-${process.pid}-${++planSeq}`;
  await createPlan(t.systemDb, name, Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined)));
  await assignPlan(t.systemDb, workspaceId, name);
  return name;
}
async function workspace(name: string) {
  return createWorkspaceUser(t.systemDb, name, 'reader');
}
async function browserFor(ws: { slug: string }) {
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, `${ws.slug}@example.test`));
  const session = await createLoginAuth(t.systemDb).finishSetup(token, 'a synthetic quota password');
  if (typeof session === 'string') throw new Error(session);
  const browser = new Browser(createApp({ config: readConfig(), appDb: t.appDb, systemDb: t.systemDb }));
  browser.cookies.set('lf_session', session.token);
  return browser;
}
const TODAY_UTC = () => new Date().toISOString().slice(0, 10);

/** A loopback OpenAI-compatible model server with configurable reported tokens and chat content. */
async function modelServer(opts: { chatContent?: string; chatTokens?: [number, number]; embedTokens?: number; omitUsage?: boolean } = {}) {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server: Server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) as Record<string, unknown> : {};
    requests.push({ path: req.url ?? '', body });
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    if (req.url?.endsWith('/embeddings')) {
      const input = Array.isArray(body.input) ? body.input as string[] : [body.input as string];
      return res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })),
        ...(opts.omitUsage ? {} : { usage: { prompt_tokens: opts.embedTokens ?? 4 } }) }));
    }
    const [input, output] = opts.chatTokens ?? [5, 5];
    res.end(JSON.stringify({ choices: [{ message: { content: opts.chatContent ??
      JSON.stringify({ summary: 'A synthetic summary.', one_line: 'Synthetic gist.', key_points: [] }) } }],
      ...(opts.omitUsage ? {} : { usage: { prompt_tokens: input, completion_tokens: output } }) }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/v1`, requests,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const feedItem = (id: string, words = 160) => ({
  sourcePlatform: 'rss', sourceId: id, type: 'article', title: `Story ${id}`,
  url: `https://story-${id}.example.test/post`, content: 'word '.repeat(words),
  published: new Date().toISOString(),
});

test('with quotas off, configured plans have no effect and no quota UI appears', { timeout: 30000 }, async () => {
  const a = await workspace('Quotas off');
  await planWith(a.workspaceId, { active_feeds: 0, new_feeds_per_day: 0, social_accounts: 0,
    newsletters_per_day: 0, captures_per_day: 0, model_tokens_per_day: 0, manual_builds_per_day: 0 });
  await quotas(false);
  await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
  await checkSocialAccountAllowed(t.systemDb, a.workspaceId); // social_accounts:0 is ignored while quotas are off
  const offFeed = await addFeed(t.systemDb, a.workspaceId, 'https://off.example.test/feed', { personal: true });
  const captureSource = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
    values ('capture','reddit','capture:off','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const outcome = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: captureSource,
    items: [{ sourcePlatform: 'reddit', sourceId: 't3_off', type: 'note', title: 'Off capture',
      url: 'https://www.reddit.com/r/FixtureGarden/comments/off/',
      capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: new Date().toISOString() }, engagement: { score: 1, comments: 0 } }] });
  assert.equal(outcome.accepted, 1);
  assert.equal(outcome.overLimit, undefined);
  assert.equal((await sql`select * from quota_exclusion where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  // Manual builds and a model call for a personal item both work while quotas are off.
  const models = await modelServer();
  try {
    const cfg = enrichFor(models.url);
    for (let i = 0; i < 2; i++) {
      const run = await requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['build']);
      await sql`update pipeline_run set status='done', finished_at=now() where id=${run.id}`.execute(t.systemDb);
    }
    const personal = (await sql<{id:string}>`select id from item where owner_workspace_id=${a.workspaceId} limit 1`.execute(t.systemDb)).rows[0]!;
    // direct model call charged to this workspace is still allowed
    const { completeJson } = await import('../src/enrich/complete.ts');
    const { z } = await import('zod');
    await completeJson(t.systemDb, 'off-test', cfg.articleSummary, [{ role: 'user', content: 'hello' }], z.object({ summary: z.string() }), { workspaceId: a.workspaceId });
    // Intended metering correction: personal summaries carry their workspace even with quotas off.
    await ingestSource(t.systemDb, offFeed, [feedItem('off-personal')]);
    await enrichWindow(t.systemDb, a.workspaceId, TODAY_UTC(), cfg);
    assert.ok((await sql`select 1 from llm_usage where feature='article_summary' and workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows.length > 0);
    assert.ok(personal);
  } finally { await models.close(); }
  const reader = await signedIn(t, 'No quota UI', { enrich: enrichFor(await deadUrl()) });
  await planWith(reader.workspaceId, { active_feeds: 0 });
  assert.equal((await reader.browser.request('/settings/usage')).status, 404);
  const today = await reader.browser.get('/today');
  assert.doesNotMatch(today, /href="\/settings\/usage"/);
  assert.doesNotMatch(today, /near your plan's limit/i);
  const editionSettings = await reader.browser.get('/settings/edition');
  assert.doesNotMatch(editionSettings, /href="\/settings\/usage"/);
  await sql`update app_user set is_admin=true where id=${reader.userId}`.execute(t.systemDb);
  const instance = await reader.browser.get('/settings/instance');
  assert.doesNotMatch(instance, /Quota plans/);
  await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
});

test('feeds: active and daily limits apply on add and resubscribe, with plain messages', { timeout: 30000 }, async () => {
  const a = await workspace('Feed limits');
  await quotas(true);
  try {
    await planWith(a.workspaceId, { active_feeds: 2, new_feeds_per_day: 1 });
    await addFeed(t.systemDb, a.workspaceId, 'https://one.example.test/feed');
    await assert.rejects(addFeed(t.systemDb, a.workspaceId, 'https://two.example.test/feed'),
      (error: unknown) => error instanceof QuotaError && /today's limit of 1 new feeds/.test(error.message) && /resets at midnight/.test(error.message));
    // Re-adding the same active feed is an update, not a new feed.
    await addFeed(t.systemDb, a.workspaceId, 'https://one.example.test/feed', { folder: 'Moved' });
    // Yesterday's additions do not count today; move the row's added_at back.
    await sql`update subscription set added_at=added_at-interval '2 days' where workspace_id=${a.workspaceId}`.execute(t.systemDb);
    await addFeed(t.systemDb, a.workspaceId, 'https://two.example.test/feed');
    await sql`update subscription set added_at=added_at-interval '2 days' where workspace_id=${a.workspaceId}`.execute(t.systemDb);
    await assert.rejects(addFeed(t.systemDb, a.workspaceId, 'https://three.example.test/feed'),
      (error: unknown) => error instanceof QuotaError && /limit of 2 active feeds/.test(error.message) && /Unsubscribe/.test(error.message));
    // Personal and shared feeds count together; an ended subscription leaves the active count.
    const sourceId = (await sql<{id:string}>`select sub.source_id as id from subscription sub join source s on s.id=sub.source_id
      where sub.workspace_id=${a.workspaceId} and s.key like 'rss:%' order by sub.created_at limit 1`.execute(t.systemDb)).rows[0]!.id;
    await sql`update subscription set ended_at=now() where workspace_id=${a.workspaceId} and source_id=${sourceId}`.execute(t.systemDb);
    await addFeed(t.systemDb, a.workspaceId, 'https://private.example.test/feed', { personal: true });
    assert.equal((await sql<{n:number}>`select count(*)::int as n from subscription sub join source s on s.id=sub.source_id
      where sub.workspace_id=${a.workspaceId} and sub.ended_at is null and s.kind='rss'`.execute(t.systemDb)).rows[0]!.n, 2);
    // Resubscribing an ended feed goes through the same limit, through the UI path.
    const reader = await signedIn(t, 'Feed resubscribe limit');
    await planWith(reader.workspaceId, { active_feeds: 1, new_feeds_per_day: 99 });
    const first = await addFeed(t.systemDb, reader.workspaceId, 'https://reader.example.test/one');
    const subId = (await sql<{id:string}>`select id from subscription where workspace_id=${reader.workspaceId} and source_id=${first}`.execute(t.systemDb)).rows[0]!.id;
    await sql`update subscription set ended_at=now() where id=${subId}`.execute(t.systemDb);
    await addFeed(t.systemDb, reader.workspaceId, 'https://reader.example.test/two');
    const resub = await reader.browser.post(`/sources/${subId}/resubscribe`, {}, reader.csrf);
    assert.equal(resub.status, 303);
    const page = await reader.browser.get('/sources');
    assert.match(page, /limit of 1 active feeds/);
  } finally { await quotas(false); }
});

test('OPML import adds what fits and reports the rest by name; account import does the same', { timeout: 30000 }, async () => {
  await quotas(true);
  try {
    const a = await workspace('OPML quota');
    await planWith(a.workspaceId, { active_feeds: 1, new_feeds_per_day: 99 });
    const xml = `<opml><body>
      <outline text="First feed" xmlUrl="https://first.example.test/rss"/>
      <outline text="Second feed" xmlUrl="https://second.example.test/rss"/>
      <outline text="Third feed" xmlUrl="https://third.example.test/rss"/>
    </body></opml>`;
    const cli = await importOpml(t.systemDb, a.workspaceId, xml);
    assert.equal(cli.imported, 1);
    assert.deepEqual(cli.skipped.map(s => s.title), ['Second feed', 'Third feed']);
    assert.ok(cli.skipped.every(s => /limit of 1 active feeds/.test(s.reason)));
    const report = await importOpmlReport(xml, async feed => {
      try { await addFeed(t.systemDb, a.workspaceId, feed.url); return 'New subscription'; }
      catch (error) { throw error; }
    });
    assert.equal(report.length, 3);
    assert.equal(report[0]!.title, 'First feed');
    assert.match(report[1]!.status, /Skipped: You've reached your plan's limit of 1 active feeds/);

    // Account import: origin exports three feeds; target admits one and lists the other two by name.
    const originReader = await signedIn(t, 'Quota account origin', { jobsEnabled: false });
    await planWith(originReader.workspaceId, { active_feeds: 10, new_feeds_per_day: 99 });
    for (const [i, title] of ['Export One', 'Export Two', 'Export Three'].entries()) {
      await addFeed(t.systemDb, originReader.workspaceId, `https://export-${i}.example.test/rss`, { title, folderOrder: i });
    }
    const archive = await exportAccount(t.systemDb, originReader.workspaceId, originReader.userId);
    const chunks: Buffer[] = [];
    for await (const chunk of archive.chunks) chunks.push(chunk);
    const target = await workspace('Quota account target');
    await planWith(target.workspaceId, { active_feeds: 1, new_feeds_per_day: 99 });
    const summary = await importAccountExport(t.systemDb, target.workspaceId, target.userId, Buffer.concat(chunks), enrichFor(await deadUrl()));
    assert.equal(summary.restored.feeds, 1);
    assert.ok(summary.ignored.some(line => line.includes('Export Two') && line.includes('limit of 1 active feeds')));
    assert.ok(summary.ignored.some(line => line.includes('Export Three') && line.includes('limit of 1 active feeds')));
  } finally { await quotas(false); }
});

test('social accounts: connecting beyond the limit is refused with a plain message', { timeout: 30000 }, async () => {
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  await quotas(true);
  try {
    const a = await workspace('Social quota');
    await planWith(a.workspaceId, { social_accounts: 1 });
    await storeCredential(t.systemDb, { workspaceId: a.workspaceId, userId: a.userId, network: 'bluesky',
      accountId: 'did:example:one', handle: 'one.example.test', server: 'https://pds.example.test', secret: 'synthetic-secret' });
    await assert.rejects(storeCredential(t.systemDb, { workspaceId: a.workspaceId, userId: a.userId, network: 'mastodon',
      accountId: '1', handle: 'two.example.test', server: 'https://social.example.test', secret: 'synthetic-secret' }),
      (error: unknown) => error instanceof QuotaError && /limit of 1 connected social accounts/.test(error.message));
    // The UI catches it before any network call and shows the message.
    const reader = await signedIn(t, 'Social quota UI');
    await planWith(reader.workspaceId, { social_accounts: 1 });
    await sql`insert into source_credential(id,workspace_id,user_id,network,account_id,handle,server)
      values (gen_random_uuid(),${reader.workspaceId},${reader.userId},'bluesky','did:example:ui','ui.example.test','https://pds.example.test')`.execute(t.systemDb);
    const response = await reader.browser.post('/social/connect/bluesky', { identity: 'two.example.test', secret: 'synthetic-secret' }, reader.csrf);
    assert.equal(response.status, 303);
    assert.match(await reader.browser.get('/sources'), /limit of 1 connected social accounts/);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from source_credential where workspace_id=${reader.workspaceId} and disconnected_at is null`.execute(t.systemDb)).rows[0]!.n, 1);
  } finally { await quotas(false); }
});

test('newsletters and captures over the daily limit are stored, not enriched, and named in What was left out', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Held personal');
    await planWith(a.workspaceId, { newsletters_per_day: 1, captures_per_day: 1, model_tokens_per_day: 100000 });
    const mail = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
      values ('imap','email','newsletters','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
    const now = new Date().toISOString();
    const newsletter = (id: string, sender: string) => ({ sourcePlatform: 'email', sourceId: id, type: 'article',
      title: `Newsletter ${id}`, content: `Issue ${id} body.`, published: now,
      actor: { name: sender, handle: `${id}@mail.example.test` }, provenance: { fetchedVia: 'imap' } });
    const firstMail = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: mail,
      items: [newsletter('one', 'First Sender')] });
    assert.equal(firstMail.accepted, 1);
    assert.equal(firstMail.overLimit, undefined);
    const secondMail = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: mail,
      items: [newsletter('two', 'Second Sender')] });
    assert.equal(secondMail.accepted, 1);
    assert.equal(secondMail.overLimit, 1);
    assert.match(secondMail.notice ?? '', /newsletter limit/);
    const heldMail = (await sql<{id:string}>`select id from item where source_item_id='two'`.execute(t.systemDb)).rows[0]!;
    assert.ok(heldMail, 'over-limit newsletter is stored');

    // Captures through the ingest API report the limit in the response.
    const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb });
    const token = (await makeToken(t.systemDb, { workspaceSlug: a.slug, userHandle: a.handle, name: 'Synthetic device', scopes: ['ingest'] })).token;
    const post = (id: string) => ({ sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note',
      title: `Captured post ${id}`, content: 'A captured self post.', url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`,
      capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: now }, engagement: { score: 2, comments: 0 } });
    const capture1 = await app.request('/api/v1/ingest', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ items: [post('kept')] }) });
    assert.equal(capture1.status, 200);
    const cap1 = await capture1.json() as Record<string, unknown>;
    assert.equal(cap1.accepted, 1);
    assert.equal(cap1.overLimit, undefined);
    const capture2 = await app.request('/api/v1/ingest', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ items: [post('held')] }) });
    const cap2 = await capture2.json() as Record<string, unknown>;
    assert.equal(cap2.accepted, 1);
    assert.equal(cap2.overLimit, 1);
    assert.match(String(cap2.notice), /capture limit/);
    const heldCap = (await sql<{id:string}>`select id from item where source_item_id='t3_held'`.execute(t.systemDb)).rows[0]!;
    assert.ok(heldCap, 'over-limit capture is stored');
    // Reddit comments belong to the post capture and do not consume the daily capture count.
    const comment = await app.request('/api/v1/ingest', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ items: [{
        sourcePlatform: 'reddit', sourceId: 't1_commentkept', type: 'note', content: 'A captured comment in the kept thread.',
        capture: { kind: 'comment', subreddit: 'FixtureGarden', capturedAt: now },
        thread: { root: 't3_kept', parent: 't3_kept' }, engagement: { score: 1, comments: 0 },
      }] }) });
    assert.equal(comment.status, 200);
    const commentBody = await comment.json() as Record<string, unknown>;
    assert.equal(commentBody.accepted, 1);
    assert.equal(commentBody.overLimit, undefined);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from quota_exclusion q join item i on i.id=q.item_id
      where i.source_item_id='t1_commentkept'`.execute(t.systemDb)).rows[0]!.n, 0);

    // A normal feed story on the same day keeps the edition real.
    const feed = await addFeed(t.systemDb, a.workspaceId, 'https://normal.example.test/feed', { title: 'Normal Feed' });
    await ingestSource(t.systemDb, feed, [feedItem('normal')]);
    const day = TODAY_UTC();
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    // Only the normal story and the first newsletter (within the limit) are enriched; held items are skipped.
    const cfg = enrichFor(models.url);
    const results = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    assert.ok(results.some(r => r.id === (heldMail as {id:string}).id) === false, 'held newsletter was not enriched');
    assert.equal((await sql<{n:number}>`select count(*)::int as n from enrichment where item_id in (${heldMail.id},${heldCap.id})`.execute(t.systemDb)).rows[0]!.n, 0);
    assert.equal((await loadWindowItems(t.systemDb, a.workspaceId, day, 'UTC', { quotasOn: true })).some(i => i.id === heldMail.id || i.id === heldCap.id), false);
    assert.equal((await loadWindowItems(t.systemDb, a.workspaceId, day, 'UTC', { includeHeld: true })).some(i => i.id === heldMail.id), true);

    const built = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
      { waitMs: 0, enrichConfig: cfg, linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47801' });
    assert.ok(built?.editionId);
    assert.equal(built.overLimit, 2);
    const trace = (await sql<{trace:{heldBack?:Array<{title:string;sender:string;reason:string}>}}>`select trace from edition where id=${built.editionId}`.execute(t.systemDb)).rows[0]!.trace;
    assert.deepEqual(trace.heldBack?.map(h => [h.title, h.sender, h.reason]).sort(), [
      ['Captured post held', 'Reddit', 'over_capture_limit'],
      ['Newsletter two', 'Second Sender', 'over_newsletter_limit'],
    ]);
    // The left-out page belongs to workspace a; read it with a signed-in member of that workspace.
    const auth = createLoginAuth(t.systemDb);
    const email = `${a.slug}@example.test`;
    const setupToken = await withSystem(t.systemDb, db => inviteUser(db, a.slug, email));
    const session = await auth.finishSetup(setupToken, 'a synthetic quota password');
    if (typeof session === 'string') throw new Error(session);
    const browser = new Browser(createApp({ config: readConfig(), appDb: t.appDb, systemDb: t.systemDb }));
    browser.cookies.set('lf_session', session.token);
    const leftOut = await browser.get(`/editions/${built.editionId}/left-out`);
    const dom = new JSDOM(leftOut);
    try {
      const text = dom.window.document.querySelector('#left-out')!.textContent!.replace(/\s+/g, ' ');
      assert.match(text, /Newsletter two · Second Sender/);
      assert.match(text, /Over today's newsletter limit\./);
      assert.match(text, /Captured post held · Reddit/);
      assert.match(text, /Over today's capture limit\./);
      const held = dom.window.document.querySelector(`#left-${heldMail.id}`)!;
      assert.equal(held.querySelectorAll('a').length, 0, 'held items show title and sender only, without links or votes');
      assert.equal(held.querySelectorAll('.votes').length, 0);
    } finally { dom.window.close(); }
  } finally { await models.close(); await quotas(false); }
});

test('model tokens: personal work is checked and charged, items over the limit are left out, shared work is never charged', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer({ chatTokens: [6, 4], embedTokens: 3 });
  try {
    const a = await workspace('Token quota');
    await planWith(a.workspaceId, { model_tokens_per_day: 100000 });
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    const day = TODAY_UTC();
    const shared = await withSystem(t.systemDb, db => admin.createSharedSource(db, { kind: 'rss', platform: 'rss', key: 'rss:quota-shared' }));
    await sql`insert into subscription(workspace_id,source_id) values(${a.workspaceId},${shared.id})`.execute(t.systemDb);
    const personal = await addFeed(t.systemDb, a.workspaceId, 'https://personal.example.test/feed', { personal: true, title: 'Personal' });
    await ingestSource(t.systemDb, shared.id, [feedItem('shared')]);
    await ingestSource(t.systemDb, personal, [feedItem('personal')]);
    const cfg = enrichFor(models.url);
    const results = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    assert.ok(results.every(r => r.summary === 'done' && r.embedding === 'done'), JSON.stringify(results));
    const usage = (await sql<{feature:string;workspace_id:string|null}>`select feature, workspace_id from llm_usage
      where feature in ('article_summary','embedding') and model in ('test-chat','test-embedding')
      order by feature, workspace_id nulls first`.execute(t.systemDb)).rows;
    // Personal usage has the workspace; shared items and shared embeddings have no workspace.
    assert.ok(usage.some(r => r.workspace_id === a.workspaceId && r.feature === 'embedding'));
    assert.ok(usage.some(r => r.workspace_id === a.workspaceId && r.feature === 'article_summary'));
    assert.ok(usage.some(r => r.workspace_id === null && r.feature === 'article_summary'));
    assert.ok(usage.some(r => r.workspace_id === null && r.feature === 'embedding'));
    const view = await workspaceUsage(t.systemDb, a.workspaceId);
    const tokenEntry = view.entries.find(e => e.key === 'model_tokens_per_day')!;
    const personalUsage = Number((await sql<{n:string}>`select coalesce(sum(input_tokens+output_tokens),0)::text as n
      from llm_usage where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!.n);
    assert.equal(tokenEntry.used, personalUsage);
    assert.ok(personalUsage > 0);

    // A shared item's grouping question is recorded with no workspace and is not blocked by the workspace's limit.
    await planWith(a.workspaceId, { model_tokens_per_day: 0 });
    const judgeModels = await modelServer({ chatContent: JSON.stringify({ answer: 'yes' }) });
    try {
      const candidate = (id: string) => ({ id, url: `https://${id}.example.test/a`, title: `Shared ${id}`, sourceKey: `src-${id}`,
        sourceName: 'Shared', published: 1, gist: '', summary: '', vec: null, shared: true });
      const judge = modelJudge(t.systemDb, a.workspaceId, enrichFor(judgeModels.url).articleSummary);
      const answer = await judge(candidate('a'), candidate('b'));
      assert.equal(answer, true);
      const row = (await sql<{workspace_id:string|null}>`select workspace_id from llm_usage where feature='story_group' order by created_at desc limit 1`.execute(t.systemDb)).rows[0]!;
      assert.equal(row.workspace_id, null);
      // A personal grouping question is counted but not blocked by the limit.
      const personalAnswer = await judge({ ...candidate('pa'), shared: false }, { ...candidate('pb'), shared: false });
      assert.equal(personalAnswer, true);
      const personalRow = (await sql<{workspace_id:string|null}>`select workspace_id from llm_usage where feature='story_group' order by created_at desc limit 1`.execute(t.systemDb)).rows[0]!;
      assert.equal(personalRow.workspace_id, a.workspaceId);
    } finally { await judgeModels.close(); }

    // With the workspace already past its limit, the personal item is left out with a plain reason; shared work still runs.
    await planWith(a.workspaceId, { model_tokens_per_day: 50 });
    await sql`insert into llm_usage(workspace_id,feature,model,input_tokens,output_tokens,created_at)
      values (${a.workspaceId},'synthetic','test-chat',60,0,now())`.execute(t.systemDb);
    const heldModels = await modelServer();
    try {
      const heldCfg = enrichFor(heldModels.url);
      await ingestSource(t.systemDb, shared.id, [feedItem('shared-next')]);
      const heldResults = await enrichWindow(t.systemDb, a.workspaceId, day, heldCfg);
      const personalId = (await sql<{id:string}>`select id from item where source_item_id='personal'`.execute(t.systemDb)).rows[0]!.id;
      assert.ok(heldResults.some(r => r.id === personalId && r.summary === 'skipped'), 'already-enriched personal work needs no model call');
      // Shared work still ran even though the workspace is past its limit, and was not charged to it.
      const sharedNext = (await sql<{id:string}>`select id from item where source_item_id='shared-next'`.execute(t.systemDb)).rows[0]!;
      assert.ok(heldResults.some(r => r.id === sharedNext.id && r.summary === 'done' && r.embedding === 'done'));
      // Add a fresh personal item for the over-limit case.
      await ingestSource(t.systemDb, personal, [feedItem('personal-over')]);
      const later = await enrichWindow(t.systemDb, a.workspaceId, day, heldCfg);
      const overId = (await sql<{id:string}>`select id from item where source_item_id='personal-over'`.execute(t.systemDb)).rows[0]!.id;
      const over = later.find(r => r.id === overId)!;
      assert.equal(over.summary, 'over_limit');
      assert.equal((await sql`select * from enrichment where item_id=${over.id}
        and kind in ('article_summary','discussion_summary','embedding')`.execute(t.systemDb)).rows.length, 0);
      const exclusion = (await sql<{reason:string}>`select reason from quota_exclusion where item_id=${over.id}`.execute(t.systemDb)).rows[0]!;
      assert.equal(exclusion.reason, 'model_tokens');
      assert.ok((await sql`select 1 from llm_usage where workspace_id is null and created_at > now()-interval '1 minute'`.execute(t.systemDb)).rows.length > 0);
      const built = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
        { waitMs: 0, enrichConfig: heldCfg, linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47801' });
      assert.ok(built?.editionId);
      const trace = (await sql<{trace:{heldBack?:Array<{itemId:string;reason:string}>}}>`select trace from edition where id=${built.editionId}`.execute(t.systemDb)).rows[0]!.trace;
      assert.ok(trace.heldBack?.some(h => h.itemId === over.id && h.reason === 'over_model_token_limit'));
      const page = await (async () => {
        const session = await withSystem(t.systemDb, db => inviteUser(db, a.slug, `${a.slug}@example.test`));
        const s = await createLoginAuth(t.systemDb).finishSetup(session, 'a synthetic quota password');
        if (typeof s === 'string') throw new Error(s);
        const browser = new Browser(createApp({ config: readConfig(), appDb: t.appDb, systemDb: t.systemDb }));
        browser.cookies.set('lf_session', s.token);
        return browser.get(`/editions/${built.editionId}/left-out`);
      })();
      assert.match(page, /Over today(?:&#39;|')s model token limit\./);
    } finally { await heldModels.close(); }
  } finally { await models.close(); await quotas(false); }
});

test('model token estimate allows at most one call past the limit', { timeout: 30000 }, async () => {
  await quotas(true);
  const models = await modelServer({ chatTokens: [8, 8] });
  try {
    const a = await workspace('Token overshoot');
    await planWith(a.workspaceId, { model_tokens_per_day: 10 });
    const { completeJson } = await import('../src/enrich/complete.ts');
    const { z } = await import('zod');
    const schema = z.object({ summary: z.string() });
    const cfg = enrichFor(models.url).articleSummary;
    await completeJson(t.systemDb, 'overshoot', cfg, [{ role: 'user', content: 'hello' }], schema, { workspaceId: a.workspaceId });
    assert.equal(models.requests.filter(r => r.path.endsWith('/chat/completions')).length, 1);
    const used = Number((await sql<{n:string}>`select sum(input_tokens+output_tokens)::text as n from llm_usage where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!.n);
    assert.ok(used > 10, 'the first call may overshoot the limit');
    await assert.rejects(completeJson(t.systemDb, 'overshoot', cfg, [{ role: 'user', content: 'hello' }], schema, { workspaceId: a.workspaceId }),
      (error: unknown) => error instanceof QuotaError && error.limit === 'model_tokens_per_day');
    assert.equal(models.requests.filter(r => r.path.endsWith('/chat/completions')).length, 1, 'the next call is blocked');
    // Shared work (no workspace) is never blocked or charged.
    await completeJson(t.systemDb, 'overshoot-shared', cfg, [{ role: 'user', content: 'hello' }], schema);
    assert.equal(models.requests.filter(r => r.path.endsWith('/chat/completions')).length, 2);
    const shared = (await sql<{workspace_id:string|null}>`select workspace_id from llm_usage where feature='overshoot-shared'`.execute(t.systemDb)).rows[0]!;
    assert.equal(shared.workspace_id, null);
  } finally { await models.close(); await quotas(false); }
});

test('pipeline step messages mark quota bites and an edition of only held items still lists them', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Pipeline quota marks');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 0 });
    const feed = await addFeed(t.systemDb, a.workspaceId, 'https://only-held.example.test/feed', { personal: true, title: 'Personal' });
    await ingestSource(t.systemDb, feed, [feedItem('only-held')]);
    const jobs = await startJobs(t.systemPool, t.systemDb,
      pipelineHandlers(t.systemDb, readConfig(), { enrich: enrichFor(models.url) }));
    try {
      const run = await requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['enrich', 'build']);
      let status = run.status;
      for (let i = 0; i < 400 && ['queued', 'running', 'cancelling'].includes(status); i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        status = (await sql<{status:string}>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status;
      }
      assert.equal(status, 'done');
      const steps = (await sql<{name:string;status:string;message:string;counts:Record<string,number>}>`
        select name,status,message,counts from pipeline_step where run_id=${run.id} order by position`.execute(t.systemDb)).rows;
      const enrich = steps.find(s => s.name === 'enrich')!;
      const build = steps.find(s => s.name === 'build')!;
      assert.equal(enrich.status, 'done');
      assert.match(enrich.message, /left out over today's plan limits/);
      assert.equal(enrich.counts.overLimit, 1);
      assert.equal(build.status, 'done');
      assert.match(build.message, /left out over today's plan limits/);
      assert.equal(build.counts.overLimit, 1);
      const edition = (await sql<{id:string;html:string;trace:{heldBack?:unknown[];leftOutCount:number}}>`select id,html,trace from edition
        where workspace_id=${a.workspaceId} and period=${TODAY_UTC()}`.execute(t.systemDb)).rows[0]!;
      assert.ok(edition);
      assert.equal(edition.trace.heldBack?.length, 1);
      assert.equal(edition.trace.leftOutCount, 1);
      assert.match(edition.html, /Read what was left out \(1\)/);
    } finally { await jobs.stop(); }
  } finally { await models.close(); await quotas(false); }
});

test('manual build limit refuses beyond the cap with reset time; scheduled runs do not count', { timeout: 30000 }, async () => {
  await quotas(true);
  try {
    const a = await workspace('Manual builds');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'Pacific/Kiritimati');
    await planWith(a.workspaceId, { manual_builds_per_day: 2 });
    for (let i = 0; i < 2; i++) {
      const run = await requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['build']);
      await sql`update pipeline_run set status='done', finished_at=now() where id=${run.id}`.execute(t.systemDb);
    }
    await assert.rejects(requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['build']),
      (error: unknown) => error instanceof QuotaError && /limit of 2 manual editions/.test(error.message)
        && /resets at midnight \(Pacific\/Kiritimati\)/.test(error.message));
    // Scheduled runs are not manual and do not count.
    const scheduled = await requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['build'], false, { origin: 'schedule' });
    assert.equal(scheduled.origin, 'schedule');
    await sql`update pipeline_run set status='done', finished_at=now() where id=${scheduled.id}`.execute(t.systemDb);
    await requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['build'], false, { origin: 'schedule' });
    // A manual step run that does not build an edition is not counted.
    const step = await requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['enrich']);
    assert.ok(step.id);
    // The UI shows the reset message instead of starting a run.
    const reader = await signedIn(t, 'Manual build UI', { jobsEnabled: true });
    await planWith(reader.workspaceId, { manual_builds_per_day: 1 });
    const first = await requestRun(t.systemDb, reader.workspaceId, reader.userId, TODAY_UTC(), ['build']);
    await sql`update pipeline_run set status='done', finished_at=now() where id=${first.id}`.execute(t.systemDb);
    const response = await reader.browser.post('/runs', { day: TODAY_UTC() }, reader.csrf);
    assert.equal(response.status, 303);
    const page = await reader.browser.get('/today');
    assert.match(page, /limit of 1 manual editions/);
    assert.match(page, /resets at midnight/);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from pipeline_run where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.n, 1);
  } finally { await quotas(false); }
});

test('day boundaries follow the workspace time zone (UTC+14 and DST)', { timeout: 30000 }, async () => {
  const spring = localDayBounds('America/New_York', new Date('2026-03-08T12:00:00Z'));
  assert.equal(spring.day, '2026-03-08');
  assert.equal(spring.start.toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(spring.end.toISOString(), '2026-03-09T04:00:00.000Z');
  assert.equal(spring.end.getTime() - spring.start.getTime(), 23 * 3600_000);
  const fall = localDayBounds('America/New_York', new Date('2026-11-01T12:00:00Z'));
  assert.equal(fall.day, '2026-11-01');
  assert.equal(fall.start.toISOString(), '2026-11-01T04:00:00.000Z');
  assert.equal(fall.end.toISOString(), '2026-11-02T05:00:00.000Z');
  assert.equal(fall.end.getTime() - fall.start.getTime(), 25 * 3600_000);
  const zone = 'Pacific/Kiritimati';
  const beforeMidnight = new Date('2026-12-20T09:59:00Z'); // 23:59 local on the 20th
  const afterMidnight = new Date('2026-12-20T10:01:00Z');  // 00:01 local on the 21st
  assert.equal(localDayBounds(zone, beforeMidnight).day, '2026-12-20');
  assert.equal(localDayBounds(zone, afterMidnight).day, '2026-12-21');
  assert.equal(localDayBounds(zone, beforeMidnight).start.toISOString(), '2026-12-19T10:00:00.000Z');
  assert.equal(localDayBounds(zone, beforeMidnight).end.toISOString(), '2026-12-20T10:00:00.000Z');
  assert.equal(resetText(zone, beforeMidnight).resetAt.toISOString(), '2026-12-20T10:00:00.000Z');
  assert.match(resetText(zone, beforeMidnight).text, /midnight \(Pacific\/Kiritimati\) on December 21, 2026/);

  await quotas(true);
  try {
    const a = await workspace('Far timezone');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', zone);
    await planWith(a.workspaceId, { captures_per_day: 1, model_tokens_per_day: 10, manual_builds_per_day: 1 });
    const bounds = localDayBounds(zone, new Date());
    const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
      values ('capture','reddit','capture:tz','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
    // Yesterday's capture and yesterday's model usage do not count today.
    await sql`insert into item(source_id,source_platform,source_item_id,type,title,raw,owner_workspace_id,created_at)
      values (${source},'reddit','t3_yesterday','note','Yesterday','{"capture":{"kind":"post"}}'::jsonb,${a.workspaceId},${bounds.start}::timestamptz - interval '1 minute')`.execute(t.systemDb);
    await sql`insert into llm_usage(workspace_id,feature,model,input_tokens,output_tokens,created_at)
      values (${a.workspaceId},'synthetic','test-chat',999,0,${bounds.start}::timestamptz - interval '1 minute')`.execute(t.systemDb);
    const post = (id: string) => ({ sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note', title: `Today ${id}`,
      url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`,
      capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: new Date().toISOString() }, engagement: { score: 1, comments: 0 } });
    const first = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: source, items: [post('one')] });
    assert.equal(first.overLimit, undefined, 'yesterday does not consume today');
    const second = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: source, items: [post('two')] });
    assert.equal(second.overLimit, 1);
    // Manual build from before local midnight does not count today.
    await sql`insert into pipeline_run(workspace_id,user_id,day,requested_steps,origin,status,created_at)
      values (${a.workspaceId},${a.userId},'2026-12-19',array['build'],'manual','done',${bounds.start}::timestamptz - interval '1 minute')`.execute(t.systemDb);
    const built = await requestRun(t.systemDb, a.workspaceId, a.userId, TODAY_UTC(), ['build']);
    assert.ok(built.id);
    const usage = await workspaceUsage(t.systemDb, a.workspaceId);
    assert.equal(usage.entries.find(e => e.key === 'captures_per_day')!.used, 2, 'the stored yesterday capture and today\'s two');
    assert.equal(usage.entries.find(e => e.key === 'model_tokens_per_day')!.used, 0);
    assert.equal(usage.entries.find(e => e.key === 'manual_builds_per_day')!.used, 1);
  } finally { await quotas(false); }
});

test('plans: CLI create, edit, assign and usage; validation errors; unset means unlimited', { timeout: 30000 }, async () => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const run = async (...args: string[]) => promisify(execFile)(process.execPath, [cli, 'plans', ...args],
    { env: { ...process.env, LF_DB_NAME: t.name } });
  const a = await workspace('Plan CLI workspace');
  const list = JSON.parse((await run('list')).stdout) as Array<{name:string;limits:Record<string,number>;workspaces:number}>;
  const def = list.find(p => p.name === 'default')!;
  assert.deepEqual(def.limits, DEFAULT_PLAN_LIMITS);
  const defaults = quotaLimitsSchema.parse(DEFAULT_PLAN_LIMITS);
  assert.deepEqual(defaults, DEFAULT_PLAN_LIMITS);
  const created = JSON.parse((await run('create', 'trial', '--active-feeds', '2', '--model-tokens-per-day', '1000')).stdout);
  assert.deepEqual(created.limits, { active_feeds: 2, model_tokens_per_day: 1000 });
  await assert.rejects(run('create', 'trial'), /already exists/);
  await assert.rejects(run('create', 'Bad Name'), /Plan name must be/);
  await assert.rejects(run('create', 'neg', '--active-feeds', '-1'), /whole number of 0 or more/);
  await assert.rejects(run('create', 'frac', '--captures', '1.5'), /whole number of 0 or more/);
  await assert.rejects(run('create', 'unknown', '--nonsense', '1'), /Unknown plan limit option/);
  await assert.rejects(run('create', 'alias', '--active-feeds-per-day', '1'), /Unknown plan limit option/);
  await assert.rejects(run('edit', 'trial', '--model-tokens'), /whole number of 0 or more/);
  await assert.rejects(run('edit', 'trial', '--model-tokens', ''), /whole number of 0 or more/);
  await assert.rejects(run('edit', 'missing', '--active-feeds', '1'), /Plan not found/);
  await assert.rejects(run('edit', 'trial'), /at least one limit/);
  await assert.rejects(run('assign', '--workspace', a.slug, '--plan', 'missing'), /Plan not found/);
  const assigned = JSON.parse((await run('assign', '--workspace', a.slug, '--plan', 'trial')).stdout);
  assert.deepEqual(assigned, { workspace: a.slug, plan: 'trial' });
  const edited = JSON.parse((await run('edit', 'trial', '--active-feeds', 'unlimited', '--social-accounts', '3')).stdout);
  assert.deepEqual(edited.limits, { social_accounts: 3, model_tokens_per_day: 1000 });
  const afterList = JSON.parse((await run('list')).stdout) as Array<{name:string;workspaces:number}>;
  assert.equal(afterList.find(p => p.name === 'trial')!.workspaces, 1);
  const usage = JSON.parse((await run('usage', '--workspace', a.slug)).stdout);
  assert.equal(usage.plan, 'trial');
  assert.equal(usage.plan && usage.usage.social_accounts.limit, 3);
  assert.equal(usage.usage.active_feeds.limit, null, 'an edited-away limit is unlimited');
  assert.equal(usage.usage.social_accounts.used, 0);
  // Unset limits really mean unlimited: with only social_accounts set, adding several feeds works.
  await createPlan(t.systemDb, 'broken', {});
  await sql`update quota_plan set limits='{"active_feeds": -1}'::jsonb where name='broken'`.execute(t.systemDb);
  const broken = await workspace('Broken plan workspace');
  await assignPlan(t.systemDb, broken.workspaceId, 'broken');
  await quotas(true);
  try {
    await addFeed(t.systemDb, broken.workspaceId, 'https://broken-plan.example.test/feed');
    await addFeed(t.systemDb, a.workspaceId, 'https://unlimited-1.example.test/feed');
    await addFeed(t.systemDb, a.workspaceId, 'https://unlimited-2.example.test/feed');
    await addFeed(t.systemDb, a.workspaceId, 'https://unlimited-3.example.test/feed');
    assert.equal((await sql<{n:number}>`select count(*)::int as n from subscription where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!.n, 3);
  } finally { await quotas(false); }
});

test('Settings → Usage shows limits, usage and reset; Today notices at 80%; Instance lists plans read-only', { timeout: 30000 }, async () => {
  await quotas(true);
  try {
    const reader = await signedIn(t, 'Usage UI', { jobsEnabled: false });
    await setSetting(t.systemDb, reader.workspaceId, 'edition.timezone', 'Pacific/Kiritimati');
    await planWith(reader.workspaceId, { active_feeds: 200, new_feeds_per_day: 50, social_accounts: 2, newsletters_per_day: 50,
      captures_per_day: 5, model_tokens_per_day: 1000, manual_builds_per_day: 3 });
    const response = await reader.browser.request('/settings/usage');
    assert.equal(response.status, 200);
    const body = await response.text();
    const dom = new JSDOM(body);
    try {
      const words = dom.window.document.body.textContent!.replace(/\s+/g, ' ');
      for (const label of ['Active feeds', 'New feeds today', 'Connected social accounts', 'Newsletter messages today',
        'Captured items today', 'Model tokens today', 'Manual editions today']) assert.ok(words.includes(label), label);
      assert.match(words, /Pacific\/Kiritimati/);
      assert.match(words, /Daily limits reset/);
      const resetCells = [...dom.window.document.querySelectorAll('#usage > li')].map(li => li.querySelector('.manage-row__actions')?.textContent);
      assert.equal(resetCells.filter(cell => cell === 'Resets daily').length, 5, 'daily rows share the reset note at the top');
      assert.deepEqual(resetCells.filter(cell => cell === 'No daily reset').length, 2);
      assert.match(words, /0 of 1,000 used today/, 'usage counts use thousands separators');
      assert.equal(dom.window.document.querySelectorAll('#usage .tag').length, 0, 'reset notes are plain text, not badges');
      assert.ok(dom.window.document.querySelector('#usage'));
      assert.ok(dom.window.document.querySelector('ul.manage-list#usage'));
    } finally { dom.window.close(); }
    // Put captures at 4 of 5 (80%): Today shows a calm notice and a Usage link.
    const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
      values ('capture','reddit','capture:usage','personal',${reader.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
    for (let i = 0; i < 4; i++) {
      await sql`insert into item(source_id,source_platform,source_item_id,type,title,raw,owner_workspace_id)
        values (${source},'reddit',${`t3_usage_${i}`},'note','Usage','{"capture":{"kind":"post"}}'::jsonb,${reader.workspaceId})`.execute(t.systemDb);
    }
    await sql`insert into source_credential(id,workspace_id,user_id,network,account_id,handle,server)
      values (gen_random_uuid(),${reader.workspaceId},${reader.userId},'bluesky','did:example:usage','usage.example.test','https://pds.example.test')`.execute(t.systemDb);
    const today = await reader.browser.get('/today');
    assert.match(today, /near your plan's limit/i);
    assert.match(today, /4 of 5 captured items today/);
    assert.match(today, /href="\/settings\/usage"/);
    // At or above a limit the notice says reached, not near.
    await planWith(reader.workspaceId, { social_accounts: 1, captures_per_day: 10 });
    const reachedPage = await reader.browser.get('/today');
    assert.match(reachedPage, /You've reached your plan's limit/);
    assert.match(reachedPage, /1 of 1 social accounts \(reached\)/);
    assert.doesNotMatch(reachedPage, /near your plan's limit/i);
    // The admin sees plans read-only and a workspace count, with no reader content.
    await sql`update app_user set is_admin=true where id=${reader.userId}`.execute(t.systemDb);
    const instance = await reader.browser.get('/settings/instance');
    assert.match(instance, /Quota plans/);
    assert.match(instance, /Active feeds/);
    assert.match(instance, /Pacific\/Kiritimati|Reader schedules/);
    assert.doesNotMatch(instance, /Usage UI|reader@example|usage@example/);
    assert.doesNotMatch(instance, /action="\/settings\/instance\/plan/);
    await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
  } finally { await quotas(false); }
});

test('concurrent feed adds, social connects and OPML imports stop exactly at the plan limits', { timeout: 60000 }, async () => {
  await quotas(true);
  process.env.LF_SECRETS_KEY ??= generateSecretsKey();
  try {
    const feeds = await workspace('Race feeds');
    await planWith(feeds.workspaceId, { active_feeds: 3, new_feeds_per_day: 10 });
    const feedResults = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      addFeed(t.systemDb, feeds.workspaceId, `https://race-${i}.example.test/feed`).then(() => true, (error: unknown) => {
        assert.ok(error instanceof QuotaError, String(error));
        return false;
      })));
    assert.equal(feedResults.filter(Boolean).length, 3);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from subscription sub join source s on s.id=sub.source_id
      where sub.workspace_id=${feeds.workspaceId} and sub.ended_at is null and s.kind='rss'`.execute(t.systemDb)).rows[0]!.n, 3);

    const social = await workspace('Race social');
    await planWith(social.workspaceId, { social_accounts: 2 });
    const socialResults = await Promise.all(Array.from({ length: 6 }, (_, i) => storeCredential(t.systemDb, {
      workspaceId: social.workspaceId, userId: social.userId, network: 'bluesky', accountId: `did:example:race-${i}`,
      handle: `race-${i}.example.test`, server: 'https://pds.example.test', secret: 'synthetic-secret',
    }).then(() => true, (error: unknown) => {
      assert.ok(error instanceof QuotaError, String(error));
      return false;
    })));
    assert.equal(socialResults.filter(Boolean).length, 2);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from source_credential
      where workspace_id=${social.workspaceId} and disconnected_at is null`.execute(t.systemDb)).rows[0]!.n, 2);

    const bulk = await workspace('Race bulk');
    await planWith(bulk.workspaceId, { active_feeds: 4, new_feeds_per_day: 99 });
    const xml = (prefix: string) => `<opml><body>${[1, 2, 3].map(n =>
      `<outline text="${prefix} ${n}" xmlUrl="https://${prefix}-${n}.example.test/rss"/>`).join('')}</body></opml>`;
    const imports = await Promise.all(['a', 'b', 'c'].map(prefix => importOpml(t.systemDb, bulk.workspaceId, xml(prefix))));
    assert.equal(imports.reduce((n, r) => n + r.imported, 0), 4);
    assert.equal(imports.reduce((n, r) => n + r.skipped.length, 0), 5);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from subscription sub join source s on s.id=sub.source_id
      where sub.workspace_id=${bulk.workspaceId} and sub.ended_at is null and s.kind='rss'`.execute(t.systemDb)).rows[0]!.n, 4);
  } finally { await quotas(false); }
});

test('duplicate resubscribe is a no-op and does not reset added_at or recheck the active limit', { timeout: 30000 }, async () => {
  await quotas(true);
  try {
    const a = await workspace('Resubscribe duplicate');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { active_feeds: 2, new_feeds_per_day: 99 });
    await addFeed(t.systemDb, a.workspaceId, 'https://resub-one.example.test/feed');
    const second = await addFeed(t.systemDb, a.workspaceId, 'https://resub-two.example.test/feed');
    const subId = (await sql<{id:string}>`select id from subscription where workspace_id=${a.workspaceId} and source_id=${second}`.execute(t.systemDb)).rows[0]!.id;
    await sql`update subscription set ended_at=now(), added_at=now()-interval '3 days' where id=${subId}`.execute(t.systemDb);
    assert.deepEqual(await Promise.all([resubscribeFeed(t.systemDb, a.workspaceId, subId), resubscribeFeed(t.systemDb, a.workspaceId, subId)]), [true, true]);
    const firstAdded = (await sql<{added_at:Date}>`select added_at from subscription where id=${subId}`.execute(t.systemDb)).rows[0]!.added_at.getTime();
    await new Promise(resolve => setTimeout(resolve, 25));
    await planWith(a.workspaceId, { active_feeds: 1, new_feeds_per_day: 99 });
    assert.equal(await resubscribeFeed(t.systemDb, a.workspaceId, subId), true, 'already active is a no-op even above the active limit');
    const againAdded = (await sql<{added_at:Date}>`select added_at from subscription where id=${subId}`.execute(t.systemDb)).rows[0]!.added_at.getTime();
    assert.equal(againAdded, firstAdded);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from subscription where workspace_id=${a.workspaceId} and ended_at is null`.execute(t.systemDb)).rows[0]!.n, 2);
  } finally { await quotas(false); }
});

test('stale holds: quotas off releases them, and newsletter/capture holds only count for their day', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Stale holds');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { captures_per_day: 1 });
    const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
      values ('capture','reddit','capture:stale','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
    const post = (id: string) => ({ sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note', title: `Stale capture ${id}`,
      url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`,
      capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: new Date().toISOString() }, engagement: { score: 1, comments: 0 } });
    const first = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: source, items: [post('kept')] });
    assert.equal(first.overLimit, undefined);
    const second = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: source, items: [post('held')] });
    assert.equal(second.overLimit, 1);
    const heldId = (await sql<{id:string}>`select id from item where source_id=${source} and source_item_id='t3_held'`.execute(t.systemDb)).rows[0]!.id;
    const day = TODAY_UTC();
    const cfg = enrichFor(models.url);
    assert.equal((await loadWindowItems(t.systemDb, a.workspaceId, day, 'UTC', { quotasOn: true })).some(i => i.id === heldId), false);
    const built = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
      { waitMs: 0, enrichConfig: cfg, linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47816' });
    assert.ok(built?.editionId);
    assert.equal(built.overLimit, 1);

    await quotas(false);
    assert.equal((await loadWindowItems(t.systemDb, a.workspaceId, day, 'UTC')).some(i => i.id === heldId), true, 'quotas off shows held items normally');
    const offEnriched = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    assert.equal(offEnriched.some(r => r.id === heldId), true, 'quotas off enriches previously held items');
    const builtOff = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
      { waitMs: 0, enrichConfig: cfg, linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47816' });
    assert.ok(builtOff?.editionId);
    assert.equal(builtOff.overLimit, undefined);
    const offTrace = (await sql<{trace:{heldBack?:unknown[]}}>`select trace from edition where id=${builtOff.editionId}`.execute(t.systemDb)).rows[0]!.trace;
    assert.equal(offTrace.heldBack, undefined);
    const browser = await browserFor(a);
    const leftOutOff = await browser.get(`/editions/${builtOff.editionId}/left-out`);
    assert.doesNotMatch(leftOutOff, /Over today(?:&#39;|')s capture limit/);

    await quotas(true);
    await sql`update quota_exclusion set day=${day}::date - 1 where workspace_id=${a.workspaceId} and item_id=${heldId}`.execute(t.systemDb);
    assert.equal((await loadWindowItems(t.systemDb, a.workspaceId, day, 'UTC', { quotasOn: true })).some(i => i.id === heldId), true, 'a hold only counts for its own day');
    const builtNext = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
      { waitMs: 0, enrichConfig: cfg, linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47816' });
    assert.ok(builtNext?.editionId);
    assert.equal(builtNext.overLimit, undefined);
    const nextTrace = (await sql<{trace:{heldBack?:unknown[]}}>`select trace from edition where id=${builtNext.editionId}`.execute(t.systemDb)).rows[0]!.trace;
    assert.equal(nextTrace.heldBack, undefined);
  } finally { await models.close(); await quotas(false); }
});

test('a model-token hold is released after the reset and the item is enriched again', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Token hold reset');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 0 });
    const feed = await addFeed(t.systemDb, a.workspaceId, 'https://hold-reset.example.test/feed', { personal: true, title: 'Personal' });
    await ingestSource(t.systemDb, feed, [feedItem('hold-reset')]);
    const itemId = (await sql<{id:string}>`select id from item where source_item_id='hold-reset'`.execute(t.systemDb)).rows[0]!.id;
    const day = TODAY_UTC();
    const cfg = enrichFor(models.url);
    const first = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    assert.equal(first.find(r => r.id === itemId)?.summary, 'over_limit');
    const currentDay = localDayBounds('UTC').day;
    const held = (await sql<{day:string;reason:string}>`select day::text,reason from quota_exclusion where item_id=${itemId}`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual([held.day, held.reason], [currentDay, 'model_tokens']);

    // Simulate the local day reset: the hold belongs to yesterday and the plan has budget again.
    await sql`update quota_exclusion set day=${currentDay}::date - 1 where item_id=${itemId}`.execute(t.systemDb);
    await planWith(a.workspaceId, { model_tokens_per_day: 100000 });
    const second = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    const result = second.find(r => r.id === itemId)!;
    assert.equal(result.summary, 'done');
    assert.equal(result.embedding, 'done');
    const built = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
      { waitMs: 0, enrichConfig: cfg, linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47816' });
    assert.ok(built?.editionId);
    assert.equal(built.overLimit, undefined);
    const trace = (await sql<{trace:{heldBack?:unknown[]}}>`select trace from edition where id=${built.editionId}`.execute(t.systemDb)).rows[0]!.trace;
    assert.equal(trace.heldBack, undefined);
  } finally { await models.close(); await quotas(false); }
});

test('personal item embeddings are held by the token limit', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Embedding hold');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 100000 });
    const feed = await addFeed(t.systemDb, a.workspaceId, 'https://embed-hold.example.test/feed', { personal: true, title: 'Personal' });
    await ingestSource(t.systemDb, feed, [feedItem('embed-hold')]);
    const itemId = (await sql<{id:string}>`select id from item where source_item_id='embed-hold'`.execute(t.systemDb)).rows[0]!.id;
    const day = TODAY_UTC();
    const cfg = enrichFor(models.url);
    const first = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    assert.equal(first.find(r => r.id === itemId)?.embedding, 'done');
    await sql`delete from enrichment where item_id=${itemId} and kind='embedding'`.execute(t.systemDb);
    const embeddingsBefore = models.requests.filter(r => r.path.endsWith('/embeddings')).length;
    await planWith(a.workspaceId, { model_tokens_per_day: 0 });
    const second = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    assert.equal(second.find(r => r.id === itemId)?.embedding, 'over_limit');
    assert.equal(models.requests.filter(r => r.path.endsWith('/embeddings')).length, embeddingsBefore, 'no embedding request is sent over the limit');
    assert.equal((await sql<{reason:string}>`select reason from quota_exclusion where item_id=${itemId}`.execute(t.systemDb)).rows[0]?.reason, 'model_tokens');
  } finally { await models.close(); await quotas(false); }
});

test('model endpoints that omit usage are metered from estimates and still hit the token limit', { timeout: 40000 }, async () => {
  await quotas(true);
  const chatContent = JSON.stringify({ summary: 's'.repeat(60) });
  const models = await modelServer({ omitUsage: true, chatContent });
  try {
    const a = await workspace('Usage omitted');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 1000000 });
    const { completeJson } = await import('../src/enrich/complete.ts');
    const { z } = await import('zod');
    const cfg = enrichFor(models.url);
    const messages = [{ role: 'user' as const, content: 'a'.repeat(40) }];
    await completeJson(t.systemDb, 'no-usage-chat', cfg.articleSummary, messages, z.object({ summary: z.string() }), { workspaceId: a.workspaceId });
    await embedMany(t.systemDb, cfg.embedding, ['b'.repeat(80)], 1, a.workspaceId);
    const chatRow = (await sql<{input_tokens:number;output_tokens:number;estimated:boolean}>`select input_tokens,output_tokens,estimated from llm_usage
      where workspace_id=${a.workspaceId} and feature='no-usage-chat'`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual(chatRow, { input_tokens: estimateChatTokens(messages), output_tokens: Math.ceil(chatContent.length / 4), estimated: true });
    const embedRow = (await sql<{input_tokens:number;output_tokens:number;estimated:boolean}>`select input_tokens,output_tokens,estimated from llm_usage
      where workspace_id=${a.workspaceId} and feature='embedding'`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual(embedRow, { input_tokens: estimateEmbeddingTokens(['b'.repeat(80)]), output_tokens: 0, estimated: true });
    const used = chatRow.input_tokens + chatRow.output_tokens + embedRow.input_tokens;
    assert.ok(used > 0);
    await planWith(a.workspaceId, { model_tokens_per_day: used });
    const chatRequests = models.requests.filter(r => r.path.endsWith('/chat/completions')).length;
    await assert.rejects(completeJson(t.systemDb, 'no-usage-chat', cfg.articleSummary, messages, z.object({ summary: z.string() }), { workspaceId: a.workspaceId }),
      (error: unknown) => error instanceof QuotaError && error.limit === 'model_tokens_per_day');
    assert.equal(models.requests.filter(r => r.path.endsWith('/chat/completions')).length, chatRequests, 'estimated usage blocks the next call');
  } finally { await models.close(); await quotas(false); }
});

test('token pre-check includes the prompt estimate before usage reaches the limit', { timeout: 30000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Estimate precheck');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 10 });
    await sql`insert into llm_usage(workspace_id,feature,model,input_tokens,output_tokens,created_at)
      values (${a.workspaceId},'synthetic','test-chat',6,0,now())`.execute(t.systemDb);
    const { completeJson } = await import('../src/enrich/complete.ts');
    const { z } = await import('zod');
    const cfg = enrichFor(models.url);
    const messages = [{ role: 'user' as const, content: 'a'.repeat(20) }]; // estimate 5; used 6 + 5 > limit 10
    await assert.rejects(completeJson(t.systemDb, 'estimate-precheck', cfg.articleSummary, messages, z.object({ summary: z.string() }), { workspaceId: a.workspaceId }),
      (error: unknown) => error instanceof QuotaError && error.limit === 'model_tokens_per_day');
    assert.equal(models.requests.length, 0, 'the call is refused before any model request');
  } finally { await models.close(); await quotas(false); }
});

test('a held newsletter digest holds its entries, and re-delivery keeps them held', { timeout: 40000 }, async () => {
  await quotas(true);
  try {
    const a = await workspace('Held digest');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { newsletters_per_day: 1 });
    const mail = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
      values ('imap','email','newsletters','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
    const now = new Date().toISOString();
    const message = (id: string, html?: string) => ({ sourcePlatform: 'email', sourceId: id, type: 'article',
      title: `Digest issue ${id}`, content: `Issue ${id} body.`, ...(html ? { contentHtml: html } : {}), published: now,
      actor: { name: 'Invented Editor', handle: 'editor@news.example.test' }, provenance: { fetchedVia: 'imap' } });
    const entry = (n: number) => `<div><b><a href="https://story${n}.example.test/a">An invented headline number ${n}</a></b><p>${'Several plain words here. '.repeat(5)}</p></div>`;
    const first = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: mail, items: [message('plain-held')] });
    assert.equal(first.accepted, 1);
    const second = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: mail,
      items: [message('digest-held', [1, 2, 3].map(n => entry(n)).join(''))] });
    assert.equal(second.overLimit, 1);
    assert.equal(second.digestEntries, 3);
    const root = (await sql<{id:string}>`select id from item where source_item_id='digest-held'`.execute(t.systemDb)).rows[0]!;
    const children = (await sql<{id:string;title:string}>`select id,title from item where source_id=${mail} and thread_root='digest-held' order by source_item_id`.execute(t.systemDb)).rows;
    assert.equal(children.length, 3);
    const excluded = async () => (await sql<{n:number}>`select count(*)::int as n from quota_exclusion
      where workspace_id=${a.workspaceId} and reason='newsletters' and item_id = any(${[root.id, ...children.map(c => c.id)]}::uuid[])`.execute(t.systemDb)).rows[0]!.n;
    assert.equal(await excluded(), 4, 'the issue and all its entries are held');
    const day = TODAY_UTC();
    const visible = await loadWindowItems(t.systemDb, a.workspaceId, day, 'UTC', { quotasOn: true });
    assert.equal(visible.some(i => children.some(c => c.id === i.id)), false);
    const built = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
      { waitMs: 0, enrichConfig: enrichFor(await deadUrl()), linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47816' });
    assert.ok(built?.editionId);
    assert.equal(built.overLimit, 3);
    const trace = (await sql<{trace:{heldBack?:Array<{itemId:string;reason:string}>}}>`select trace from edition where id=${built.editionId}`.execute(t.systemDb)).rows[0]!.trace;
    assert.deepEqual(trace.heldBack?.map(h => h.reason), ['over_newsletter_limit', 'over_newsletter_limit', 'over_newsletter_limit']);

    // Re-delivering the held issue with one new entry must leave the new entry held too.
    const again = await ingestPersonal({ appDb: t.appDb, userId: a.userId, workspaceId: a.workspaceId, sourceId: mail,
      items: [message('digest-held', [1, 2, 3, 4].map(n => entry(n)).join(''))] });
    assert.equal(again.digestEntries, 4);
    const childExcluded = (await sql<{n:number}>`select count(*)::int as n from item i join quota_exclusion q on q.item_id=i.id
      where i.source_id=${mail} and i.thread_root='digest-held' and q.workspace_id=${a.workspaceId} and q.reason='newsletters'`.execute(t.systemDb)).rows[0]!.n;
    assert.equal(childExcluded, 4, 'all four entries stay held after re-delivery');
  } finally { await quotas(false); }
});

test('re-embedding is operator maintenance: not blocked by a workspace token limit and not charged to it', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Reembed quota');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 100000 });
    const feed = await addFeed(t.systemDb, a.workspaceId, 'https://reembed-quota.example.test/feed', { personal: true, title: 'Personal' });
    await ingestSource(t.systemDb, feed, [feedItem('reembed-quota')]);
    const itemId = (await sql<{id:string}>`select id from item where source_item_id='reembed-quota'`.execute(t.systemDb)).rows[0]!.id;
    const day = TODAY_UTC();
    const base = enrichFor(models.url);
    const oldCfg = { ...base, embedding: { ...base.embedding, model: 'old-embedding' } };
    await enrichWindow(t.systemDb, a.workspaceId, day, oldCfg);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from enrichment where item_id=${itemId}
      and kind='embedding' and status='done' and model='old-embedding'`.execute(t.systemDb)).rows[0]!.n, 1);
    await planWith(a.workspaceId, { model_tokens_per_day: 0 });
    const newCfg = { ...base, embedding: { ...base.embedding, model: 'new-embedding' } };
    const job = await requestReembed(t.systemDb, a.userId, newCfg.embedding.model);
    await runReembedJob(t.systemDb, newCfg, { id: job.id });
    const done = await latestEmbeddingJob(t.systemDb);
    assert.equal(done?.status, 'done', done?.message);
    assert.doesNotMatch(done?.message ?? '', /limit/);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from enrichment where item_id=${itemId}
      and kind='embedding' and status='done' and model='new-embedding'`.execute(t.systemDb)).rows[0]!.n, 1);
    const usage = (await sql<{workspace_id:string|null}>`select workspace_id from llm_usage where model='new-embedding'`.execute(t.systemDb)).rows;
    assert.ok(usage.length > 0);
    assert.ok(usage.every(row => row.workspace_id === null), 're-embedding is not charged to a workspace');
  } finally { await models.close(); await quotas(false); }
});

test('a model-token hold from one edition day does not carry over to a later day', { timeout: 30000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Token hold later day');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 0 });
    const feed = await addFeed(t.systemDb, a.workspaceId, 'https://hold-later.example.test/feed', { personal: true, title: 'Personal' });
    await ingestSource(t.systemDb, feed, [feedItem('hold-later')]);
    const itemId = (await sql<{id:string}>`select id from item where source_item_id='hold-later'`.execute(t.systemDb)).rows[0]!.id;
    const cfg = enrichFor(models.url);
    const day = TODAY_UTC();
    assert.equal((await enrichWindow(t.systemDb, a.workspaceId, day, cfg)).find(r => r.id === itemId)?.summary, 'over_limit');
    await planWith(a.workspaceId, { model_tokens_per_day: 100000 });
    const nextDay = new Date(Date.parse(`${day}T12:00:00.000Z`) + 24 * 3600_000).toISOString();
    await sql`update item set published_at=${nextDay} where id=${itemId}`.execute(t.systemDb);
    const laterDay = nextDay.slice(0, 10);
    const later = await enrichWindow(t.systemDb, a.workspaceId, laterDay, cfg);
    const result = later.find(r => r.id === itemId);
    assert.equal(result?.summary, 'done');
    assert.equal(result?.embedding, 'done');
  } finally { await models.close(); await quotas(false); }
});
test('concurrent resubscribes of different ended feeds stop at the active-feed limit', { timeout: 30000 }, async () => {
  await quotas(true);
  try {
    const a = await workspace('Resubscribe race');
    await planWith(a.workspaceId, { active_feeds: 20, new_feeds_per_day: 99 });
    for (let i = 0; i < 5; i++) await addFeed(t.systemDb, a.workspaceId, `https://resub-race-${i}.example.test/feed`);
    const subs = (await sql<{id:string}>`select id from subscription where workspace_id=${a.workspaceId} order by id`.execute(t.systemDb)).rows;
    await sql`update subscription set ended_at=now() where workspace_id=${a.workspaceId}`.execute(t.systemDb);
    await planWith(a.workspaceId, { active_feeds: 1, new_feeds_per_day: 99 });
    const results = await Promise.all(subs.map(sub => resubscribeFeed(t.systemDb, a.workspaceId, sub.id).then(() => true, (error: unknown) => {
      assert.ok(error instanceof QuotaError, String(error));
      return false;
    })));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from subscription where workspace_id=${a.workspaceId} and ended_at is null`.execute(t.systemDb)).rows[0]!.n, 1);
  } finally { await quotas(false); }
});

test('a model-token hold created on an earlier local day expires even for the same edition day', { timeout: 40000 }, async () => {
  await quotas(true);
  const models = await modelServer();
  try {
    const a = await workspace('Token hold created earlier');
    await setSetting(t.systemDb, a.workspaceId, 'edition.timezone', 'UTC');
    await planWith(a.workspaceId, { model_tokens_per_day: 0 });
    const feed = await addFeed(t.systemDb, a.workspaceId, 'https://hold-earlier.example.test/feed', { personal: true, title: 'Personal' });
    await ingestSource(t.systemDb, feed, [feedItem('hold-earlier')]);
    const itemId = (await sql<{id:string}>`select id from item where source_item_id='hold-earlier'`.execute(t.systemDb)).rows[0]!.id;
    const day = TODAY_UTC();
    const cfg = enrichFor(models.url);
    assert.equal((await enrichWindow(t.systemDb, a.workspaceId, day, cfg)).find(r => r.id === itemId)?.summary, 'over_limit');
    // Same edition day, but the hold was created on the previous local day: it has expired.
    await sql`update quota_exclusion set created_at=created_at-interval '1 day' where item_id=${itemId}`.execute(t.systemDb);
    await planWith(a.workspaceId, { model_tokens_per_day: 100000 });
    const again = await enrichWindow(t.systemDb, a.workspaceId, day, cfg);
    assert.equal(again.find(r => r.id === itemId)?.summary, 'done');
    assert.equal(again.find(r => r.id === itemId)?.embedding, 'done');
    const built = await buildEditionForWorkspace(t.systemDb, a.workspaceId, day,
      { waitMs: 0, enrichConfig: cfg, linkSecret: 'secret', publicBaseUrl: 'http://127.0.0.1:47816' });
    assert.ok(built?.editionId);
    assert.equal(built.overLimit, undefined);
    const trace = (await sql<{trace:{heldBack?:unknown[]}}>`select trace from edition where id=${built.editionId}`.execute(t.systemDb)).rows[0]!.trace;
    assert.equal(trace.heldBack, undefined);
  } finally { await models.close(); await quotas(false); }
});

test('invalid LF_QUOTAS fails closed in both enforcement and the session UI flag', { timeout: 30000 }, async () => {
  await quotas(true);
  const reader = await signedIn(t, 'Invalid quota env', { jobsEnabled: false });
  await planWith(reader.workspaceId, { captures_per_day: 5 });
  const previous = process.env.LF_QUOTAS;
  process.env.LF_QUOTAS = 'garbage';
  try {
    assert.equal(await quotasEnabled(t.systemDb), false);
    assert.equal((await features(t.systemDb)).values.quotas, false);
    assert.equal((await reader.browser.request('/settings/usage')).status, 404);
    const today = await reader.browser.get('/today');
    assert.doesNotMatch(today, /href="\/settings\/usage"/);
  } finally {
    if (previous === undefined) delete process.env.LF_QUOTAS; else process.env.LF_QUOTAS = previous;
    await quotas(false);
  }
});
