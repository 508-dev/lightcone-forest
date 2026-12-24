import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, enrichFor, PASSWORD } from './run-fixtures.ts';
import { field } from './ui-helpers.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { zipArchive, readZip, type ZipFileInput } from '../src/archive/zip.ts';
import { importAccountExport, ExportImportError, sanitizeEditionHtml, MAX_IMPORT_ZIP_BYTES } from '../src/account/import.ts';
import { exportAccount } from '../src/account/export.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { readConfig } from '../src/config.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

type Reader = Awaited<ReturnType<typeof signedIn>>;
const ZIP_LIMITS = { maxZipBytes: MAX_IMPORT_ZIP_BYTES, maxEntries: 5000, maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 };

const SECRETS = {
  password: PASSWORD,
  tokenHash: 'token-hash-secret-value-XYZ',
  socialSecret: 'social-credential-secret-XYZ',
  socialSession: 'social-session-token-XYZ',
  mailboxSecret: 'mailbox-secret-XYZ',
  feedToken: 'feed-secret-token-XYZ',
  feedUserinfo: 'hunter2-XYZ',
  otherMarker: 'other-workspace-only-marker-XYZ',
};

async function seedExportable(db: TestDb, reader: Reader, label: string) {
  const feed = await addFeed(db.systemDb, reader.workspaceId, `https://feeds-${label}.example.test/main.xml`, {
    folder: 'News', folderOrder: 0, title: `Feed ${label}`, siteUrl: `https://site-${label}.example.test/`,
  });
  const personalPlain = await addFeed(db.systemDb, reader.workspaceId, `https://private-${label}.example.test/feed`, {
    folder: 'Private', folderOrder: 1, title: 'Personal plain feed', personal: true,
  });
  const credentialFeed = await addFeed(db.systemDb, reader.workspaceId,
    `https://secret-${label}.example.test/feed?token=${SECRETS.feedToken}&page=2`, { folder: 'Private', folderOrder: 1, title: 'Credential feed' });
  const userinfoFeed = await addFeed(db.systemDb, reader.workspaceId,
    `https://reader:${SECRETS.feedUserinfo}@userinfo-${label}.example.test/feed`, { folderOrder: 2, title: 'Userinfo feed' });

  const sharedSource = (await sql<{ id: string }>`select source_id as id from subscription where workspace_id=${reader.workspaceId} and source_id=${feed}`.execute(db.systemDb)).rows[0]!.id;
  const sharedItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, url, title, content_text, published_at)
    values (${sharedSource}, 'rss', ${`vote-${label}`}, 'article', 'https://stories.example.test/vote-story', 'Vote story', 'Story text', '2026-12-18T10:00:00Z')
    returning id`.execute(db.systemDb)).rows[0]!.id;

  // HN subscription.
  const hnSource = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope) values ('hn', 'hacker-news', 'hn:front', 'shared')
    on conflict(key) where scope='shared' do update set updated_at=now() returning id`.execute(db.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id, source_id) values (${reader.workspaceId}, ${hnSource})
    on conflict(workspace_id, source_id) do update set ended_at=null`.execute(db.systemDb);

  // Personal capture source + item, and a social post with an appearance.
  const captureSource = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('capture', 'reddit', ${`capture:reddit:${label}`}, 'personal', ${reader.workspaceId}, '{"title":"Reddit"}'::jsonb)
    returning id`.execute(db.systemDb)).rows[0]!.id;
  const captureItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, url, title, content_text, raw, owner_workspace_id)
    values (${captureSource}, 'reddit', ${`reddit-${label}`}, 'post', 'https://reddit.example.test/r/test/comments/1/a', 'Captured post',
      'Capture text', '{"capture":{"kind":"post"}}'::jsonb, ${reader.workspaceId}) returning id`.execute(db.systemDb)).rows[0]!.id;

  const credentialId = (await sql<{ id: string }>`
    insert into source_credential(id, workspace_id, user_id, network, account_id, handle, server, secret, session_tokens)
    values (gen_random_uuid(), ${reader.workspaceId}, ${reader.userId}, 'bluesky', 'did:example:reader', 'reader.example.test', 'https://pds.example.test',
      ${SECRETS.socialSecret}, ${SECRETS.socialSession}) returning id`.execute(db.systemDb)).rows[0]!.id;
  const socialSource = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('capture', 'bluesky', ${`social:${credentialId}`}, 'personal', ${reader.workspaceId}, '{}'::jsonb) returning id`.execute(db.systemDb)).rows[0]!.id;
  const socialFeed = (await sql<{ id: string }>`
    insert into social_feed(id, workspace_id, credential_id, source_id, kind, external_id, title)
    values (gen_random_uuid(), ${reader.workspaceId}, ${credentialId}, ${socialSource}, 'following', 'following', 'Following')
    returning id`.execute(db.systemDb)).rows[0]!.id;
  const socialItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, content_text, owner_workspace_id)
    values (${socialSource}, 'bluesky', ${`post-${label}`}, 'post', 'A social post', ${reader.workspaceId}) returning id`.execute(db.systemDb)).rows[0]!.id;
  await sql`insert into item_appearance(workspace_id, item_id, social_feed_id, appearance_key, position)
    values (${reader.workspaceId}, ${socialItem}, ${socialFeed}, ${`appearance-${label}`}, 0)`.execute(db.systemDb);

  // Newsletter connection + item (the secret must never leave).
  const newsletterSource = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('imap', 'email', ${`newsletters:${label}`}, 'personal', ${reader.workspaceId}, '{"title":"Newsletters"}'::jsonb) returning id`.execute(db.systemDb)).rows[0]!.id;
  const newsletterItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, title, content_text, owner_workspace_id)
    values (${newsletterSource}, 'email', ${`mail-${label}`}, 'article', 'Newsletter issue', 'Newsletter body', ${reader.workspaceId}) returning id`.execute(db.systemDb)).rows[0]!.id;
  await sql`insert into newsletter_connection(id, workspace_id, user_id, source_id, settings, secret)
    values (gen_random_uuid(), ${reader.workspaceId}, ${reader.userId}, ${newsletterSource},
      '{"host":"mail.example.test","port":993,"user":"reader@example.test","folder":"INBOX","markSeen":true}'::jsonb, ${SECRETS.mailboxSecret})`.execute(db.systemDb);

  await sql`insert into api_token(user_id, workspace_id, name, scopes, token_hash)
    values (${reader.userId}, ${reader.workspaceId}, 'Synthetic device', array['ingest']::text[], ${`${SECRETS.tokenHash}:${label}`})`.execute(db.systemDb);

  await sql`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${reader.workspaceId}, 'daily', '2026-12-18', 'Synthetic edition', '<p>Edition body</p>', '{"stories":[]}'::jsonb)`.execute(db.systemDb);

  await sql`insert into interest(workspace_id, user_id, text, note, direction, weight, examples, origin, status)
    values (${reader.workspaceId}, ${reader.userId}, 'Synthetic export interest', 'A note', 'more', 2.5,
      '[{"title":"Private example title XYZ","private":true},{"title":"Public example title","private":false}]'::jsonb, 'clicks', 'accepted')`.execute(db.systemDb);
  await sql`insert into interest(workspace_id, user_id, text, direction, weight, examples, origin, status)
    values (${reader.workspaceId}, ${reader.userId}, 'Retired export interest', 'less', 1.2, '[]'::jsonb, 'manual', 'retired')`.execute(db.systemDb);
  await sql`insert into text_mute(workspace_id, text) values (${reader.workspaceId}, 'Muted export topic')`.execute(db.systemDb);

  await sql`insert into preference_event(workspace_id, user_id, kind, item_id, origin)
    values (${reader.workspaceId}, ${reader.userId}, 'like_story', ${sharedItem}, 'edition')`.execute(db.systemDb);
  await sql`insert into preference_event(workspace_id, user_id, kind, theme_text, origin)
    values (${reader.workspaceId}, ${reader.userId}, 'less_theme', 'A theme to see less of', 'left_out')`.execute(db.systemDb);
  await sql`insert into preference_event(workspace_id, user_id, kind, theme_text, topic_embedding, embedding_model)
    values (${reader.workspaceId}, ${reader.userId}, 'like_topic', 'A liked topic', '{0.6,0.8}'::real[], 'fixture-embed')`.execute(db.systemDb);
  await sql`insert into preference_event(workspace_id, user_id, kind, theme_text, topic_embedding, embedding_model)
    values (${reader.workspaceId}, ${reader.userId}, 'mute_topic', 'Muted export topic', '{0.2,0.4}'::real[], 'fixture-embed')`.execute(db.systemDb);

  await sql`insert into workspace_setting(workspace_id, key, value)
    values (${reader.workspaceId}, 'edition.word_budget', '2345'::jsonb),
      (${reader.workspaceId}, 'edition.style', '"bullets"'::jsonb)
    on conflict (workspace_id, key) do update set value=excluded.value`.execute(db.systemDb);
  await sql`insert into setting_change(workspace_id, user_id, key, old_value, new_value)
    values (${reader.workspaceId}, ${reader.userId}, 'edition.word_budget', '3000'::jsonb, '2345'::jsonb)`.execute(db.systemDb);
  await sql`insert into edition_schedule(workspace_id, enabled, local_time, last_day, updated_by)
    values (${reader.workspaceId}, true, '06:30', '2026-12-18', ${reader.userId})
    on conflict (workspace_id) do update set enabled=true, local_time='06:30'`.execute(db.systemDb);
  await sql`insert into llm_usage(workspace_id, feature, model, input_tokens, output_tokens)
    values (${reader.workspaceId}, 'synthetic', 'fixture-chat', 12, 4)`.execute(db.systemDb);
  return { sharedItem, captureItem, socialItem, newsletterItem, credentialFeed, personalPlain, userinfoFeed };
}

async function collect(entries: ZipFileInput[]): Promise<Buffer> {
  async function* generate() { for (const entry of entries) yield entry; }
  const chunks: Buffer[] = [];
  for await (const chunk of zipArchive(generate())) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const fileText = (files: Map<string, Buffer>, name: string) => files.get(name)!.toString('utf8');
const zipText = (files: Map<string, Buffer>) => [...files.entries()].map(([name, data]) => `${name}\n${data.toString('utf8')}`).join('\n');

test('export streams a complete zip with every file and no credential or other workspace', async () => {
  const reader = await signedIn(t, 'Export reader', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
  await seedExportable(t, reader, 'reader');
  const other = await signedIn(t, 'Other export reader', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${other.userId}`.execute(t.systemDb);
  await sql`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${other.workspaceId}, 'daily', '2026-12-18', ${SECRETS.otherMarker}, '<p>Other</p>', '{}'::jsonb)`.execute(t.systemDb);
  await sql`insert into interest(workspace_id, user_id, text, direction, weight, examples, origin, status)
    values (${other.workspaceId}, ${other.userId}, ${SECRETS.otherMarker}, 'more', 1, '[]'::jsonb, 'manual', 'accepted')`.execute(t.systemDb);

  const response = await reader.browser.request(`/settings/export?workspace=${other.workspaceId}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/zip/);
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="lightcone-forest-export-\d{4}-\d{2}-\d{2}\.zip"$/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const zip = Buffer.from(await response.arrayBuffer());
  const files = readZip(zip, ZIP_LIMITS);
  const names = [...files.keys()].sort();
  for (const required of ['manifest.json', 'filter.json', 'subscriptions.opml', 'votes.json', 'interests.json', 'captures.json',
    'newsletters.json', 'social.json', 'settings.json', 'schedules.json', 'sources.json', 'usage.json', 'billing.json',
    'consent.json', 'editions/daily-2026-12-18.html', 'editions/daily-2026-12-18.json']) {
    assert.ok(names.includes(required), `missing ${required}`);
  }
  assert.ok(names.every(name => !name.startsWith('editions/') || /\.(html|json)$/.test(name)));

  const manifest = JSON.parse(fileText(files, 'manifest.json'));
  assert.equal(manifest.format, 'lightcone-forest-export');
  assert.equal(manifest.version, 1);
  assert.ok(!Number.isNaN(Date.parse(manifest.exportedAt)));
  assert.equal(manifest.workspace.name, 'Export reader');

  const filter = JSON.parse(fileText(files, 'filter.json'));
  assert.equal(filter.format, 'lightcone-forest-filter');
  assert.deepEqual(filter.interests.map((i: { text: string }) => i.text), ['Synthetic export interest']);
  assert.deepEqual(filter.interests[0].examples, ['Private example title XYZ', 'Public example title']);
  assert.deepEqual(filter.mutes, [{ text: 'Muted export topic' }]);
  assert.equal(filter.edition.wordBudget, 2345);

  const opml = fileText(files, 'subscriptions.opml');
  assert.match(opml, /lfPersonal="true"/);
  assert.match(opml, new RegExp(`https://secret-reader\\.example\\.test/feed\\?page=2`));
  assert.match(opml, /https:\/\/private-reader\.example\.test\/feed/);
  assert.doesNotMatch(opml, new RegExp(`${SECRETS.feedToken}|${SECRETS.feedUserinfo}|reader:hunter2`));

  const votes = JSON.parse(fileText(files, 'votes.json')).votes as Array<Record<string, any>>;
  const kinds = votes.map(vote => vote.kind).sort();
  assert.deepEqual(kinds, ['less_theme', 'like_story', 'like_topic', 'mute_topic']);
  const storyVote = votes.find(vote => vote.kind === 'like_story')!;
  assert.equal(storyVote.item.canonicalUrl, 'https://stories.example.test/vote-story');
  assert.equal(storyVote.item.title, 'Vote story');
  const topicVote = votes.find(vote => vote.kind === 'like_topic')!;
  assert.deepEqual(topicVote.topicEmbedding, [0.6, 0.8]);
  assert.equal(topicVote.embeddingModel, 'fixture-embed');

  const interests = JSON.parse(fileText(files, 'interests.json'));
  assert.ok(interests.interests.some((i: { text: string; status: string }) => i.text === 'Retired export interest' && i.status === 'retired'));
  assert.ok(interests.interests.every((i: Record<string, unknown>) => !('user_id' in i) && !('workspace_id' in i)));
  assert.ok(interests.textMutes.some((m: { text: string }) => m.text === 'Muted export topic'));

  const captures = JSON.parse(fileText(files, 'captures.json'));
  assert.ok(captures.items.some((item: { title: string }) => item.title === 'Captured post'));
  assert.ok(captures.items.some((item: { title?: string; contentText?: string }) => item.contentText === 'A social post'));
  assert.ok(captures.appearances.length >= 1);

  const newsletters = JSON.parse(fileText(files, 'newsletters.json'));
  assert.equal(newsletters.connection.settings.host, 'mail.example.test');
  assert.ok(newsletters.items.some((item: { title: string }) => item.title === 'Newsletter issue'));

  const social = JSON.parse(fileText(files, 'social.json'));
  assert.equal(social.accounts[0].handle, 'reader.example.test');
  assert.equal(social.feeds[0].title, 'Following');
  assert.equal(social.accounts[0].secret, undefined);
  assert.equal(social.accounts[0].sessionTokens, undefined);

  const settings = JSON.parse(fileText(files, 'settings.json'));
  assert.equal(settings.settings['edition.word_budget'], 2345);
  assert.ok(settings.history.length >= 1);
  assert.ok(settings.history.every((h: Record<string, unknown>) => !('user_id' in h)));
  const schedules = JSON.parse(fileText(files, 'schedules.json'));
  assert.equal(schedules.schedule.enabled, true);
  assert.equal(schedules.schedule.localTime, '06:30');
  const sources = JSON.parse(fileText(files, 'sources.json'));
  assert.ok(sources.subscriptions.some((s: { kind: string }) => s.kind === 'hn'));
  assert.ok(sources.subscriptions.some((s: { kind: string; scope: string; url?: string }) => s.kind === 'rss' && s.scope === 'personal' && s.url === 'https://private-reader.example.test/feed'));
  const usage = JSON.parse(fileText(files, 'usage.json'));
  assert.equal(usage.usage[0].inputTokens, 12);
  const billing = JSON.parse(fileText(files, 'billing.json'));
  assert.equal(billing.billing.state, 'not_subscribed');
  assert.equal(billing.billing.plan, 'default');

  assert.match(fileText(files, 'editions/daily-2026-12-18.html'), /<p>Edition body<\/p>/);
  const edition = JSON.parse(fileText(files, 'editions/daily-2026-12-18.json'));
  assert.equal(edition.title, 'Synthetic edition');
  assert.equal(edition.kind, 'daily');

  const allText = zipText(files);
  const passwordHash = (await sql<{ password_hash: string }>`select password_hash from login_identity where user_id=${reader.userId}`.execute(t.systemDb)).rows[0]!.password_hash;
  const sessionToken = reader.browser.cookies.get('lf_session')!;
  for (const secret of [passwordHash, sessionToken, SECRETS.password, SECRETS.tokenHash, SECRETS.socialSecret,
    SECRETS.socialSession, SECRETS.mailboxSecret, SECRETS.feedToken, SECRETS.feedUserinfo, SECRETS.otherMarker]) {
    assert.ok(!allText.includes(secret), `export leaked a secret or another workspace value`);
  }
  assert.doesNotMatch(allText, /password_hash|token_hash|session_tokens|"secret"/);
});

