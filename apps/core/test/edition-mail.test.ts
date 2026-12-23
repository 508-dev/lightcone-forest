// Editions by email (#22): opt-in, scheduled sends, at-most-once, unsubscribe, no tracking, limits.
// Invented data only. Mail goes only to the loopback fake SMTP server.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { createHmac } from 'node:crypto';
import { Client } from 'pg';
import {
  createWorkspaceUser, itemIdBySourceItemId, setupTestDb, teardownTestDb, type TestDb,
} from './helpers.ts';
import { FakeSmtp } from './fake-smtp.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { ingestShared } from '../src/ingest.ts';
import { insertEnrichment } from '../src/enrich/db.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { setSetting } from '../src/edition/settings.ts';
import { readConfig } from '../src/config.ts';
import { readEnrichConfig, type EnrichConfig } from '../src/enrich/config.ts';
import { resolveMailSettings, saveMailSettings } from '../src/mail/settings.ts';
import { MailRateLimitError, mailErrorInfo, queueMail, runMailJob } from '../src/mail/send.ts';
import { EDITION_DEFERRED_TASK, EDITION_MAIL_SKIPPED_CODE, enqueueEditionMail, runDeferredEditionMail } from '../src/mail/edition.ts';
import { EDITION_EMAIL_MAX_ENCODED_BYTES, encodedHtmlBytes, formatEditionDateline, renderEditionEmail } from '../src/mail/edition-render.ts';
import { createEditionMailToken, verifyEditionMailToken } from '../src/mail/edition-tokens.ts';
import { editionMailRecipients } from '../src/mail/edition-state.ts';
import { createLinkToken, verifyLinkToken } from '../src/links.ts';
import { pipelineHandlers, shouldQueueEditionMail } from '../src/pipeline/steps.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { Browser, field } from './ui-helpers.ts';
import { seedDemoDatabase, DEMO_DEFAULT_TODAY } from '../src/demo/seed.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { PASSWORD } from './run-fixtures.ts';
import type { EditionRenderInput, LeadStory, BriefStory } from '../src/edition/render.ts';
import type { Run } from '../src/pipeline/runs.ts';

const DAY = '2026-12-20';
const TEST_BASE = 'https://forest.example.test';
const TEST_SECRET = 'synthetic-edition-mail-secret';
const ENV_KEYS = [
  'LF_SMTP_HOST', 'LF_SMTP_PORT', 'LF_SMTP_SECURITY', 'LF_SMTP_USERNAME', 'LF_SMTP_PASSWORD',
  'LF_SMTP_FROM', 'LF_SMTP_FROM_NAME', 'LF_SMTP_REPLY_TO', 'LF_SMTP_ALLOW_SELF_SIGNED',
  'LF_MAIL_GLOBAL_HOURLY_LIMIT', 'LF_MAIL_EDITION_HOURLY_LIMIT', 'LF_MAIL_EDITION_MAX_AGE_HOURS', 'LF_PUBLIC_BASE_URL',
  'LF_LINK_SECRET', 'LF_SECRETS_KEY', 'LF_EDITION_MAIL',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

let t: TestDb;
let smtp: FakeSmtp;
let ws: { workspaceId: string; userId: string; slug: string; handle: string };
let ownerEmail: string;
let ownerSessionToken: string;
let editionId: string;
let sourceId: string;
let app: ReturnType<typeof createApp>;
let ownerBrowser: Browser;
let seq = 0;

const testEnrichConfig: EnrichConfig = {
  articleSummary: { baseUrl: 'http://127.0.0.1:1', model: 'test-chat' },
  discussionSummary: { baseUrl: 'http://127.0.0.1:1', model: 'test-chat' },
  embedding: { baseUrl: 'http://127.0.0.1:1', model: 'test-embed' },
  discussionMaxChars: 40000, discussionMaxReplies: 2, discussionCommentTruncate: 600,
  articleSummaryMaxInput: 30000, embeddingBatchSize: 32, waybackFallback: false,
};

function resetSmtp(): void {
  smtp.messages.length = 0;
  smtp.authAttempts.length = 0;
  smtp.commands.length = 0;
  smtp.connections = 0;
  smtp.rcptReplies = [];
  smtp.dataReplies = [];
  smtp.mailReplies = [];
  smtp.bodyReplies = [];
}

async function configureMail(overrides: Record<string, unknown> = {}): Promise<void> {
  await saveMailSettings(t.systemDb, {
    host: '127.0.0.1', port: String(smtp.port), security: 'none', username: '', password: '',
    fromAddress: 'noreply@forest.example.test', fromName: 'Lightcone Forest', replyTo: '',
    allowSelfSigned: false, globalHourlyLimit: '100', editionHourlyLimit: '1000', editionMaxAgeHours: '12', ...overrides,
  }, null, {});
}

async function setOwnerEnabled(enabled: boolean): Promise<void> {
  await sql`update login_identity set edition_mail_enabled = ${enabled},
    edition_mail_error_code = null, edition_mail_error_at = null where user_id = ${ws.userId}`.execute(t.systemDb);
}

async function addMember(workspaceId: string, email: string, opts: { verified?: boolean; enabled?: boolean } = {}): Promise<string> {
  const handle = `member-${++seq}`;
  const user = (await sql<{ id: string }>`
    insert into app_user(workspace_id, handle, is_admin) values (${workspaceId}, ${handle}, false) returning id
  `.execute(t.systemDb)).rows[0]!;
  await sql`insert into membership(workspace_id, user_id, role) values (${workspaceId}, ${user.id}, 'member')`.execute(t.systemDb);
  await sql`insert into login_identity(user_id, email, normalized_email, email_verified_at, edition_mail_enabled)
    values (${user.id}, ${email}, ${email.toLowerCase()},
      ${opts.verified === false ? null : new Date()}::timestamptz, ${opts.enabled === true})`.execute(t.systemDb);
  return user.id;
}

async function makeAccount(name: string) {
  const created = await createWorkspaceUser(t.systemDb, `${name} ${++seq}`, 'reader');
  const email = `edition-${++seq}@example.test`;
  const invite = await withSystem(t.systemDb, db => inviteUser(db, created.slug, email));
  const result = await createLoginAuth(t.systemDb).finishSetup(invite, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  return { ...created, email, sessionToken: result.token };
}

async function waitUntil<T>(load: () => Promise<T>, done: (value: T) => boolean, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await load();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

async function adminSql(...statements: string[]): Promise<void> {
  const client = new Client({
    host: t.config.host, port: t.config.port, user: t.config.admin.user,
    password: t.config.admin.password, database: t.config.database,
  });
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

function encodedHtmlWirePart(raw: string): string {
  const boundary = /boundary="?([^";\r\n]+)"?/i.exec(raw)?.[1];
  assert.ok(boundary, 'multipart boundary');
  for (const part of raw.split(`--${boundary}`)) {
    const cleaned = part.replace(/^\r?\n/, '');
    const split = /\r?\n\r?\n/.exec(cleaned);
    if (!split) continue;
    const head = cleaned.slice(0, split.index);
    if (/content-type:\s*text\/html/i.test(head)) {
      return cleaned.slice(split.index + split[0].length).replace(/\r?\n$/, '');
    }
  }
  throw new Error('no HTML part on the wire');
}

function testConfig() {
  return { ...readConfig(), db: t.config, publicBaseUrl: TEST_BASE, linkSecret: TEST_SECRET };
}

async function runBuildDirect(origin: 'schedule' | 'manual', opts: { workspaceId?: string; userId?: string; day?: string } = {}) {
  const workspaceId = opts.workspaceId ?? ws.workspaceId;
  const userId = opts.userId ?? ws.userId;
  const day = opts.day ?? DAY;
  const run: Run = {
    id: 'direct-run', workspace_id: workspaceId, user_id: userId, day, requested_steps: ['build'],
    refresh_hn: false, origin, status: 'running', created_at: new Date(), started_at: new Date(), finished_at: null,
  };
  const handler = pipelineHandlers(t.systemDb, testConfig(), { enrich: testEnrichConfig }).build!;
  return handler({ run, signal: new AbortController().signal, check: async () => {}, progress: async () => {} });
}

async function runScheduledBuildReal(): Promise<string> {
  const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, DAY, ['build'], false, { origin: 'schedule' });
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, testConfig(), { enrich: testEnrichConfig }), true, testEnrichConfig, { pollIntervalMs: 20 });
  try {
    await waitUntil(async () => (await sql<{ status: string }>`select status from pipeline_run where id = ${run.id}`.execute(t.systemDb)).rows[0]?.status,
      status => status === 'done' || status === 'failed' || status === 'cancelled');
    await waitUntil(async () => Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition' and status = 'sent'`.execute(t.systemDb)).rows[0]!.n),
      n => n >= 1, 10_000);
  } finally {
    await jobs.stop();
  }
  return run.id;
}

async function deliverOwnerEditionMail(): Promise<{ id: string; payload: Record<string, unknown> }> {
  await setOwnerEnabled(true);
  const queued = await queueMail(t.systemDb, { kind: 'edition', userId: ws.userId, editionId });
  const payload = { kind: 'edition', sendId: queued.id, userId: ws.userId, editionId };
  await runMailJob(t.systemDb, payload, { attempt: 1, maxAttempts: 8 });
  return { id: queued.id, payload };
}

function feedbackPathFrom(href: string): string {
  const url = new URL(href);
  assert.equal(url.origin, TEST_BASE);
  return url.pathname;
}

before(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  process.env.LF_PUBLIC_BASE_URL = TEST_BASE;
  process.env.LF_LINK_SECRET = TEST_SECRET;
  t = await setupTestDb();
  smtp = new FakeSmtp();
  await smtp.listen();

  app = createApp({ config: testConfig(), appDb: t.appDb, systemDb: t.systemDb }, {}, {}, { expectsJobs: false });
  ws = await createWorkspaceUser(t.systemDb, 'Edition Mail Desk', 'reader');
  ownerEmail = `${ws.slug}@example.test`;
  const invite = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, ownerEmail));
  const result = await createLoginAuth(t.systemDb).finishSetup(invite, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  ownerSessionToken = result.token;
  ownerBrowser = new Browser(app, TEST_BASE);
  ownerBrowser.cookies.set('__Host-lf_session', ownerSessionToken);

  const source = await withSystem(t.systemDb, db =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:front' }));
  sourceId = source.id;
  await withSystem(t.systemDb, db => admin.subscribe(db, ws.slug, 'hn:front'));
  await setSetting(t.systemDb, ws.workspaceId, 'edition.max_leads', 1);
  await setSetting(t.systemDb, ws.workspaceId, 'edition.min_leads', 1);

  const stories = Array.from({ length: 4 }, (_, i) => ({
    sourcePlatform: 'hacker-news',
    sourceId: `edition-mail-${i}`,
    type: 'article',
    title: `Edition mail story ${i}`,
    url: `https://source-${i}.example.test/story`,
    engagement: { points: 100 - i * 10, comments: 0, asOf: '2026-12-21T00:00:00.000Z' },
  }));
  await ingestShared({
    systemDb: t.systemDb, sourceId, sourcePlatform: 'hacker-news', items: stories,
    listings: [{ key: `hn:front:${DAY}`, entries: stories.map((item, i) => ({ sourceId: item.sourceId, rank: i + 1 })) }],
  });
  for (let i = 0; i < stories.length; i++) {
    const itemId = await itemIdBySourceItemId(t.systemDb, stories[i]!.sourceId);
    const vector = Array.from({ length: 8 }, (_, j) => (j === i ? 1 : 0));
    for (const enrichment of [
      { kind: 'article_text', model: 'readability', output: { text: 'body text' } },
      { kind: 'article_summary', model: 'test-chat', output: {
        summary: `Summary for story ${i}.`, key_points: [`Point for story ${i}.`], one_line: `One line for story ${i}.`,
      } },
      { kind: 'embedding', model: 'test-embed', output: { embedding: vector } },
    ]) {
      await withSystem(t.systemDb, db => insertEnrichment(db, {
        itemId, kind: enrichment.kind, inputHash: `mail-${i}-${enrichment.kind}`, promptVersion: 'v1',
        model: enrichment.model, status: 'done', output: enrichment.output, error: null,
      }));
    }
  }
  const built = await withSystem(t.systemDb, db => buildEditionForWorkspace(db, ws.workspaceId, DAY, {
    waitMs: 0, linkSecret: TEST_SECRET, publicBaseUrl: TEST_BASE, enrichConfig: testEnrichConfig,
  }));
  assert.ok(built?.editionId, 'fixture edition built');
  editionId = built.editionId!;
});