test('a member of one workspace cannot export another workspace', async () => {
  const a = await signedIn(t, 'Isolation A', { jobsEnabled: false });
  const b = await signedIn(t, 'Isolation B', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id in (${a.userId}, ${b.userId})`.execute(t.systemDb);
  await sql`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${a.workspaceId}, 'daily', '2026-12-18', 'MARKER-A-ONLY', '<p>A</p>', '{}'::jsonb),
      (${b.workspaceId}, 'daily', '2026-12-18', 'MARKER-B-ONLY', '<p>B</p>', '{}'::jsonb)`.execute(t.systemDb);
  const filesA = readZip(Buffer.from(await (await a.browser.request(`/settings/export?workspace=${b.workspaceId}`)).arrayBuffer()), ZIP_LIMITS);
  const textA = zipText(filesA);
  assert.match(textA, /MARKER-A-ONLY/); assert.doesNotMatch(textA, /MARKER-B-ONLY/);
  const filesB = readZip(Buffer.from(await (await b.browser.request(`/settings/export?workspace=${a.workspaceId}`)).arrayBuffer()), ZIP_LIMITS);
  const textB = zipText(filesB);
  assert.match(textB, /MARKER-B-ONLY/); assert.doesNotMatch(textB, /MARKER-A-ONLY/);
});

test('the admin can import an export from Settings -> Instance', async () => {
  const origin = await signedIn(t, 'Admin import origin', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${origin.userId}`.execute(t.systemDb);
  await seedExportable(t, origin, 'admin-import-origin');
  const zip = Buffer.from(await (await origin.browser.request('/settings/export')).arrayBuffer());

  const admin = await signedIn(t, 'Admin import target', { jobsEnabled: false });
  await sql`update app_user set is_admin=true where id=${admin.userId}`.execute(t.systemDb);
  const page = await admin.browser.get('/settings/instance');
  assert.match(page, /Import an export/);
  assert.match(page, /action="\/settings\/instance\/import"/);
  const csrf = field(page, 'csrf');
  const form = new FormData();
  form.set('csrf', csrf);
  form.set('export', new File([zip], 'reader-export.zip', { type: 'application/zip' }));
  const response = await admin.browser.request('/settings/instance/import', { method: 'POST', headers: { origin: admin.browser.origin }, body: form });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/settings/instance');
  assert.match(await admin.browser.get('/settings/instance'), /Import complete/);
  const imported = await sql<{ text: string; status: string }>`select text,status from interest where workspace_id=${admin.workspaceId} order by text`.execute(t.systemDb);
  assert.ok(imported.rows.some(row => row.text === 'Synthetic export interest' && row.status === 'accepted'));
  const votes = await sql<{ n: string }>`select count(*)::text as n from preference_event where workspace_id=${admin.workspaceId}`.execute(t.systemDb);
  assert.equal(Number(votes.rows[0]!.n), 3, 'story, theme and topic votes restored (topic mute comes through the filter)');
});