after(async () => {
  if (smtp) await smtp.close();
  if (t) await teardownTestDb(t);
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

beforeEach(async () => {
  resetSmtp();
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from graphile_worker._private_jobs`.execute(t.systemDb);
  await sql`delete from preference_event where workspace_id = ${ws.workspaceId}`.execute(t.systemDb);
  await sql`delete from error_event`.execute(t.systemDb);
  await sql`delete from instance_setting where key in ('feature.edition_mail', 'mail.smtp')`.execute(t.systemDb);
  await sql`delete from app_user where workspace_id = ${ws.workspaceId} and id <> ${ws.userId}`.execute(t.systemDb);
  await sql`update app_user set is_admin = false where id = ${ws.userId}`.execute(t.systemDb);
  await sql`update login_identity set edition_mail_enabled = false, edition_mail_error_code = null,
    edition_mail_error_at = null, email_verified_at = now(), disabled_at = null where user_id = ${ws.userId}`.execute(t.systemDb);
  await configureMail();
});

test('scheduled build emails the opted-in reader once with HTML, plain text, headers and content', { timeout: 60000 }, async () => {
  // Turn the setting on through the UI, as a reader would.
  const settingsPage = await ownerBrowser.get('/settings/delivery');
  const csrf = field(settingsPage, 'csrf');
  assert.match(settingsPage, /id="edition-mail"/);
  const saved = await ownerBrowser.post('/settings/delivery/email', { enabled: '1' }, csrf);
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.get('location'), '/settings/delivery#edition-mail');
  const flag = (await sql<{ edition_mail_enabled: boolean }>`select edition_mail_enabled from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(flag.edition_mail_enabled, true);

  await runScheduledBuildReal();
  assert.equal(smtp.messages.length, 1);
  const mail = smtp.messages[0]!;
  assert.deepEqual(mail.rcptTo, [ownerEmail]);
  assert.ok(mail.html.length > 100);
  assert.ok(mail.text.length > 100);
  assert.match(mail.html, /<html/i);
  assert.match(mail.text, /FRONT PAGE/);
  assert.match(mail.text, /IN BRIEF/);

  // Formatted dateline in subject, title and heading (no ISO date).
  const dateline = formatEditionDateline(DAY);
  assert.equal(dateline, 'Sunday 20 December 2026');
  assert.equal(mail.header('Subject'), `Daily edition: ${dateline}`);
  assert.ok(mail.html.includes(`<title>Daily edition: ${dateline}</title>`));
  assert.ok(mail.html.includes(`>Your daily edition, ${dateline}</h1>`));
  assert.ok(mail.text.includes(`Your daily edition, ${dateline}`));
  assert.equal((mail.header('Subject') ?? '').includes(DAY), false);
  assert.ok(mail.html.includes(`<title>Daily edition: ${dateline}</title>`));

  // Headers: automatic-mail, random Message-ID, List-Id and RFC 8058 one-click unsubscribe.
  assert.equal(mail.header('Auto-Submitted'), 'auto-generated');
  assert.match(mail.header('Message-ID') ?? '', /^<[0-9a-f-]+@forest\.example\.test>$/);
  assert.equal(mail.header('X-Mailer'), undefined);
  assert.equal(mail.header('List-Unsubscribe-Post'), 'List-Unsubscribe=One-Click');
  const listUnsubscribe = (mail.header('List-Unsubscribe') ?? '').trim();
  assert.match(listUnsubscribe, /^<https:\/\/forest\.example\.test\/unsubscribe\/edition\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+>$/);
  assert.equal(mail.header('List-Id'), 'Lightcone Forest <editions.forest.example.test>');

  // Content: the edition's lead and briefs are in both parts, with links to the web edition.
  const data = (await sql<{ data: EditionRenderInput }>`select data from edition where id = ${editionId}`.execute(t.systemDb)).rows[0]!.data;
  assert.equal(data.leads.length, 1);
  assert.ok(data.sections!.reduce((n, section) => n + section.briefs.length, 0) >= 1);
  const lead = data.leads[0]!;
  assert.ok(mail.html.includes(lead.title));
  assert.ok(mail.html.includes(lead.summary));
  assert.ok(mail.text.includes(lead.title));
  assert.ok(mail.text.includes(lead.summary));
  const brief = data.sections!.flatMap(section => section.briefs)[0]!;
  assert.ok(mail.html.includes(brief.title));
  assert.ok(mail.text.includes(brief.title));
  assert.ok(mail.text.includes(brief.oneLine));
  const editionUrl = `${TEST_BASE}/editions/${editionId}`;
  assert.ok((mail.html.match(new RegExp(editionUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length >= 2, 'web edition link at top and bottom');

  // Plain text lists the feedback links as bare URLs per story.
  assert.match(mail.text, /Like: https:\/\/forest\.example\.test\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/);
  assert.match(mail.text, /Less like this: https:\/\/forest\.example\.test\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/);
  assert.match(mail.text, /Why is this here\?: https:\/\/forest\.example\.test\/editions\/[0-9a-f-]+#story-[0-9a-f-]+/);
  assert.match(mail.text, /Unsubscribe from edition emails: https:\/\/forest\.example\.test\/unsubscribe\/edition\//);
  assert.match(mail.text, /Change this setting: https:\/\/forest\.example\.test\/settings\/delivery#edition-mail/);
  assert.match(mail.text, /To tune themes, open the edition on the web\./);

  // Mail anchors carry no rel attributes, and the encoded HTML part on the wire is within budget.
  assert.doesNotMatch(mail.html, /\srel=/i);
  const wireHtml = encodedHtmlWirePart(mail.raw);
  assert.equal(wireHtml.length, encodedHtmlBytes(mail.html), 'encoded size matches the wire HTML part');
  assert.ok(wireHtml.length <= 90 * 1024);
  assert.ok(encodedHtmlBytes(mail.html) <= EDITION_EMAIL_MAX_ENCODED_BYTES);

  // Feedback links open the confirmation page, and a vote needs the POST.
  const dom = new JSDOM(mail.html);
  const anchors = [...dom.window.document.querySelectorAll('a')];
  const likes = anchors.filter(anchor => anchor.textContent === 'Like');
  const lesses = anchors.filter(anchor => anchor.textContent === 'Less like this');
  const whys = anchors.filter(anchor => anchor.textContent === 'Why is this here?');
  assert.ok(likes.length >= 2, 'lead and briefs each have a Like link');
  assert.ok(lesses.length >= 2);
  assert.ok(whys.length >= 2);
  const whyHref = whys[0]!.getAttribute('href')!;
  assert.match(whyHref, new RegExp(`^${TEST_BASE.replace(/\./g, '\\.')}/editions/${editionId}#story-[0-9a-f-]+$`));
  const likeHref = likes[0]!.getAttribute('href')!;
  const likePath = feedbackPathFrom(likeHref);
  const anonymous = new Browser(app, TEST_BASE);
  const confirm = await anonymous.request(likePath);
  assert.equal(confirm.status, 200);
  const confirmHtml = await confirm.text();
  assert.match(confirmHtml, /<form method="post"/);
  const votesBefore = Number((await sql<{ n: string }>`select count(*)::text as n from preference_event where workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.n);
  assert.equal(votesBefore, 0, 'GET never votes');
  const voted = await anonymous.request(likePath, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '',
  });
  assert.equal(voted.status, 200);
  assert.match(await voted.text(), /Saved/);
  const events = (await sql<{ kind: string; item_id: string | null }>`select kind, item_id from preference_event where workspace_id = ${ws.workspaceId}`.execute(t.systemDb)).rows;
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'like_story');
  assert.ok(events[0]!.item_id);
  dom.window.close();
});

test('no send for a manual build', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  await runBuildDirect('manual');
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 0);
  assert.equal(smtp.messages.length, 0);
});

test('no send for an empty edition', { timeout: 30000 }, async () => {
  const empty = await makeAccount('Empty edition');
  await sql`update login_identity set edition_mail_enabled = true where user_id = ${empty.userId}`.execute(t.systemDb);
  const result = await runBuildDirect('schedule', { workspaceId: empty.workspaceId, userId: empty.userId });
  assert.equal(result.status, 'skipped');
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from edition where workspace_id = ${empty.workspaceId}`.execute(t.systemDb)).rows[0]!.n), 0);
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 0);
  assert.equal(smtp.messages.length, 0);
});

test('no send for an unverified address', { timeout: 30000 }, async () => {
  const unverifiedEmail = `unverified-${++seq}@example.test`;
  const unverifiedId = await addMember(ws.workspaceId, unverifiedEmail, { verified: false, enabled: true });
  await setOwnerEnabled(false);
  await runBuildDirect('schedule');
  const rows = (await sql<{ user_id: string | null }>`select user_id from mail_send where kind = 'edition'`.execute(t.systemDb)).rows;
  assert.equal(rows.length, 0);
  assert.equal(rows.some(row => row.user_id === unverifiedId), false);
  assert.equal(smtp.messages.length, 0);
  assert.equal(smtp.messages.some(message => message.rcptTo.includes(unverifiedEmail)), false);
});

test('no send when the reader setting is off', { timeout: 30000 }, async () => {
  await setOwnerEnabled(false);
  await runBuildDirect('schedule');
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 0);
  assert.equal(smtp.messages.length, 0);
});

test('no send when the operator switch is off', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  await sql`insert into instance_setting(key, value) values ('feature.edition_mail', 'false'::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(t.systemDb);
  await runBuildDirect('schedule');
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 0);
  assert.equal(smtp.messages.length, 0);
});

test('no send when mail is not configured', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  await sql`delete from instance_setting where key = 'mail.smtp'`.execute(t.systemDb);
  await runBuildDirect('schedule');
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 0);
  assert.equal(smtp.messages.length, 0);
});

test('empty-edition checks are pinned at enqueue, build and render layers', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  const emptyData: EditionRenderInput = {
    day: '2026-12-23', leads: [], briefs: [], omittedCount: 0, models: [], style: 'editorial',
    showThemeLinks: true, storyCount: 0, minutes: 1, sections: [],
  };
  const emptyEditionId = (await sql<{ id: string }>`
    insert into edition(workspace_id, kind, period, title, html, trace, data)
    values (${ws.workspaceId}, 'daily', '2026-12-23', 'Empty edition', '<p></p>', '{}'::jsonb, ${JSON.stringify(emptyData)}::jsonb)
    returning id
  `.execute(t.systemDb)).rows[0]!.id;
  // Enqueue layer: an empty edition queues nothing.
  assert.equal(await enqueueEditionMail(t.systemDb, emptyEditionId), 0);
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where edition_id = ${emptyEditionId}`.execute(t.systemDb)).rows[0]!.n), 0);
  // Build-step layer: only scheduled, non-empty results are eligible.
  assert.equal(shouldQueueEditionMail('schedule', { editionId: emptyEditionId, storyCount: 0 }), false);
  assert.equal(shouldQueueEditionMail('schedule', { editionId, storyCount: 1 }), true);
  assert.equal(shouldQueueEditionMail('manual', { editionId, storyCount: 1 }), false);
  assert.equal(shouldQueueEditionMail('schedule', null), false);
  // Render layer: a send row for an empty edition fails rendering and sends nothing.
  const sendId = (await sql<{ id: string }>`
    insert into mail_send(workspace_id, user_id, edition_id, recipient, kind, status, attempts)
    values (${ws.workspaceId}, ${ws.userId}, ${emptyEditionId}, ${ownerEmail}, 'edition', 'queued', 0) returning id
  `.execute(t.systemDb)).rows[0]!.id;
  await runMailJob(t.systemDb, { kind: 'edition', sendId, userId: ws.userId, editionId: emptyEditionId }, { attempt: 1, maxAttempts: 8 });
  const failed = (await sql<{ status: string; error_code: string }>`select status, error_code from mail_send where id = ${sendId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(failed, { status: 'failed', error_code: 'mail-render-failed' });
  assert.equal(smtp.messages.length, 0);
});

test('verified checks are pinned at recipient selection, queueing and render layers', { timeout: 30000 }, async () => {
  const unverifiedEmail = `unverified-layer-${++seq}@example.test`;
  const unverifiedId = await addMember(ws.workspaceId, unverifiedEmail, { verified: false, enabled: true });
  // Recipient selection requires a verified address.
  const recipients = await editionMailRecipients(t.systemDb, ws.workspaceId);
  assert.equal(recipients.some(recipient => recipient.user_id === unverifiedId), false);
  // Queueing refuses an unverified address.
  await assert.rejects(queueMail(t.systemDb, { kind: 'edition', userId: unverifiedId, editionId }), /not active|edition/);
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where user_id = ${unverifiedId}`.execute(t.systemDb)).rows[0]!.n), 0);
  // Rendering refuses an unverified address even if a queued row exists.
  const sendId = (await sql<{ id: string }>`
    insert into mail_send(workspace_id, user_id, edition_id, recipient, kind, status, attempts)
    values (${ws.workspaceId}, ${unverifiedId}, ${editionId}, ${unverifiedEmail}, 'edition', 'queued', 0) returning id
  `.execute(t.systemDb)).rows[0]!.id;
  await runMailJob(t.systemDb, { kind: 'edition', sendId, userId: unverifiedId, editionId }, { attempt: 1, maxAttempts: 8 });
  const failed = (await sql<{ status: string; error_code: string }>`select status, error_code from mail_send where id = ${sendId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(failed, { status: 'failed', error_code: 'mail-render-failed' });
  assert.equal(smtp.messages.length, 0);
});

test('a mail queueing error does not fail a finished build', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await adminSql('revoke insert on lf.mail_send from lf_system');
    const result = await runBuildDirect('schedule');
    assert.equal(result.status, 'done');
    assert.ok(lines.some(line => line.includes('could not queue edition emails')));
    const event = (await sql<{ place: string; code: string }>`
      select place, code from error_event where place = 'task:pipeline_build' and code = 'edition-mail-error'
    `.execute(t.systemDb)).rows[0];
    assert.ok(event);
    assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send`.execute(t.systemDb)).rows[0]!.n), 0);
  } finally {
    console.error = original;
    await adminSql('grant insert on lf.mail_send to lf_system');
  }
});

test('edition mail has its own settable hourly cap', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  await configureMail({ globalHourlyLimit: '1', editionHourlyLimit: '2' });
  const memberOne = await addMember(ws.workspaceId, `cap-one-${++seq}@example.test`, { verified: true, enabled: true });
  const memberTwo = await addMember(ws.workspaceId, `cap-two-${++seq}@example.test`, { verified: true, enabled: true });
  const first = await queueMail(t.systemDb, { kind: 'edition', userId: ws.userId, editionId });
  const second = await queueMail(t.systemDb, { kind: 'edition', userId: memberOne, editionId });
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  await assert.rejects(queueMail(t.systemDb, { kind: 'edition', userId: memberTwo, editionId }), (error: unknown) =>
    error instanceof MailRateLimitError && error.scope === 'global');
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 2);

  const viaEnv = await resolveMailSettings(t.systemDb, { LF_MAIL_EDITION_HOURLY_LIMIT: '3' });
  assert.equal(viaEnv.config?.editionHourlyLimit, 3);
  assert.equal(viaEnv.config?.globalHourlyLimit, 1);
  const badEnv = await resolveMailSettings(t.systemDb, { LF_MAIL_EDITION_HOURLY_LIMIT: 'nope' });
  assert.equal(badEnv.config, null);
  assert.match(badEnv.problem ?? '', /LF_MAIL_EDITION_HOURLY_LIMIT must be a whole number/);
});

test('readers over the hourly cap are deferred to the next window and sent then', { timeout: 60000 }, async () => {
  await setOwnerEnabled(true);
  await configureMail({ editionHourlyLimit: '1' });
  await addMember(ws.workspaceId, `deferred-${++seq}@example.test`, { verified: true, enabled: true });
  const now = new Date('2026-12-21T06:05:00.000Z');
  const queued = await enqueueEditionMail(t.systemDb, editionId, { now });
  assert.equal(queued, 1);
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 1);
  const deferred = (await sql<{ payload: Record<string, string>; run_at: Date; key: string }>`
    select j.payload, j.run_at, j.key from graphile_worker._private_jobs j
    join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = ${EDITION_DEFERRED_TASK}
  `.execute(t.systemDb)).rows;
  assert.equal(deferred.length, 1);
  assert.equal(new Date(deferred[0]!.run_at).toISOString(), '2026-12-21T08:00:00.000Z');
  assert.equal(deferred[0]!.payload.editionId, editionId);

  // Simulate the next window: the first send is now older than an hour, and the deferred job is due.
  await sql`update mail_send set created_at = now() - interval '2 hours' where kind = 'edition'`.execute(t.systemDb);
  await sql`update graphile_worker._private_jobs set run_at = now() - interval '1 second' where key = ${deferred[0]!.key}`.execute(t.systemDb);
  const jobs = await startJobs(t.systemPool, t.systemDb, {}, true, undefined, { pollIntervalMs: 20 });
  try {
    await waitUntil(async () => Number((await sql<{ n: string }>`
      select count(*)::text as n from mail_send where kind = 'edition' and status = 'sent'
    `.execute(t.systemDb)).rows[0]!.n), n => n >= 2, 15_000);
  } finally {
    await jobs.stop();
  }
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 2);
  assert.equal(smtp.messages.length, 2);
});

test('deferred edition mail gives up after the retry window and records the skip', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  await configureMail({ editionHourlyLimit: '1', editionMaxAgeHours: '2' });
  const memberId = await addMember(ws.workspaceId, `expired-${++seq}@example.test`, { verified: true, enabled: true });
  const queued = await enqueueEditionMail(t.systemDb, editionId, { now: new Date('2026-12-21T06:05:00.000Z') });
  assert.equal(queued, 1);
  const first = (await sql<{ user_id: string }>`select user_id from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!;
  const deferredUserId = first.user_id === ws.userId ? memberId : ws.userId;
  const deferred = (await sql<{ payload: Record<string, string> }>`
    select j.payload from graphile_worker._private_jobs j
    join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = ${EDITION_DEFERRED_TASK}
  `.execute(t.systemDb)).rows;
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0]!.payload.userId, deferredUserId);
  await sql`update edition set updated_at = now() - interval '3 hours' where id = ${editionId}`.execute(t.systemDb);
  await runDeferredEditionMail(t.systemDb, deferred[0]!.payload);
  const skipped = (await sql<{ status: string; attempts: number; error_code: string }>`
    select status, attempts, error_code from mail_send
    where kind = 'edition' and user_id = ${deferredUserId} and edition_id = ${editionId}
  `.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(skipped, { status: 'failed', attempts: 0, error_code: EDITION_MAIL_SKIPPED_CODE });
  const error = (await sql<{ place: string; code: string }>`
    select place, code from error_event where place = 'mail:edition' and code = ${EDITION_MAIL_SKIPPED_CODE}
  `.execute(t.systemDb)).rows[0];
  assert.ok(error);
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 2);

  const viaEnv = await resolveMailSettings(t.systemDb, { LF_MAIL_EDITION_MAX_AGE_HOURS: '24' });
  assert.equal(viaEnv.config?.editionMaxAgeHours, 24);
  const badEnv = await resolveMailSettings(t.systemDb, { LF_MAIL_EDITION_MAX_AGE_HOURS: '0' });
  assert.equal(badEnv.config, null);
  assert.match(badEnv.problem ?? '', /LF_MAIL_EDITION_MAX_AGE_HOURS must be a whole number/);
});

test('at most once: a retried build or a re-run job does not send a second copy', { timeout: 60000 }, async () => {
  await setOwnerEnabled(true);
  const first = await deliverOwnerEditionMail();
  assert.equal(smtp.messages.length, 1);
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 1);

  // A second scheduled build of the same edition queues nothing new.
  await runBuildDirect('schedule');
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from mail_send where kind = 'edition'`.execute(t.systemDb)).rows[0]!.n), 1);
  assert.equal(await enqueueEditionMail(t.systemDb, editionId), 0);
  assert.equal(smtp.messages.length, 1);

  // Running the same mail job again sees a sent row and sends nothing.
  await runMailJob(t.systemDb, first.payload, { attempt: 2, maxAttempts: 8 });
  assert.equal(smtp.messages.length, 1);
  assert.equal(Number((await sql<{ n: string }>`select count(*)::text as n from graphile_worker._private_jobs where key like 'mail:%'`.execute(t.systemDb)).rows[0]!.n), 1, 'no second mail job queued');
});

test('shared workspace mail signs each recipient feedback links for themselves and their vote counts as theirs', { timeout: 30000 }, async () => {
  const memberEmail = `member-vote-${++seq}@example.test`;
  const memberId = await addMember(ws.workspaceId, memberEmail, { verified: true, enabled: true });
  await setOwnerEnabled(true);
  assert.equal(await enqueueEditionMail(t.systemDb, editionId), 2);
  const rows = (await sql<{ id: string; user_id: string; recipient: string }>`
    select id, user_id, recipient from mail_send where kind = 'edition' order by recipient
  `.execute(t.systemDb)).rows;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    await runMailJob(t.systemDb, { kind: 'edition', sendId: row.id, userId: row.user_id, editionId }, { attempt: 1, maxAttempts: 8 });
  }
  assert.equal(smtp.messages.length, 2);
  const byRecipient = new Map(smtp.messages.map(message => [message.rcptTo[0], message]));
  for (const [address, expectedUser] of [[ownerEmail, ws.userId], [memberEmail, memberId]] as const) {
    const message = byRecipient.get(address);
    assert.ok(message, `message for ${address}`);
    const dom = new JSDOM(message.html);
    const like = [...dom.window.document.querySelectorAll('a')].find(anchor => anchor.textContent === 'Like');
    dom.window.close();
    assert.ok(like);
    const href = like.getAttribute('href')!;
    const token = new URL(href).pathname.split('/').pop()!;
    const payload = verifyLinkToken(TEST_SECRET, token);
    assert.ok(payload);
    assert.equal(payload.user, expectedUser, `${address} gets links signed for themselves`);
  }
  const memberMessage = byRecipient.get(memberEmail)!;
  const dom = new JSDOM(memberMessage.html);
  const memberLike = [...dom.window.document.querySelectorAll('a')].find(anchor => anchor.textContent === 'Like');
  dom.window.close();
  assert.ok(memberLike);
  const likePath = new URL(memberLike.getAttribute('href')!).pathname;
  const anonymous = new Browser(app, TEST_BASE);
  const posted = await anonymous.request(likePath, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '',
  });
  assert.equal(posted.status, 200);
  const event = (await sql<{ user_id: string; kind: string }>`
    select user_id, kind from preference_event where workspace_id = ${ws.workspaceId} order by created_at desc limit 1
  `.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(event, { user_id: memberId, kind: 'like_story' });
});