test('import into a fresh scratch database restores filter, sources, votes and editions, and a pipeline build runs', async () => {
  const origin = await setupTestDb();
  const target = await setupTestDb();
  const dir = await mkdtemp(join(tmpdir(), 'lf-export-import-'));
  try {
    const reader = await signedIn(origin, 'Origin export', { jobsEnabled: false });
    await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(origin.systemDb);
    await seedExportable(origin, reader, 'origin');

    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const envOrigin = { ...process.env, LF_DB_NAME: origin.name };
    // CLI export to stdout is a binary zip.
    const exported = await promisify(execFile)(process.execPath, [cli, 'account', 'export', reader.email], {
      env: envOrigin, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
    });
    const zip = Buffer.from(exported.stdout as Buffer);
    const zipPath = join(dir, 'export.zip');
    await writeFile(zipPath, zip);
    const files = readZip(zip, ZIP_LIMITS);
    assert.ok(files.has('manifest.json'));

    const imported = await signedIn(target, 'Target import', { jobsEnabled: false });
    await sql`update app_user set is_admin=false where id=${imported.userId}`.execute(target.systemDb);
    const envTarget = { ...process.env, LF_DB_NAME: target.name };
    const output = (await promisify(execFile)(process.execPath, [cli, 'account', 'import', zipPath, '--email', imported.email], { env: envTarget })).stdout;
    const summary = JSON.parse(output);
    assert.equal(summary.restored.filterInterests, 1);
    assert.equal(summary.restored.filterMutes, 1);
    assert.ok(summary.restored.feeds >= 4);
    assert.equal(summary.restored.votes, 3);
    assert.ok(summary.restored.editions >= 1);
    assert.ok(summary.restored.recreatedItems >= 1);

    // Filter: accepted interest, text mute and portable settings.
    const interests = (await sql<{ text: string; status: string; origin: string; examples: unknown }>`
      select text,status,origin,examples from interest where workspace_id=${imported.workspaceId}`.execute(target.systemDb)).rows;
    assert.ok(interests.some(row => row.text === 'Synthetic export interest' && row.status === 'accepted' && row.origin === 'imported'));
    assert.deepEqual((await sql<{ text: string }>`select text from text_mute where workspace_id=${imported.workspaceId} and retired_at is null`.execute(target.systemDb)).rows.map(row => row.text), ['Muted export topic']);

    // Sources and subscriptions, with credentials stripped.
    const subs = (await sql<{ kind: string; scope: string; url: string | null; folder: string | null }>`
      select s.kind, s.scope, s.config->>'url' as url, sub.folder
      from subscription sub join source s on s.id=sub.source_id
      where sub.workspace_id=${imported.workspaceId} and sub.ended_at is null order by s.kind, sub.folder nulls last, s.id
    `.execute(target.systemDb)).rows;
    assert.ok(subs.some(row => row.kind === 'hn'));
    assert.ok(subs.some(row => row.kind === 'rss' && row.scope === 'personal' && row.url === 'https://private-origin.example.test/feed' && row.folder === 'Private'));
    const credentialUrl = subs.find(row => row.kind === 'rss' && row.url?.includes('secret-origin.example.test'))!.url!;
    assert.equal(credentialUrl, 'https://secret-origin.example.test/feed?page=2');
    assert.ok(!subs.some(row => row.url?.includes(SECRETS.feedToken) || row.url?.includes(SECRETS.feedUserinfo)));
    assert.ok(subs.some(row => row.kind === 'rss' && row.scope === 'shared' && row.url === 'https://feeds-origin.example.test/main.xml'));

    // Votes: story vote matched/recreated, theme and topic votes restored.
    const votes = (await sql<{ kind: string; item_id: string | null; url: string | null; theme_text: string | null; embedding_model: string | null }>`
      select p.kind, p.item_id, i.url, p.theme_text, p.embedding_model
      from preference_event p left join item i on i.id=p.item_id
      where p.workspace_id=${imported.workspaceId} order by p.kind
    `.execute(target.systemDb)).rows;
    assert.deepEqual(votes.map(v => v.kind).sort(), ['less_theme', 'like_story', 'like_topic']);
    const storyVote = votes.find(v => v.kind === 'like_story')!;
    assert.ok(storyVote.item_id); assert.equal(storyVote.url, 'https://stories.example.test/vote-story');
    assert.equal(votes.find(v => v.kind === 'less_theme')!.theme_text, 'A theme to see less of');
    assert.equal(votes.find(v => v.kind === 'like_topic')!.embedding_model, 'fixture-embed');
    // Re-importing the same archive does not duplicate votes.
    const again = JSON.parse((await promisify(execFile)(process.execPath, [cli, 'account', 'import', zipPath, '--email', imported.email], { env: envTarget })).stdout);
    assert.equal(again.restored.votes, 0);
    assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from preference_event where workspace_id=${imported.workspaceId}`.execute(target.systemDb)).rows[0]!.n), 3);

    // Settings, schedule and editions came along.
    assert.equal((await sql<{ value: unknown }>`select value from workspace_setting where workspace_id=${imported.workspaceId} and key='edition.word_budget'`.execute(target.systemDb)).rows[0]!.value, 2345);
    assert.deepEqual((await sql<{ enabled: boolean; local_time: string }>`select enabled,local_time from edition_schedule where workspace_id=${imported.workspaceId}`.execute(target.systemDb)).rows[0], { enabled: true, local_time: '06:30' });
    const editions = (await sql<{ title: string; html: string; trace: unknown }>`select title, html, trace from edition where workspace_id=${imported.workspaceId}`.execute(target.systemDb)).rows;
    assert.equal(editions.length, 1); assert.equal(editions[0]!.title, 'Synthetic edition'); assert.match(editions[0]!.html, /Edition body/);

    // A pipeline build runs in the imported workspace.
    const build = await promisify(execFile)(process.execPath, [cli, 'edition', 'build', '--day', '2026-12-18', '--workspace', imported.slug], { env: envTarget });
    assert.doesNotThrow(() => JSON.parse(build.stdout));
    const jobs = await startJobs(target.systemPool, target.systemDb,
      pipelineHandlers(target.systemDb, readConfig(), { enrich: enrichFor('http://127.0.0.1:1/v1') }));
    try {
      const run = await requestRun(target.systemDb, imported.workspaceId, imported.userId, '2026-12-18', ['build']);
      let status = run.status;
      for (let i = 0; i < 200 && ['queued', 'running', 'cancelling'].includes(status); i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        status = (await sql<{ status: string }>`select status from pipeline_run where id=${run.id}`.execute(target.systemDb)).rows[0]!.status;
      }
      assert.equal(status, 'done');
    } finally { await jobs.stop(); }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await teardownTestDb(origin);
    await teardownTestDb(target);
  }
});

test('malformed, oversized, traversal and unknown-version zips are rejected with plain messages', async () => {
  const target = await signedIn(t, 'Reject import target', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${target.userId}`.execute(t.systemDb);
  const config = enrichFor('http://127.0.0.1:1/v1');
  const attempt = (zip: Buffer) => importAccountExport(t.systemDb, target.workspaceId, target.userId, zip, config);

  await assert.rejects(attempt(Buffer.from('not a zip at all')), error => error instanceof ExportImportError && /not a valid export archive/.test(error.message));
  await assert.rejects(attempt(Buffer.alloc(MAX_IMPORT_ZIP_BYTES + 1)), error => error instanceof ExportImportError && /too large/.test(error.message));
  const traversal = await collect([{ name: '../evil.txt', data: 'x' }]);
  await assert.rejects(attempt(traversal), error => error instanceof ExportImportError && /unsafe file path/.test(error.message));
  const oversizedEntry = await collect([{ name: 'big.bin', data: Buffer.alloc(33 * 1024 * 1024) }]);
  await assert.rejects(attempt(oversizedEntry), error => error instanceof ExportImportError && /too large/.test(error.message));
  const unknownVersion = await collect([{
    name: 'manifest.json',
    data: JSON.stringify({ format: 'lightcone-forest-export', version: 2, exportedAt: new Date().toISOString() }),
  }]);
  await assert.rejects(attempt(unknownVersion), error => error instanceof ExportImportError && /format or version is not supported/.test(error.message));
  const unknownFile = await collect([{ name: 'README.txt', data: 'hello' }]);
  await assert.rejects(attempt(unknownFile), error => error instanceof ExportImportError && /unknown file/.test(error.message));
  // Nothing was imported or changed.
  assert.equal((await sql<{ n: string }>`select count(*)::text as n from interest where workspace_id=${target.workspaceId}`.execute(t.systemDb)).rows[0]!.n, '0');
  assert.equal((await sql<{ n: string }>`select count(*)::text as n from preference_event where workspace_id=${target.workspaceId}`.execute(t.systemDb)).rows[0]!.n, '0');

  // Imported edition HTML is sanitised to inert renderer tags.
  const clean = sanitizeEditionHtml('<h2 id="story-ok" onclick="evil()">Title</h2><script>alert(1)</script><p><a href="javascript:evil()">bad</a> <a href="https://example.test/a" class="vote">good</a></p>');
  assert.equal(clean, '<h2 id="story-ok">Title</h2><p><a>bad</a> <a href="https://example.test/a" class="vote" rel="noopener noreferrer">good</a></p>');
});