test('unsubscribe: POST turns it off without sign-in, GET changes nothing, and the page works without JavaScript', { timeout: 30000 }, async () => {
  const { id } = await deliverOwnerEditionMail();
  const mail = smtp.messages[0]!;
  const url = /^\s*<(.+)>\s*$/.exec(mail.header('List-Unsubscribe') ?? '')?.[1];
  assert.ok(url);
  const path = new URL(url).pathname;
  assert.match(mail.text, new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const anonymous = new Browser(app, TEST_BASE);
  const pageResponse = await anonymous.request(path);
  assert.equal(pageResponse.status, 200);
  const pageHtml = await pageResponse.text();
  const dom = new JSDOM(pageHtml);
  assert.equal(pageHtml.includes(ownerEmail), false, 'the page never prints the reader address');
  assert.match(pageHtml, /for this account/);
  assert.match(pageHtml, /class="confirm"/);
  const form = dom.window.document.querySelector('form') as HTMLFormElement | null;
  assert.ok(form);
  assert.equal(form.getAttribute('method'), 'post');
  assert.equal(form.getAttribute('action'), path);
  assert.ok(form.querySelector('button[type="submit"]'));
  assert.equal(form.querySelector('button')?.className, 'btn btn--primary');
  const cancel = [...dom.window.document.querySelectorAll('a')].find(anchor => anchor.textContent === 'Keep edition emails');
  assert.equal(cancel?.className, 'btn btn--text');
  dom.window.close();

  const stillOn = (await sql<{ edition_mail_enabled: boolean }>`select edition_mail_enabled from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(stillOn.edition_mail_enabled, true, 'GET never changes the setting');
  assert.equal((await sql<{ status: string }>`select status from mail_send where id = ${id}`.execute(t.systemDb)).rows[0]!.status, 'sent');

  const posted = await anonymous.request(path, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click',
  });
  assert.equal(posted.status, 200);
  const resultHtml = await posted.text();
  assert.match(resultHtml, /Editions by email are off/i);
  assert.match(resultHtml, /class="confirm"/);
  assert.match(resultHtml, /notice notice--ok/);
  // A later GET of the same link shows the already-off result, not a second confirmation.
  const again = await anonymous.request(path);
  assert.equal(again.status, 200);
  assert.match(await again.text(), /Editions by email are off/i);
  const off = (await sql<{ edition_mail_enabled: boolean; edition_mail_error_code: string | null }>`
    select edition_mail_enabled, edition_mail_error_code from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(off, { edition_mail_enabled: false, edition_mail_error_code: null });
});

test('unsubscribe refuses forged or altered tokens', async () => {
  await setOwnerEnabled(true);
  const otherId = await addMember(ws.workspaceId, `other-${++seq}@example.test`, { verified: true, enabled: true });
  const valid = createEditionMailToken(TEST_SECRET, ws.userId);
  assert.equal(verifyEditionMailToken(TEST_SECRET, valid), ws.userId);
  assert.equal(verifyEditionMailToken('different-secret', valid), null);

  const otherPart = Buffer.from(JSON.stringify({ u: otherId, k: 'edition-mail' }), 'utf8').toString('base64url');
  const altered = `${otherPart}.${valid.split('.')[1]}`;
  const wrongSecret = createEditionMailToken('wrong-secret', otherId);
  const anonymous = new Browser(app, TEST_BASE);
  for (const token of [altered, wrongSecret, 'not-a-token', valid.slice(0, -1) + 'x']) {
    const get = await anonymous.request(`/unsubscribe/edition/${token}`);
    assert.equal(get.status, 400, `GET refused ${token.slice(0, 16)}`);
    const post = await anonymous.request(`/unsubscribe/edition/${token}`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(post.status, 400, `POST refused ${token.slice(0, 16)}`);
  }
  const flags = (await sql<{ user_id: string; edition_mail_enabled: boolean }>`
    select user_id, edition_mail_enabled from login_identity where user_id in (${ws.userId}, ${otherId}) order by user_id`.execute(t.systemDb)).rows;
  assert.equal(flags.length, 2);
  assert.ok(flags.every(row => row.edition_mail_enabled === true), 'forged links changed nothing');
});

test('unsubscribe token purpose is checked', async () => {
  await setOwnerEnabled(true);
  const part = Buffer.from(JSON.stringify({ u: ws.userId, k: 'other-purpose' }), 'utf8').toString('base64url');
  const subkey = createHmac('sha256', TEST_SECRET).update('lf-edition-mail-unsubscribe-v1').digest();
  const sig = createHmac('sha256', subkey).update(part).digest('base64url');
  const token = `${part}.${sig}`;
  assert.equal(verifyEditionMailToken(TEST_SECRET, token), null);
  const anonymous = new Browser(app, TEST_BASE);
  assert.equal((await anonymous.request(`/unsubscribe/edition/${token}`)).status, 400);
  assert.equal((await anonymous.request(`/unsubscribe/edition/${token}`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click',
  })).status, 400);
  const row = (await sql<{ edition_mail_enabled: boolean }>`
    select edition_mail_enabled from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.edition_mail_enabled, true);
});

test('no tracking: the HTML has no images, remote CSS or fonts, and only allowed internal links', { timeout: 30000 }, async () => {
  await deliverOwnerEditionMail();
  const mail = smtp.messages[0]!;
  const html = mail.html;
  assert.doesNotMatch(html, /<img\b/i);
  assert.doesNotMatch(html, /<link\b/i);
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<iframe\b/i);
  assert.doesNotMatch(html, /@import|@font-face|url\s*\(/i);
  assert.doesNotMatch(html, /\ssrc\s*=/i);

  const data = (await sql<{ data: EditionRenderInput }>`select data from edition where id = ${editionId}`.execute(t.systemDb)).rows[0]!.data;
  const sourceUrls = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (/^https?:\/\//.test(value)) {
        try { sourceUrls.add(new URL(value).href); } catch { /* ignore malformed data */ }
      }
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(data);

  const dom = new JSDOM(html);
  const hrefs = [...dom.window.document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')!);
  assert.ok(hrefs.length > 10);
  for (const href of hrefs) {
    const url = new URL(href);
    assert.ok(url.protocol === 'https:' || url.protocol === 'http:', `bad scheme ${href}`);
    if (url.origin === TEST_BASE) {
      const allowed = /^\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(url.pathname)
        || (/^\/editions\/[0-9a-f-]{36}$/.test(url.pathname) && (url.hash === '' || /^#story-[0-9a-f-]+$/.test(url.hash)))
        || (url.pathname === '/settings/delivery' && url.hash === '#edition-mail')
        || /^\/unsubscribe\/edition\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(url.pathname);
      assert.ok(allowed, `internal URL not allowed in edition mail: ${href}`);
    } else {
      assert.ok(sourceUrls.has(url.href), `third-party URL not taken verbatim from the edition data: ${href}`);
      assert.equal(href.includes(ownerEmail), false);
      assert.equal(href.includes(ws.userId), false);
      for (const key of ['recipient', 'email', 'user', 'token']) {
        assert.equal(url.searchParams.has(key), false, `per-recipient parameter on ${href}`);
      }
    }
  }
  dom.window.close();
});

test('a permanent 5xx at RCPT TO turns edition mail off and Settings shows why with a way to turn it back on', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  smtp.rcptReplies = [550];
  const queued = await queueMail(t.systemDb, { kind: 'edition', userId: ws.userId, editionId });
  const payload = { kind: 'edition', sendId: queued.id, userId: ws.userId, editionId };
  await runMailJob(t.systemDb, payload, { attempt: 1, maxAttempts: 8 });
  assert.equal(smtp.messages.length, 0);
  const row = (await sql<{ status: string; error_code: string }>`select status, error_code from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(row, { status: 'failed', error_code: 'smtp-550' });
  const identity = (await sql<{ edition_mail_enabled: boolean; edition_mail_error_code: string | null }>`
    select edition_mail_enabled, edition_mail_error_code from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(identity, { edition_mail_enabled: false, edition_mail_error_code: 'smtp-550' });

  const page = await ownerBrowser.get('/settings/delivery');
  assert.match(page, /Edition email was turned off/);
  assert.match(page, /550/);
  assert.match(page, /Turn edition email back on/);
  const csrf = field(page, 'csrf');
  const reenabled = await ownerBrowser.post('/settings/delivery/email', { enabled: '1' }, csrf);
  assert.equal(reenabled.status, 303);
  const after = (await sql<{ edition_mail_enabled: boolean; edition_mail_error_code: string | null }>`
    select edition_mail_enabled, edition_mail_error_code from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(after, { edition_mail_enabled: true, edition_mail_error_code: null });
  const pageAfter = await ownerBrowser.get('/settings/delivery');
  assert.doesNotMatch(pageAfter, /Edition email was turned off/);
});

test('mailErrorInfo carries the SMTP command', () => {
  assert.equal(mailErrorInfo({ responseCode: 550, command: 'RCPT TO', code: 'EENVELOPE' }).command, 'RCPT TO');
  assert.equal(mailErrorInfo({ responseCode: 535, command: 'AUTH PLAIN', code: 'EAUTH' }).command, 'AUTH PLAIN');
  assert.equal(mailErrorInfo({ responseCode: 554, command: 'MAIL FROM', code: 'EENVELOPE' }).command, 'MAIL FROM');
  assert.equal(mailErrorInfo({ responseCode: 552, command: 'DATA', code: 'EMESSAGE' }).command, 'DATA');
});

test('operator SMTP failures fail the send, record an error event and leave the reader setting on', { timeout: 30000 }, async () => {
  // MAIL FROM rejected with 554.
  await setOwnerEnabled(true);
  smtp.mailReplies = [554];
  let queued = await queueMail(t.systemDb, { kind: 'edition', userId: ws.userId, editionId });
  await runMailJob(t.systemDb, { kind: 'edition', sendId: queued.id, userId: ws.userId, editionId }, { attempt: 1, maxAttempts: 8 });
  let row = (await sql<{ status: string; error_code: string }>`select status, error_code from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(row, { status: 'failed', error_code: 'smtp-554' });
  let identity = (await sql<{ edition_mail_enabled: boolean; edition_mail_error_code: string | null }>`
    select edition_mail_enabled, edition_mail_error_code from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(identity, { edition_mail_enabled: true, edition_mail_error_code: null });
  let errors = (await sql<{ place: string; code: string }>`select place, code from error_event where place = 'mail:send' order by code`.execute(t.systemDb)).rows;
  assert.ok(errors.some(error => error.code === 'smtp-554'));

  // DATA rejected with 552.
  resetSmtp();
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from error_event`.execute(t.systemDb);
  smtp.dataReplies = [552];
  queued = await queueMail(t.systemDb, { kind: 'edition', userId: ws.userId, editionId });
  await runMailJob(t.systemDb, { kind: 'edition', sendId: queued.id, userId: ws.userId, editionId }, { attempt: 1, maxAttempts: 8 });
  row = (await sql<{ status: string; error_code: string }>`select status, error_code from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(row, { status: 'failed', error_code: 'smtp-552' });
  identity = (await sql<{ edition_mail_enabled: boolean; edition_mail_error_code: string | null }>`
    select edition_mail_enabled, edition_mail_error_code from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(identity, { edition_mail_enabled: true, edition_mail_error_code: null });
  errors = (await sql<{ place: string; code: string }>`select place, code from error_event where place = 'mail:send' order by code`.execute(t.systemDb)).rows;
  assert.ok(errors.some(error => error.code === 'smtp-552'));

  // AUTH failure with 535.
  resetSmtp();
  await sql`delete from mail_send`.execute(t.systemDb);
  await sql`delete from error_event`.execute(t.systemDb);
  const badAuth = new FakeSmtp({ username: 'operator-user', password: 'correct-password' });
  await badAuth.listen();
  try {
    await configureMail({ host: '127.0.0.1', port: String(badAuth.port), security: 'none', username: 'operator-user', password: 'wrong-password' });
    queued = await queueMail(t.systemDb, { kind: 'edition', userId: ws.userId, editionId });
    await runMailJob(t.systemDb, { kind: 'edition', sendId: queued.id, userId: ws.userId, editionId }, { attempt: 1, maxAttempts: 8 });
    row = (await sql<{ status: string; error_code: string }>`select status, error_code from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual(row, { status: 'failed', error_code: 'smtp-535' });
    identity = (await sql<{ edition_mail_enabled: boolean; edition_mail_error_code: string | null }>`
      select edition_mail_enabled, edition_mail_error_code from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
    assert.deepEqual(identity, { edition_mail_enabled: true, edition_mail_error_code: null });
    errors = (await sql<{ place: string; code: string }>`select place, code from error_event where place = 'mail:send' order by code`.execute(t.systemDb)).rows;
    assert.ok(errors.some(error => error.code === 'smtp-535'));
    assert.equal(badAuth.messages.length, 0);
  } finally {
    await badAuth.close();
  }
  assert.equal(smtp.messages.length, 0);
});

test('temporary SMTP failures retry and leave edition mail on', { timeout: 30000 }, async () => {
  await setOwnerEnabled(true);
  smtp.rcptReplies = [450];
  const queued = await queueMail(t.systemDb, { kind: 'edition', userId: ws.userId, editionId });
  const payload = { kind: 'edition', sendId: queued.id, userId: ws.userId, editionId };
  await assert.rejects(runMailJob(t.systemDb, payload, { attempt: 1, maxAttempts: 8 }), /smtp-450/);
  const pending = (await sql<{ status: string; attempts: number; error_code: string | null }>`
    select status, attempts, error_code from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(pending, { status: 'queued', attempts: 1, error_code: 'smtp-450' });
  const identity = (await sql<{ edition_mail_enabled: boolean; edition_mail_error_code: string | null }>`
    select edition_mail_enabled, edition_mail_error_code from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual(identity, { edition_mail_enabled: true, edition_mail_error_code: null });
  assert.equal(smtp.messages.length, 0);
  await runMailJob(t.systemDb, payload, { attempt: 2, maxAttempts: 8 });
  assert.equal((await sql<{ status: string }>`select status from mail_send where id = ${queued.id}`.execute(t.systemDb)).rows[0]!.status, 'sent');
  assert.equal(smtp.messages.length, 1);
});

test('the setting is disabled with plain reasons and the operator switch turns edition mail off for everyone', { timeout: 30000 }, async () => {
  const csrf = field(await ownerBrowser.get('/settings/delivery'), 'csrf');
  // On by default when mail is configured and the address is verified.
  let page = await ownerBrowser.get('/settings/delivery');
  let input = new JSDOM(page).window.document.querySelector('#edition-mail-enabled') as HTMLInputElement;
  assert.equal(input.disabled, false);
  await ownerBrowser.post('/settings/delivery/email', { enabled: '1' }, csrf);
  assert.equal((await sql<{ edition_mail_enabled: boolean }>`select edition_mail_enabled from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!.edition_mail_enabled, true);
  await ownerBrowser.post('/settings/delivery/email', {}, csrf);
  assert.equal((await sql<{ edition_mail_enabled: boolean }>`select edition_mail_enabled from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!.edition_mail_enabled, false);

  // Mail not configured: disabled with the reason in plain words.
  await sql`delete from instance_setting where key = 'mail.smtp'`.execute(t.systemDb);
  page = await ownerBrowser.get('/settings/delivery');
  input = new JSDOM(page).window.document.querySelector('#edition-mail-enabled') as HTMLInputElement;
  assert.equal(input.disabled, true);
  assert.match(page, /Mail is not set up on this instance/);
  await ownerBrowser.post('/settings/delivery/email', { enabled: '1' }, field(page, 'csrf'));
  assert.equal((await sql<{ edition_mail_enabled: boolean }>`select edition_mail_enabled from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!.edition_mail_enabled, false);

  // The operator switch in Settings -> Instance (features table) turns it off for everyone.
  await configureMail();
  const feature = await ownerBrowser.post('/settings/delivery/email', { enabled: '1' }, field(await ownerBrowser.get('/settings/delivery'), 'csrf'));
  assert.equal(feature.status, 303);
  await sql`update app_user set is_admin = true where id = ${ws.userId}`.execute(t.systemDb);
  const instancePage = await ownerBrowser.get('/settings/instance');
  assert.match(instancePage, /<select id="edition_mail"/);
  const saveInstance = await ownerBrowser.post('/settings/instance', {
    signup: 'closed', billing: 'off', quotas: 'off', reader_schedules: 'off', packs: 'on',
    shared_prefetch: 'off', search_indexing: 'off', edition_mail: 'off', signupGlobalHourlyLimit: '100',
  }, field(instancePage, 'csrf'));
  assert.equal(saveInstance.status, 303);
  assert.equal((await sql<{ value: unknown }>`select value from instance_setting where key = 'feature.edition_mail'`.execute(t.systemDb)).rows[0]!.value, false);
  page = await ownerBrowser.get('/settings/delivery');
  input = new JSDOM(page).window.document.querySelector('#edition-mail-enabled') as HTMLInputElement;
  assert.equal(input.disabled, true);
  assert.match(page, /operator has turned off editions by email/);
  assert.equal((await sql<{ edition_mail_enabled: boolean }>`select edition_mail_enabled from login_identity where user_id = ${ws.userId}`.execute(t.systemDb)).rows[0]!.edition_mail_enabled, true, 'the stored choice is kept while the operator switch is off');

  // Unverified address: disabled with that reason too.
  await sql`delete from instance_setting where key = 'feature.edition_mail'`.execute(t.systemDb);
  await sql`update login_identity set email_verified_at = null where user_id = ${ws.userId}`.execute(t.systemDb);
  page = await ownerBrowser.get('/settings/delivery');
  input = new JSDOM(page).window.document.querySelector('#edition-mail-enabled') as HTMLInputElement;
  assert.equal(input.disabled, true);
  assert.match(page, /Verify your email address before editions can be sent/);
});

test('edition mail renders leads, social topics and briefs, with a dateline and no theme votes', () => {
  const lead: LeadStory = {
    rank: 1, title: 'Lead story title', url: 'https://article.example.test/lead', domain: 'article.example.test',
    points: 120, comments: 45, discussionUrl: 'https://news.ycombinator.com/item?id=42',
    summary: 'Lead summary paragraph.', keyPoints: ['Lead point one.'], narrative: 'Discussion narrative text.',
    quotes: [{ author: 'commenter_one', text: 'A verified quote.', commentId: '4201' }],
    likeHref: 'https://forest.example.test/f/like.lead', lessHref: 'https://forest.example.test/f/less.lead',
    themeLinks: [{ theme: 'Heat pumps', likeHref: 'https://forest.example.test/f/tlike.lead', lessHref: 'https://forest.example.test/f/tless.lead' }],
    archived: false, anchor: 'story-lead', isHn: true, widely: 3,
    alsoCovered: [{ source: 'Other Source', url: 'https://other.example.test/copy' }],
    reactions: [{ network: 'Bluesky', gist: 'People you follow liked the ferry trial.', stance: 'supportive',
      quotes: [{ text: 'Great result for the harbour.', handle: 'friend.example', url: 'https://bsky.example.test/post/1' }] }],
  };
  const brief: BriefStory = {
    title: 'Brief story title', url: 'https://brief.example.test/item', domain: 'brief.example.test', points: 30,
    oneLine: 'A one-line brief.', likeHref: 'https://forest.example.test/f/like.brief',
    lessHref: 'https://forest.example.test/f/less.brief', isHn: true, anchor: 'story-brief', widely: 2,
  };
  const data: EditionRenderInput = {
    day: '2026-12-16', leads: [lead], briefs: [], omittedCount: 0, models: ['model'], style: 'editorial',
    showThemeLinks: true, storyCount: 2, minutes: 2, social: {
      summary: 'Opening summary paragraph.',
      topics: [{
        title: 'Topic title', summary: 'Topic summary.', people: 3, posts: 4, networks: ['Bluesky'],
        links: [{ text: 'A public post', handle: 'person.example', url: 'https://bsky.example.test/post/2' }],
        likeHref: 'https://forest.example.test/f/like.topic', lessHref: 'https://forest.example.test/f/less.topic',
        muteHref: 'https://forest.example.test/f/mute.topic',
      }],
    },
    sections: [{ name: 'Hacker News', isHn: true, briefs: [brief], omittedCount: 2 }],
  };
  const editionUrl = 'https://forest.example.test/editions/00000000-0000-0000-0000-000000000001';
  const unsubscribeUrl = 'https://forest.example.test/unsubscribe/edition/token.sig';
  const settingsUrl = 'https://forest.example.test/settings/delivery#edition-mail';
  const rendered = renderEditionEmail({ editionId: 'id', day: data.day, title: 'Daily edition — 2026-12-16', data, editionUrl, unsubscribeUrl, settingsUrl });
  assert.equal(rendered.subject, 'Daily edition: Wednesday 16 December 2026');
  assert.ok(rendered.html.includes('<title>Daily edition: Wednesday 16 December 2026</title>'));
  assert.ok(rendered.html.includes('>Your daily edition, Wednesday 16 December 2026</h1>'));
  assert.equal(rendered.html.includes('2026-12-16'), false);
  for (const text of [
    'Lead story title', 'Lead summary paragraph.', 'Discussion narrative text.', 'A verified quote.',
    'People you follow liked the ferry trial.', 'Opening summary paragraph.', 'Topic title', 'Topic summary.',
    'Brief story title', 'A one-line brief.', 'brief.example.test', 'and 2 more items on the web',
  ]) {
    assert.ok(rendered.html.includes(text), `HTML includes ${text}`);
    assert.ok(rendered.text.includes(text), `text includes ${text}`);
  }
  assert.ok(rendered.html.includes(`${editionUrl}#story-lead`));
  assert.ok(rendered.text.includes(`${editionUrl}#story-brief`));
  assert.ok(rendered.text.includes('https://article.example.test/lead'));
  assert.equal(rendered.html.includes('More like theme'), false, 'theme votes are left out of mail');
  assert.equal(rendered.text.includes('More like theme'), false);
  assert.match(rendered.html, /<p style="[^"]*">To tune themes, open the edition on the web\.<\/p>/);
  assert.doesNotMatch(rendered.html, /<a[^>]*>[^<]*To tune themes/i, 'the theme sentence is plain text, not a link');
  assert.match(rendered.text, /To tune themes, open the edition on the web\./);
  assert.match(rendered.text, /FEEDBACK LINKS/);
  assert.match(rendered.text, /\[1\] .*Like: https:\/\/forest\.example\.test\/f\//);
  assert.match(rendered.text, /AT A GLANCE/);
  assert.match(rendered.text, /FRONT PAGE/);
  assert.match(rendered.text, /AMONG PEOPLE YOU FOLLOW/);
  assert.match(rendered.text, /IN BRIEF/);
  assert.ok(rendered.html.includes('font-family:Georgia'));
  assert.doesNotMatch(rendered.html, /<img\b/i);
  assert.doesNotMatch(rendered.html, /\srel=/i);
  assert.equal(rendered.encodedHtmlBytes, encodedHtmlBytes(rendered.html));
  assert.ok(rendered.encodedHtmlBytes <= EDITION_EMAIL_MAX_ENCODED_BYTES);

  // A cramped budget trims briefs per section, says how many more are on the web, keeps Like/Less on
  // every shown brief and never cuts the lead below its headline and summary.
  const manyBriefs: BriefStory[] = Array.from({ length: 80 }, (_, i) => ({
    ...brief, title: `Brief story number ${i} with a long headline that adds size`, anchor: `story-${i}`,
  }));
  const large: EditionRenderInput = {
    ...data,
    sections: [
      { name: 'Hacker News', isHn: true, briefs: manyBriefs.slice(0, 40), omittedCount: 0 },
      { name: 'Science', isHn: false, briefs: manyBriefs.slice(40), omittedCount: 0 },
    ],
  };
  const trimmed = renderEditionEmail({
    editionId: 'id', day: data.day, title: 'Daily edition', data: large,
    editionUrl, unsubscribeUrl, settingsUrl, maxEncodedBytes: 20_000,
  });
  assert.ok(trimmed.encodedHtmlBytes <= 20_000);
  assert.ok(trimmed.briefsDropped > 0);
  assert.ok(trimmed.html.includes('Lead story title'), 'lead headline survives');
  assert.ok(trimmed.html.includes('Lead summary paragraph.'), 'lead summary survives');
  assert.match(trimmed.html, /and \d+ more items on the web/);
  assert.match(trimmed.text, /and \d+ more items on the web/);
  const trimmedDom = new JSDOM(trimmed.html);
  const likeCount = [...trimmedDom.window.document.querySelectorAll('a')].filter(a => a.textContent === 'Like').length;
  const lessCount = [...trimmedDom.window.document.querySelectorAll('a')].filter(a => a.textContent === 'Less like this').length;
  trimmedDom.window.close();
  assert.ok(likeCount >= trimmed.briefsShown, 'every shown brief keeps Like');
  assert.ok(lessCount >= trimmed.briefsShown, 'every shown brief keeps Less like this');
  assert.equal(trimmed.encodedHtmlBytes, encodedHtmlBytes(trimmed.html));
});

test('mail omits a /f/ link that does not verify instead of passing it through', () => {
  const payload = {
    workspace: '11111111-1111-1111-1111-111111111111',
    user: '22222222-2222-2222-2222-222222222222',
    action: 'like_story' as const,
    target: '33333333-3333-3333-3333-333333333333',
    edition: DAY,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  const valid = createLinkToken(TEST_SECRET, payload);
  const validLess = createLinkToken(TEST_SECRET, { ...payload, action: 'less_story' });
  const foreign = createLinkToken('another-secret', payload);
  const expired = createLinkToken(TEST_SECRET, { ...payload, exp: 5 });
  const member = '44444444-4444-4444-4444-444444444444';
  const lead: LeadStory = {
    rank: 1, title: 'Lead with one valid link', url: 'https://article.example.test/lead', domain: 'article.example.test',
    points: 1, comments: 0, discussionUrl: 'https://news.ycombinator.com/item?id=1', summary: 'Summary.',
    keyPoints: [], narrative: '', quotes: [], themeLinks: [], archived: false, isHn: true, anchor: 'story-lead',
    likeHref: `${TEST_BASE}/f/${valid}`, lessHref: `${TEST_BASE}/f/${validLess}`,
  };
  const brief: BriefStory = {
    title: 'Brief with only unverifiable links', url: 'https://brief.example.test/item', domain: 'brief.example.test',
    points: 1, oneLine: 'One line.', likeHref: `${TEST_BASE}/f/${foreign}`,
    lessHref: `${TEST_BASE}/f/${expired}`, isHn: true, anchor: 'story-brief',
  };
  const data: EditionRenderInput = {
    day: DAY, leads: [lead], briefs: [], omittedCount: 0, models: [], style: 'editorial',
    showThemeLinks: false, storyCount: 2, minutes: 1,
    sections: [{ name: 'Hacker News', isHn: true, briefs: [brief], omittedCount: 0 }],
  };
  const rendered = renderEditionEmail({
    editionId: 'id', day: DAY, title: null, data,
    editionUrl: `${TEST_BASE}/editions/id`, unsubscribeUrl: `${TEST_BASE}/unsubscribe/edition/token`,
    settingsUrl: `${TEST_BASE}/settings/delivery#edition-mail`,
    feedbackBaseUrl: TEST_BASE, linkSecret: TEST_SECRET, recipientUserId: member,
  });
  assert.equal(rendered.html.includes(foreign), false, 'foreign link is omitted from HTML');
  assert.equal(rendered.html.includes(expired), false, 'expired link is omitted from HTML');
  assert.equal(rendered.text.includes(foreign), false, 'foreign link is omitted from text');
  assert.equal(rendered.text.includes(expired), false, 'expired link is omitted from text');
  for (const output of [rendered.html, rendered.text]) {
    const tokens = [...output.matchAll(/\/f\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)/g)].map(match => match[1]!);
    assert.ok(tokens.length > 0);
    for (const token of tokens) {
      assert.equal(verifyLinkToken(TEST_SECRET, token)?.user, member, 'only recipient-signed links remain');
    }
  }
  const dom = new JSDOM(rendered.html);
  const links = [...dom.window.document.querySelectorAll('a')].map(a => a.textContent);
  dom.window.close();
  assert.ok(links.includes('Like'));
  assert.ok(links.includes('Less like this'), 'only the brief lost its unverifiable Like/Less links');
  assert.ok(links.includes('Why is this here?'));
});

test('oversized leads drop discussion and reactions from the lowest-ranked leads first', () => {
  const lead = (i: number): LeadStory => ({
    rank: i + 1, title: `Lead ${i} headline`, url: `https://example.test/lead/${i}`, domain: 'example.test',
    points: 10, comments: 2, discussionUrl: `https://news.ycombinator.com/item?id=${i}`,
    summary: `Summary for lead ${i}. ` + 'word '.repeat(120),
    keyPoints: [], narrative: `Narrative for lead ${i}. ` + 'talk '.repeat(240),
    quotes: Array.from({ length: 2 }, (_, j) => ({ author: `commenter_${i}_${j}`, text: `Quote for lead ${i} number ${j}. ` + 'more '.repeat(30), commentId: `${i}${j}` })),
    reactions: [{ network: 'Bluesky', gist: `Reaction for lead ${i}. ` + 'people '.repeat(40), stance: 'supportive',
      quotes: [{ text: `Reaction quote for lead ${i}.`, handle: `friend${i}.example`, url: `https://bsky.example.test/post/${i}` }] }],
    themeLinks: [], archived: false, isHn: true, anchor: `story-${i}`,
    likeHref: `${TEST_BASE}/f/like-${i}`, lessHref: `${TEST_BASE}/f/less-${i}`,
  });
  const count = 30;
  const leads = Array.from({ length: count }, (_, i) => lead(i));
  const data: EditionRenderInput = {
    day: DAY, leads, briefs: [], omittedCount: 0, models: [], style: 'editorial',
    showThemeLinks: false, storyCount: count, minutes: 20, sections: [],
  };
  const rendered = renderEditionEmail({
    editionId: 'id', day: DAY, title: null, data,
    editionUrl: `${TEST_BASE}/editions/id`, unsubscribeUrl: `${TEST_BASE}/unsubscribe/edition/token`,
    settingsUrl: `${TEST_BASE}/settings/delivery#edition-mail`,
  });
  assert.ok(rendered.leadsTrimmed > 0, 'some leads had detail dropped');
  assert.ok(rendered.leadsTrimmed < count, 'higher-ranked leads keep their detail');
  assert.ok(rendered.encodedHtmlBytes <= 90 * 1024, `encoded ${rendered.encodedHtmlBytes}`);
  assert.equal(rendered.encodedHtmlBytes, encodedHtmlBytes(rendered.html));
  assert.ok(rendered.html.includes('Narrative for lead 0.'), 'highest-ranked lead keeps discussion');
  assert.ok(rendered.html.includes('Reaction for lead 0.'), 'highest-ranked lead keeps reactions');
  const lowest = count - 1;
  assert.ok(rendered.html.includes(`Lead ${lowest} headline`), 'lowest-ranked lead keeps its headline');
  assert.ok(rendered.html.includes(`Summary for lead ${lowest}.`), 'lowest-ranked lead keeps its summary');
  assert.equal(rendered.html.includes(`Narrative for lead ${lowest}.`), false, 'lowest-ranked lead loses discussion');
  assert.equal(rendered.html.includes(`Reaction for lead ${lowest}.`), false, 'lowest-ranked lead loses reactions');
  assert.ok(rendered.html.includes(`https://example.test/lead/${lowest}`), 'lowest-ranked lead keeps its article link');
  const dom = new JSDOM(rendered.html);
  const lowestBlock = [...dom.window.document.querySelectorAll('h3')].find(h => h.textContent === `Lead ${lowest} headline`)?.parentElement;
  const text = lowestBlock?.textContent ?? '';
  dom.window.close();
  assert.ok(text.includes('Like'));
  assert.ok(text.includes('Less like this'));
  assert.ok(text.includes('Why is this here?'));
  assert.ok(rendered.text.includes(`Narrative for lead 0.`));
  assert.equal(rendered.text.includes(`Narrative for lead ${lowest}.`), false);
});

test('the demo data\'s largest edition stays at or under 90 KB encoded HTML with Like and Less on every brief', { timeout: 120000 }, async () => {
  const demo = await setupTestDb();
  try {
    await seedDemoDatabase(demo.systemDb, {
      today: DEMO_DEFAULT_TODAY, databaseName: demo.name, linkSecret: TEST_SECRET,
      publicBaseUrl: 'http://127.0.0.1:47811',
    });
    const rows = (await sql<{ id: string; period: string; title: string | null; data: EditionRenderInput }>`
      select e.id, e.period, e.title, e.data from edition e join workspace w on w.id = e.workspace_id
      where w.slug = 'morning-desk' order by e.period
    `.execute(demo.systemDb)).rows;
    assert.equal(rows.length, 5);
    let largest = { bytes: 0, decoded: 0, period: '', dropped: 0, shown: 0, briefs: 0 };
    for (const row of rows) {
      assert.ok(row.data, `edition ${row.period} has stored data`);
      const rendered = renderEditionEmail({
        editionId: row.id, day: row.period, title: row.title, data: row.data,
        editionUrl: `http://127.0.0.1:47811/editions/${row.id}`,
        unsubscribeUrl: 'http://127.0.0.1:47811/unsubscribe/edition/token.sig',
        settingsUrl: 'http://127.0.0.1:47811/settings/delivery#edition-mail',
      });
      assert.ok(rendered.encodedHtmlBytes <= 90 * 1024, `edition ${row.period} encoded HTML is ${rendered.encodedHtmlBytes} bytes`);
      assert.ok(rendered.encodedHtmlBytes <= EDITION_EMAIL_MAX_ENCODED_BYTES);
      assert.equal(rendered.encodedHtmlBytes, encodedHtmlBytes(rendered.html));
      const briefs = (row.data.sections ?? []).reduce((n, section) => n + section.briefs.length, 0);
      if (rendered.briefsShown > 0) {
        const dom = new JSDOM(rendered.html);
        const likeCount = [...dom.window.document.querySelectorAll('a')].filter(a => a.textContent === 'Like').length;
        const lessCount = [...dom.window.document.querySelectorAll('a')].filter(a => a.textContent === 'Less like this').length;
        dom.window.close();
        assert.ok(likeCount >= rendered.briefsShown, 'every shown brief keeps Like');
        assert.ok(lessCount >= rendered.briefsShown, 'every shown brief keeps Less like this');
      }
      if (rendered.encodedHtmlBytes > largest.bytes) {
        largest = {
          bytes: rendered.encodedHtmlBytes, decoded: rendered.htmlBytes, period: row.period,
          dropped: rendered.briefsDropped, shown: rendered.briefsShown, briefs,
        };
      }
    }
    assert.ok(largest.bytes > 0);
    assert.ok(largest.bytes <= 90 * 1024, `largest demo edition ${largest.period} is ${largest.bytes} bytes encoded`);
  } finally {
    await teardownTestDb(demo);
  }
});
