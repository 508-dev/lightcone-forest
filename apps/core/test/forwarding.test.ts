// Newsletter forwarding addresses (#23), core side: the page, the two inbound endpoints, storage,
// confirmations, quotas and deletion. Invented senders on example.test and the in.example.net domain.
// The SMTP bridge itself is tested in bridges/inbound/test; the end-to-end test is forwarding-e2e.test.ts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../src/db/types.ts';
import { Client } from 'pg';
import { setupTestDb, teardownTestDb, makeToken, type TestDb } from './helpers.ts';
import { signedIn, assertCsrf, deadUrl, enrichFor } from './run-fixtures.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { hashToken } from '../src/tokens.ts';
import { withUserScope } from '../src/db/scope.ts';
import { createPlan, assignPlan } from '../src/quotas.ts';
import { generateLocalPart, LOCAL_PART_ALPHABET, LOCAL_PART_LENGTH, parseAddress, createAddress, currentAddress, rotateAddress, disableAddress, resolveRecipient } from '../src/forwarding/address.ts';
import { deliverInbound } from '../src/forwarding/inbound.ts';
import { looksLikeConfirmation, purgeExpiredForwardingMessages, MESSAGES_KEPT } from '../src/forwarding/messages.ts';
import { forwardingEnabled, inboundDomain } from '../src/forwarding/config.ts';
import { HELP_LINKS } from '../src/server/ui/forwarding.ts';
import { runArticleSummary } from '../src/enrich/article-summary.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { deleteAccount } from '../src/account/delete.ts';
import { exportAccount } from '../src/account/export.ts';
import { readZip } from '../src/archive/zip.ts';
import { runMaintenance } from '../src/operations/maintenance.ts';
import { JSDOM } from 'jsdom';

const DOMAIN = 'in.example.net';
const TOKEN = 'synthetic-inbound-token-0123456789abcdef';
const ADDRESS_PATTERN = /^[2-9a-hjkmnp-z]{20}@in\.example\.net$/;
const fixture = (name: string) => readFileSync(new URL(`./fixtures/newsletters/${name}.html`, import.meta.url), 'utf8');
const saved = { domain: process.env.LF_INBOUND_DOMAIN, token: process.env.LF_INBOUND_TOKEN, quotas: process.env.LF_QUOTAS };
const shownAddress = (html: string): string => /<code id="forwarding-address">([\s\S]*?)<\/code>/.exec(html)?.[1]?.replace(/<wbr>/g, '') ?? '';

let t: TestDb;
type Reader = Awaited<ReturnType<typeof signedIn>>;

before(async () => {
  delete process.env.LF_QUOTAS;
  process.env.LF_INBOUND_DOMAIN = DOMAIN;
  process.env.LF_INBOUND_TOKEN = TOKEN;
  t = await setupTestDb();
});
after(async () => {
  for (const [name, value] of [['LF_INBOUND_DOMAIN', saved.domain], ['LF_INBOUND_TOKEN', saved.token], ['LF_QUOTAS', saved.quotas]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  if (t) await teardownTestDb(t);
});

const app = () => createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb });

async function post(path: string, body: unknown, token: string | null = TOKEN, application = app()) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return application.request(path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}
const active = async (address: string, token: string | null = TOKEN) =>
  ((await (await post('/api/v1/inbound/recipient', { address }, token)).json()) as { active?: boolean }).active;

const issue = (id: string, extra: Record<string, unknown> = {}) => ({
  sourcePlatform: 'email', sourceId: id, type: 'article', title: `Synthetic issue ${id}`, content: `Issue ${id}: invented words about repairable machines.`,
  published: new Date().toISOString(), actor: { name: 'Example Editor', handle: 'editor@example.test' }, provenance: { fetchedVia: 'forwarding' }, ...extra,
});
const confirmation = (id: string) => issue(id, {
  title: 'Gmail Forwarding Confirmation - Receive Mail from reader@example.test', actor: { name: 'Gmail Team', handle: 'forwarding-noreply@google.com' },
  content: 'reader@example.test has requested to automatically forward mail to your email address. Confirmation code: 123456789',
});

async function reader(name: string): Promise<Reader & { address: string; local: string }> {
  const r = await signedIn(t, name);
  assert.equal((await r.browser.post('/newsletters/forwarding/create', {}, r.csrf)).status, 303);
  const page = await r.browser.get('/sources/newsletters');
  const address = shownAddress(page);
  assert.ok(address, 'the page shows the address');
  return Object.assign(r, { address, local: address.split('@')[0]! });
}
const deliver = (recipients: string[], item: unknown) => post('/api/v1/inbound/message', { recipients, item });
const itemCount = async (workspaceId: string) =>
  Number((await sql<{ n: number }>`select count(*)::int as n from item where owner_workspace_id = ${workspaceId}`.execute(t.systemDb)).rows[0]!.n);

test('the forwarding address stays selectable text and only gains a Copy button with scripts', async () => {
  const a = await signedIn(t, 'Forwarding copy button');
  const before = await a.browser.get('/sources/newsletters');
  assert.match(before, /class="btn btn--primary">Create a forwarding address<\/button>/, 'create forwarding is the primary action when none exists');
  assert.doesNotMatch(before, /<details class="disclosure" open[^>]*><summary>(?:Connect|Change) mailbox/, 'mailbox form is collapsed by default');
  await a.browser.post('/newsletters/forwarding/create', {}, a.csrf);
  const page = await a.browser.get('/sources/newsletters');
  assert.match(page, /class="btn btn--danger btn--sm" href="\/newsletters\/forwarding\/disable" data-confirm>Turn off forwarding<\/a>/, 'turn off forwarding reads as destructive');
  if (page.includes('Save newsletter connection')) assert.match(page, /<button class="btn">Save newsletter connection<\/button>/, 'mailbox save is not the competing primary action when forwarding exists');
  const address = shownAddress(page);
  assert.ok(address, 'the address is plain text in a code element');
  const baseCss = readFileSync(new URL('../src/server/ui/styles/base.css', import.meta.url), 'utf8');
  const componentsCss = readFileSync(new URL('../src/server/ui/styles/components.css', import.meta.url), 'utf8');
  const document = new JSDOM(page.replace('</head>', `<style>${baseCss}\n${componentsCss}</style></head>`)).window;
  const copy = document.document.querySelector('[data-copy]');
  assert.ok(copy, 'the Copy button is present for scripts');
  assert.equal(copy.getAttribute('type'), 'button');
  assert.equal(copy.getAttribute('data-copy'), '#forwarding-address');
  assert.equal(copy.getAttribute('data-copy-announce'), 'Forwarding address copied.');
  assert.equal(copy.parentElement?.tagName, 'DD', 'the button is inside the dd, not directly in the dl');
  assert.equal(copy.hasAttribute('hidden'), true);
  assert.equal(document.getComputedStyle(copy).display, 'none', 'without scripts the hidden Copy button is not shown');
  const script = readFileSync(new URL('../src/server/ui/app.js', import.meta.url), 'utf8');
  assert.match(script, /querySelectorAll\('\[data-copy\]'\)\) button\.hidden = false/);
  assert.match(script, /navigator\.clipboard\.writeText\(text\)/);
  assert.match(script, /data-copy-announce/);
});

test('with no inbound domain, or no token, nothing appears and the endpoints do not exist', async () => {
  const r = await signedIn(t, 'Forwarding off');
  for (const [domain, token] of [[undefined, TOKEN], [DOMAIN, undefined], [DOMAIN, 'too-short']] as const) {
    if (domain === undefined) delete process.env.LF_INBOUND_DOMAIN; else process.env.LF_INBOUND_DOMAIN = domain;
    if (token === undefined) delete process.env.LF_INBOUND_TOKEN; else process.env.LF_INBOUND_TOKEN = token;
    try {
      assert.equal(forwardingEnabled(), false);
      const page = await r.browser.get('/sources/newsletters');
      assert.match(page, /<section class="section" id="newsletters"/, 'IMAP is still there');
      assert.doesNotMatch(page, /forwarding|private address|in\.example\.net/i);
      assert.equal((await post('/api/v1/inbound/recipient', { address: `x@${DOMAIN}` }, token ?? TOKEN)).status, 404);
      assert.equal((await post('/api/v1/inbound/message', { recipients: [`x@${DOMAIN}`], item: issue('off') }, token ?? TOKEN)).status, 404);
      const made = await r.browser.post('/newsletters/forwarding/create', {}, r.csrf);
      assert.equal(made.status, 303);
      assert.match(await r.browser.get('/sources/newsletters'), /Forwarding is not set up on this instance/);
      assert.equal((await sql`select 1 from forwarding_address where workspace_id = ${r.workspaceId}`.execute(t.systemDb)).rows.length, 0);
    } finally {
      process.env.LF_INBOUND_DOMAIN = DOMAIN;
      process.env.LF_INBOUND_TOKEN = TOKEN;
    }
  }
  assert.equal(inboundDomain({ LF_INBOUND_DOMAIN: 'not a host' }), null);
  assert.equal(inboundDomain({ LF_INBOUND_DOMAIN: 'IN.Example.NET.' }), DOMAIN);
  assert.equal(inboundDomain({ LF_INBOUND_DOMAIN: 'localhost' }), null, 'a bare name is not a mail domain');
});

test('local parts are long, random, from an alphabet without look-alikes, and tell nothing about the workspace', () => {
  assert.ok(LOCAL_PART_LENGTH >= 16);
  assert.equal(new Set(LOCAL_PART_ALPHABET).size, LOCAL_PART_ALPHABET.length);
  assert.doesNotMatch(LOCAL_PART_ALPHABET, /[01ilo]|[A-Z]/, 'no ambiguous or upper-case characters');
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const part = generateLocalPart();
    assert.equal(part.length, LOCAL_PART_LENGTH);
    assert.match(part, /^[2-9a-hjkmnp-z]+$/);
    seen.add(part);
  }
  assert.equal(seen.size, 2000);
  // Every alphabet character turns up, so the draw is not skewed to a few of them.
  assert.equal(new Set([...seen].join('')).size, LOCAL_PART_ALPHABET.length);
  assert.equal(parseAddress(`${generateLocalPart()}@IN.example.NET`, DOMAIN)?.length, LOCAL_PART_LENGTH, 'case-insensitive');
  for (const bad of ['short@in.example.net', `${generateLocalPart()}+tag@in.example.net`, `${generateLocalPart()}@other.example.net`,
    `${generateLocalPart()}@sub.in.example.net`, `0${generateLocalPart().slice(1)}@in.example.net`, 'no-at-sign', `<${generateLocalPart()}@in.example.net>`]) {
    assert.equal(parseAddress(bad, DOMAIN), null, bad);
  }
});

test('a workspace creates, rotates and turns off its address from Newsletters', async () => {
  const a = await signedIn(t, 'Forwarding A');
  const b = await signedIn(t, 'Forwarding B');
  let page = await a.browser.get('/sources/newsletters');
  assert.match(page, /<section class="section" id="newsletters"/);
  assert.match(page, /Create a forwarding address/);
  assert.match(page, /Or connect a mailbox/, 'IMAP stays, next to forwarding');
  assert.match(page, /Connect a mailbox or a folder for your newsletters/);
  assert.equal((await a.browser.post('/newsletters/forwarding/create', {}, a.csrf)).status, 303);
  page = await a.browser.get('/sources/newsletters');
  assert.match(page, /Forwarding address created/);
  const first = shownAddress(page);
  assert.match(first, ADDRESS_PATTERN);
  assert.ok(!first.includes(a.slug) && !first.includes(a.workspaceId.slice(0, 8)), 'the workspace cannot be read from the address');
  assert.equal(await active(first), true);
  assert.doesNotMatch(page, /Create a forwarding address/);

  // Two clicks make one address; the newsletter source is the one IMAP uses.
  await a.browser.post('/newsletters/forwarding/create', {}, a.csrf);
  assert.equal((await sql`select 1 from forwarding_address where workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows.length, 1);
  assert.equal(shownAddress(await a.browser.get('/sources/newsletters')), first);
  const row = (await sql<{ kind: string; platform: string; key: string; scope: string; owner: string }>`select s.kind, s.platform, s.key, s.scope, s.owner_workspace_id as owner
    from forwarding_address f join source s on s.id = f.source_id where f.workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.deepEqual([row.kind, row.platform, row.key, row.scope, row.owner], ['imap', 'email', 'newsletters', 'personal', a.workspaceId]);

  // Another workspace gets another address and sees nothing of the first.
  assert.match(await b.browser.get('/sources/newsletters'), /Create a forwarding address/);
  await b.browser.post('/newsletters/forwarding/create', {}, b.csrf);
  const second = shownAddress(await b.browser.get('/sources/newsletters'));
  assert.notEqual(second, first);
  assert.notEqual(shownAddress(await b.browser.get('/sources/newsletters')), first);

  // Rotating stops the old address at once.
  assert.equal((await a.browser.post('/newsletters/forwarding/rotate', {}, a.csrf)).status, 303);
  page = await a.browser.get('/sources/newsletters');
  assert.match(page, /The old one no longer works/);
  const rotated = shownAddress(page);
  assert.match(rotated, ADDRESS_PATTERN);
  assert.notEqual(rotated, first);
  assert.equal(await active(first), false, 'the old address stops at once');
  assert.equal(await active(rotated), true);
  assert.equal(await active(second), true, "another workspace's address is untouched");

  // Turning it off deletes it.
  assert.equal((await a.browser.post('/newsletters/forwarding/disable', {}, a.csrf)).status, 303);
  assert.match(await a.browser.get('/sources/newsletters'), /Forwarding turned off/);
  assert.equal(await active(rotated), false);
  assert.equal((await sql`select 1 from forwarding_address where workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  assert.match(await a.browser.get('/sources/newsletters'), /Create a forwarding address/);
  // A new one after that is a new address.
  await a.browser.post('/newsletters/forwarding/create', {}, a.csrf);
  const again = shownAddress(await a.browser.get('/sources/newsletters'));
  assert.ok(![first, rotated].includes(again));

  await assertCsrf(a.browser, a.csrf, ['/newsletters/forwarding/create', '/newsletters/forwarding/rotate', '/newsletters/forwarding/disable']);
  assert.equal(await active(again), true, 'refused requests changed nothing');
});

test('the page links each provider help page and nothing else', async () => {
  const a = await reader('Forwarding help');
  const page = await a.browser.get('/sources/newsletters');
  const block = /<div id="forwarding">[\s\S]*?<\/details><\/div>/.exec(page)?.[0];
  assert.ok(block, 'the forwarding block');
  for (const name of ['Gmail', 'Outlook', 'Fastmail', 'Proton Mail', 'Other services']) assert.match(block, new RegExp(`<h4>${name}</h4>`));
  const all = [...block.matchAll(/<a [^>]*href="([^"]+)"/g)].map(m => m[1]!);
  const links = all.filter(href => !href.startsWith('/') && !href.startsWith('#'));
  assert.deepEqual(links.sort(), Object.values(HELP_LINKS).sort());
  assert.ok(links.every(href => href.startsWith('https://')));
  assert.deepEqual(all.filter(href => href.startsWith('/')).sort(), ['/newsletters/forwarding/disable', '/newsletters/forwarding/rotate'], 'the only local links ask before replacing or turning off');
  assert.ok(all.filter(href => href.startsWith('#')).every(href => href === '#forwarding-help'), 'the empty recent-messages state links to the setup help');
  assert.doesNotMatch(block, /<img|<script|<iframe/);
});

test('the RCPT check endpoint answers yes only for an exact, active address', async () => {
  const a = await reader('Forwarding check');
  assert.equal(await active(a.address), true);
  assert.equal(await active(a.address.toUpperCase()), true, 'addresses are case-insensitive');
  assert.equal(await active(`${a.local}+news@${DOMAIN}`), false, 'no plus addressing');
  assert.equal(await active(`${a.local}@other.example.net`), false);
  assert.equal(await active(`${a.local.slice(0, -1)}@${DOMAIN}`), false);
  assert.equal(await active(`${generateLocalPart()}@${DOMAIN}`), false);
  assert.equal(await active('postmaster@in.example.net'), false);
  assert.equal(await active('%00@in.example.net'), false);
  assert.equal((await post('/api/v1/inbound/recipient', {})).status, 400);
  assert.equal((await post('/api/v1/inbound/recipient', 'not json')).status, 400);
  assert.equal((await post('/api/v1/inbound/recipient', { address: 'x'.repeat(5000) })).status, 413);
  assert.notEqual((await app().request('/api/v1/inbound/recipient', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200, 'POST only');
});

test('the inbound token opens the two inbound endpoints and nothing else, and no other token opens them', async () => {
  const a = await reader('Forwarding scope');
  const application = app();
  for (const token of [null, '', 'wrong', TOKEN.slice(0, -1), `${TOKEN}x`]) {
    assert.equal((await post('/api/v1/inbound/recipient', { address: a.address }, token, application)).status, 401, String(token));
    assert.equal((await post('/api/v1/inbound/message', { recipients: [a.address], item: issue('x') }, token, application)).status, 401, String(token));
  }
  // A workspace token, even with the ingest scope, is not the inbound token.
  const device = await makeToken(t.systemDb, { workspaceSlug: a.slug, userHandle: a.handle, name: 'Synthetic device', scopes: ['ingest'] });
  assert.equal((await post('/api/v1/inbound/recipient', { address: a.address }, device.token, application)).status, 401);
  assert.equal((await post('/api/v1/inbound/message', { recipients: [a.address], item: issue('x') }, device.token, application)).status, 401);
  assert.equal(await itemCount(a.workspaceId), 0);
  // The inbound token is no workspace token: it opens no other route, and it is not stored as one.
  assert.equal((await post('/api/v1/ingest', { items: [issue('via-ingest')] }, TOKEN, application)).status, 401);
  const asCookie = await application.request('/today', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.notEqual(asCookie.status, 200);
  assert.doesNotMatch(await asCookie.text(), /Make an edition/);
  assert.equal((await sql`select 1 from api_token where token_hash = ${hashToken(TOKEN)}`.execute(t.systemDb)).rows.length, 0);
  assert.equal(await itemCount(a.workspaceId), 0);
  // The workspace comes from the address, never from the payload.
  const other = await signedIn(t, 'Forwarding scope other');
  const response = await deliver([a.address], issue('named', { workspaceId: other.workspaceId, ownerWorkspaceId: other.workspaceId, owner_workspace_id: other.workspaceId,
    userId: other.userId, sourceId: 'named', raw: { workspace: other.workspaceId } }));
  assert.equal(response.status, 200);
  assert.equal(await itemCount(a.workspaceId), 1);
  assert.equal(await itemCount(other.workspaceId), 0);
});

test('a message lands in the workspace newsletter source and in the next edition, and nothing leaks to another workspace', async () => {
  const a = await reader('Forwarding edition');
  const b = await reader('Forwarding other');
  const html = fixture('sections');
  const message = issue('digest-1', { title: 'Daily Workshop Digest', content: 'Daily Workshop Digest', contentHtml: html, published: '2026-11-20T09:00:00.000Z' });
  const response = await deliver([a.address], message);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { delivered: 1 });
  const source = (await sql<{ id: string }>`select id from source where owner_workspace_id = ${a.workspaceId} and key = 'newsletters' and scope = 'personal'`.execute(t.systemDb)).rows[0]!.id;
  const stored = (await sql<{ source_id: string; owner: string; provenance: { fetchedVia: string }; html: string | null; sid: string }>`
    select source_id, owner_workspace_id as owner, provenance, content_html as html, source_item_id as sid from item where source_item_id = 'digest-1'`.execute(t.systemDb)).rows;
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0]!.source_id, stored[0]!.owner, stored[0]!.provenance.fetchedVia, stored[0]!.html], [source, a.workspaceId, 'forwarding', null], 'no email HTML is stored');
  assert.equal(await itemCount(b.workspaceId), 0);

  // The same message again changes nothing (the bridge retries after a 4xx); a later reply to the other address is separate.
  assert.deepEqual(await (await deliver([a.address], message)).json(), { delivered: 1 });
  assert.equal(await itemCount(a.workspaceId), 5, 'the issue and its four entries, once');
  // The same message to two addresses is two deliveries (the bridge sends one recipient each): each workspace gets its own copy.
  await deliver([a.address], issue('both'));
  await deliver([b.address], issue('both'));
  assert.equal(await itemCount(a.workspaceId), 6);
  assert.equal(await itemCount(b.workspaceId), 1);
  // Unknown and rotated addresses reach no one and store nothing.
  assert.deepEqual(await (await deliver([`${generateLocalPart()}@${DOMAIN}`], issue('nobody'))).json(), { delivered: 0 });
  assert.equal((await sql`select 1 from item where source_item_id = 'nobody'`.execute(t.systemDb)).rows.length, 0);
  // Items that are not newsletters are refused for good.
  assert.equal((await deliver([a.address], issue('note', { sourcePlatform: 'reddit' }))).status, 422);
  assert.equal((await deliver([a.address], { nonsense: true })).status, 422);
  assert.equal((await post('/api/v1/inbound/message', { recipients: [], item: issue('x') })).status, 400);

  // The next edition has the entries, summarized from their own text with no model and no fetch.
  const enrich = enrichFor(await deadUrl());
  const entries = (await sql<{ id: string }>`select id from item where thread_root = 'digest-1'`.execute(t.systemDb)).rows;
  assert.equal(entries.length, 4);
  for (const entry of entries) assert.equal(await runArticleSummary(t.systemDb, entry.id, enrich), 'done');
  const built = await buildEditionForWorkspace(t.systemDb, a.workspaceId, '2026-11-20', { dryRun: true, waitMs: 0, enrichConfig: enrich, linkSecret: '', publicBaseUrl: 'http://127.0.0.1' });
  assert.ok(built?.html);
  for (const title of ['Appliance maker opens a spare parts program', 'Harbour ferry timetable adds an early crossing', 'City tests painted bus lanes on two avenues'])
    assert.ok(built.html.includes(title), title);
  const builtOther = await buildEditionForWorkspace(t.systemDb, b.workspaceId, '2026-11-20', { dryRun: true, waitMs: 0, enrichConfig: enrich, linkSecret: '', publicBaseUrl: 'http://127.0.0.1' });
  assert.ok(!builtOther?.html?.includes('Appliance maker'), 'the other workspace gets none of it');
});

test('a forwarded newsletter is the same item as the same message from the IMAP bridge, and shares its source', async () => {
  const r = await signedIn(t, 'Forwarding with IMAP');
  // The workspace already has its newsletters source from an IMAP connection.
  const imapSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id)
    values ('imap', 'email', 'newsletters', 'personal', ${r.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const address = await createAddress(t.systemDb, r.workspaceId, r.userId);
  assert.equal(address.sourceId, imapSource);
  await deliver([`${address.localPart}@${DOMAIN}`], issue('shared-id', { provenance: { fetchedVia: 'forwarding' } }));
  // The same Message-ID arriving over IMAP is the same item.
  const { ingestPersonal } = await import('../src/ingest.ts');
  const outcome = await ingestPersonal({ appDb: t.appDb, userId: r.userId, workspaceId: r.workspaceId, sourceId: imapSource,
    items: [issue('shared-id', { provenance: { fetchedVia: 'imap' } })] });
  assert.deepEqual([outcome.accepted, outcome.updated], [0, 1]);
  assert.equal(await itemCount(r.workspaceId), 1);
  assert.equal((await sql`select id from source where owner_workspace_id = ${r.workspaceId} and key = 'newsletters'`.execute(t.systemDb)).rows.length, 1);
});

test('forwarding confirmations show to that workspace only, keep their text, are not newsletters, and expire', async () => {
  const a = await reader('Forwarding confirm A');
  const b = await reader('Forwarding confirm B');
  assert.equal((await deliver([a.address], confirmation('confirm-1'))).status, 200);
  assert.equal((await deliver([a.address], issue('news-1'))).status, 200);
  // Look-alikes are not confirmations: an unknown sender, or a known sender with another subject.
  await deliver([a.address], issue('spoof', { title: 'Gmail Forwarding Confirmation - act now', actor: { name: 'X', handle: 'billing@example.test' }, content: 'Click here to win.' }));
  await deliver([a.address], issue('google-news', { title: 'Your weekly digest', actor: { name: 'G', handle: 'news@google.com' } }));

  const page = await a.browser.get('/sources/newsletters');
  assert.match(page, /Forwarding confirmation: Gmail Forwarding Confirmation/);
  assert.match(page, /Confirmation code: 123456789/);
  assert.match(page, /Synthetic issue news-1/, 'every message is listed by sender, subject and time');
  assert.match(page, /<p>The sender, subject, and time of the last messages sent to this address are kept for 7 days\./, 'the retention sentence is a complete sentence with a serial comma');
  assert.match(page, /editor@example\.test/);
  assert.doesNotMatch(page, /Issue news-1: invented words/, 'a newsletter\'s text is never shown here');
  assert.doesNotMatch(page, /Click here to win/, 'text is kept only for recognised confirmations');
  assert.doesNotMatch(page, /<a [^>]*href="[^"]*(?:123456789|example\.test)/, 'nothing in a message becomes a link');
  assert.equal((await sql`select 1 from item where source_item_id = 'confirm-1'`.execute(t.systemDb)).rows.length, 0, 'a confirmation is not a newsletter');
  assert.equal((await sql`select 1 from item where source_item_id in ('news-1', 'spoof', 'google-news')`.execute(t.systemDb)).rows.length, 3);

  // Another workspace sees none of it, in the page or through row-level security.
  const other = await b.browser.get('/sources/newsletters');
  assert.doesNotMatch(other, /Confirmation code|Synthetic issue|editor@example\.test|Gmail Forwarding/);
  const visible = (workspace: Reader) => withUserScope(t.appDb, workspace.userId, workspace.workspaceId,
    async db => (await sql<{ n: number }>`select count(*)::int as n from forwarding_message`.execute(db)).rows[0]!.n);
  assert.equal(await visible(a), 4);
  assert.equal(await visible(b), 0);
  assert.equal(await withUserScope(t.appDb, b.userId, b.workspaceId,
    async db => (await sql`select 1 from forwarding_address where workspace_id = ${a.workspaceId}`.execute(db)).rows.length), 0);
  await assert.rejects(withUserScope(t.appDb, a.userId, a.workspaceId, db => sql`delete from forwarding_message`.execute(db)), /permission denied/, 'the page cannot write');

  // What is stored is the sender, subject, time and the confirmation text; nothing else.
  const rows = (await sql<{ subject: string; confirmation_text: string | null }>`select subject, confirmation_text from forwarding_message where workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows;
  assert.deepEqual(rows.filter(r => r.confirmation_text !== null).map(r => r.subject), ['Gmail Forwarding Confirmation - Receive Mail from reader@example.test']);
  assert.equal(JSON.stringify(rows).includes('invented words'), false);

  // After 7 days a message is gone from the page at once and is purged by housekeeping.
  await sql`update forwarding_message set received_at = now() - interval '8 days' where workspace_id = ${a.workspaceId} and message_key = 'confirm-1'`.execute(t.systemDb);
  const later = await a.browser.get('/sources/newsletters');
  assert.doesNotMatch(later, /Confirmation code/);
  assert.match(later, /Synthetic issue news-1/);
  assert.equal(await purgeExpiredForwardingMessages(t.systemDb), 1);
  await sql`update forwarding_message set received_at = now() - interval '8 days' where workspace_id = ${a.workspaceId}`.execute(t.systemDb);
  assert.equal((await runMaintenance(t.systemDb)).forwardingPurged, 3);
  assert.match(await a.browser.get('/sources/newsletters'), /Nothing has arrived yet/);

  // Only the last few are kept, and rotation deletes them.
  for (let i = 0; i < MESSAGES_KEPT + 4; i++) await deliver([a.address], issue(`many-${i}`));
  assert.equal(await visible(a), MESSAGES_KEPT);
  await a.browser.post('/newsletters/forwarding/rotate', {}, a.csrf);
  assert.equal((await sql`select 1 from forwarding_message where workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows.length, 0, 'deleted on rotation');
  await deliver([b.address], issue('b-1'));
  await b.browser.post('/newsletters/forwarding/disable', {}, b.csrf);
  assert.equal((await sql`select 1 from forwarding_message where workspace_id = ${b.workspaceId}`.execute(t.systemDb)).rows.length, 0, 'deleted when turned off');
});

test('confirmations are recognised conservatively', () => {
  assert.equal(looksLikeConfirmation('forwarding-noreply@google.com', 'Gmail Forwarding Confirmation - Receive Mail from a@example.test'), true);
  assert.equal(looksLikeConfirmation('noreply@fastmail.com', 'Confirm your forwarding address'), true);
  assert.equal(looksLikeConfirmation('no-reply@verify.proton.me', 'Verify your forwarding address'), true, 'a subdomain of a known sender');
  assert.equal(looksLikeConfirmation('FORWARDING-NOREPLY@GOOGLE.COM', 'Gmail Forwarding Confirmation'), true);
  assert.equal(looksLikeConfirmation('forwarding-noreply@google.com', 'Your weekly digest'), false, 'a known sender with another subject');
  assert.equal(looksLikeConfirmation('news@example.test', 'Gmail Forwarding Confirmation'), false, 'an unknown sender');
  assert.equal(looksLikeConfirmation('x@evilgoogle.com', 'Gmail Forwarding Confirmation'), false, 'not a subdomain, only a suffix');
  assert.equal(looksLikeConfirmation('x@google.com.example.test', 'Gmail Forwarding Confirmation'), false);
  assert.equal(looksLikeConfirmation('', 'Forwarding confirmation'), false);
  assert.equal(looksLikeConfirmation(null, null), false);
});

test('quotas apply to forwarded newsletters as they do to IMAP ones', async () => {
  const r = await reader('Forwarding quota');
  await sql`insert into instance_setting(key, value) values ('feature.quotas', 'true'::jsonb) on conflict (key) do update set value = excluded.value`.execute(t.systemDb);
  try {
    await createPlan(t.systemDb, `fwd-${process.pid}`, { newsletters_per_day: 1 });
    await assignPlan(t.systemDb, r.workspaceId, `fwd-${process.pid}`);
    assert.equal((await deliver([r.address], issue('within'))).status, 200);
    assert.equal((await deliver([r.address], issue('over'))).status, 200, 'still accepted: the sender is not told');
    const held = (await sql<{ source_item_id: string; reason: string }>`select i.source_item_id, q.reason from quota_exclusion q join item i on i.id = q.item_id
      where q.workspace_id = ${r.workspaceId}`.execute(t.systemDb)).rows;
    assert.deepEqual(held, [{ source_item_id: 'over', reason: 'newsletters' }], 'stored, but left out of today\'s edition');
    assert.equal(await itemCount(r.workspaceId), 2);
  } finally {
    await sql`delete from instance_setting where key = 'feature.quotas'`.execute(t.systemDb);
  }
  const free = await reader('Forwarding no quota');
  await deliver([free.address], issue('a')); await deliver([free.address], issue('b'));
  assert.equal((await sql`select 1 from quota_exclusion where workspace_id = ${free.workspaceId}`.execute(t.systemDb)).rows.length, 0, 'quotas off: nothing held');
});

test('the address and its messages are deleted with the workspace, and a shared workspace keeps its address', async () => {
  const r = await reader('Forwarding delete');
  await deliver([r.address], confirmation('gone'));
  await deliver([r.address], issue('gone-news'));
  const addressId = (await currentAddress(t.systemDb, r.workspaceId))!.id;
  const outcome = await deleteAccount(t.systemDb, r.userId);
  assert.equal(outcome.ok, true);
  for (const table of ['forwarding_address', 'forwarding_message']) {
    assert.equal((await sql.raw(`select 1 from ${table} where workspace_id = '${r.workspaceId}'`).execute(t.systemDb)).rows.length, 0, table);
  }
  assert.equal((await sql`select 1 from forwarding_address where id = ${addressId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal(await active(r.address), false);
  assert.equal(await itemCount(r.workspaceId), 0);

  // In a shared workspace, the member who made the address can leave and the address keeps working.
  const owner = await reader('Forwarding shared');
  const colleague = (await sql<{ id: string }>`insert into app_user(workspace_id, handle) values (${owner.workspaceId}, 'colleague') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into membership(workspace_id, user_id, role) values (${owner.workspaceId}, ${colleague}, 'member')`.execute(t.systemDb);
  assert.equal((await deleteAccount(t.systemDb, owner.userId)).ok, true);
  const kept = (await sql<{ user_id: string | null }>`select user_id from forwarding_address where workspace_id = ${owner.workspaceId}`.execute(t.systemDb)).rows;
  assert.deepEqual(kept, [{ user_id: null }], 'the creator is cleared, the address stays');
  assert.equal(await active(owner.address), true);
  assert.equal((await deliver([owner.address], issue('shared-mail'))).status, 200, 'delivery is scoped to a remaining member');
  assert.equal(await itemCount(owner.workspaceId), 1);
});

test('the account export includes forwarded newsletters and leaves the address out', async () => {
  const r = await reader('Forwarding export');
  await deliver([r.address], issue('exported-1', { title: 'An exported forwarded issue' }));
  const exported = await exportAccount(t.systemDb, r.workspaceId, r.userId);
  const chunks: Buffer[] = [];
  for await (const chunk of exported.chunks) chunks.push(Buffer.from(chunk));
  const files = readZip(Buffer.concat(chunks), { maxZipBytes: 1 << 26, maxEntries: 5000, maxEntryBytes: 1 << 25, maxTotalBytes: 1 << 28 });
  const newsletters = JSON.parse(files.get('newsletters.json')!.toString('utf8')) as { connection: unknown; items: Array<{ title: string }> };
  assert.equal(newsletters.connection, null);
  assert.deepEqual(newsletters.items.map(item => item.title), ['An exported forwarded issue']);
  for (const [name, content] of files) assert.equal(content.toString('utf8').includes(r.local), false, `${name} holds no forwarding address`);
});

test('Today counts forwarding as connected newsletters', async () => {
  const r = await signedIn(t, 'Forwarding today');
  assert.match(await r.browser.get('/today'), /Add your sources/);
  await r.browser.post('/newsletters/forwarding/create', {}, r.csrf);
  const after = await r.browser.get('/today');
  assert.match(after, /Make your first edition/);
  assert.match(after, /newsletters connected/);
  assert.match(await r.browser.get('/start/sources'), /Newsletters[\s\S]*?Connected/);
});

test('a message has one recipient: the core refuses a list, so a 250 never covers a recipient that got nothing', async () => {
  const a = await reader('Forwarding one A');
  const b = await reader('Forwarding one B');
  assert.equal((await deliver([a.address, b.address], issue('two-recipients'))).status, 400);
  assert.equal(await itemCount(a.workspaceId) + await itemCount(b.workspaceId), 0);
  assert.equal((await deliver([a.address], issue('one-recipient'))).status, 200);
});

async function untilPending(promise: Promise<unknown>, ms = 300): Promise<boolean> {
  const marker = Symbol('pending');
  return (await Promise.race([promise.then(() => 'settled', () => 'settled'), new Promise(resolve => setTimeout(() => resolve(marker), ms))])) === marker;
}

test('a rotation that starts while a message is being delivered waits for it, and the old address is dead afterwards', async () => {
  const a = await reader('Forwarding race A');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let locked!: () => void;
  const lockTaken = new Promise<void>(resolve => { locked = resolve; });
  const delivery = deliverInbound(t, DOMAIN, [a.address], issue('in-flight'), undefined, { afterLock: async () => { locked(); await held; } });
  await lockTaken;                                     // the delivery holds its lock on the address
  const rotation = rotateAddress(t.systemDb, a.workspaceId, a.userId);
  assert.equal(await untilPending(rotation), true, 'the rotation waits for the delivery to finish');
  release();
  assert.deepEqual(await delivery, { delivered: 1 }, 'the message that was in flight arrives');
  const fresh = await rotation;
  assert.equal(await itemCount(a.workspaceId), 1);
  assert.equal(await resolveRecipient(t.systemDb, a.address, DOMAIN), null, 'the old address is dead once the rotation has returned');
  assert.deepEqual(await deliverInbound(t, DOMAIN, [a.address], issue('after-rotation')), { delivered: 0 });
  assert.equal(await itemCount(a.workspaceId), 1, 'nothing was stored for the old address');
  assert.deepEqual(await deliverInbound(t, DOMAIN, [`${fresh.localPart}@${DOMAIN}`], issue('to-the-new-one')), { delivered: 1 });
});

test('a rotation or turning off that finishes first delivers nothing, and stores nothing', async () => {
  const a = await reader('Forwarding race B');
  await rotateAddress(t.systemDb, a.workspaceId, a.userId);
  assert.deepEqual(await deliverInbound(t, DOMAIN, [a.address], issue('too-late')), { delivered: 0 });
  const current = (await currentAddress(t.systemDb, a.workspaceId))!;
  assert.equal(await disableAddress(t.systemDb, a.workspaceId), true);
  assert.deepEqual(await deliverInbound(t, DOMAIN, [`${current.localPart}@${DOMAIN}`], issue('too-late-2')), { delivered: 0 });
  assert.equal(await itemCount(a.workspaceId), 0);
  assert.equal((await sql`select 1 from forwarding_message where workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows.length, 0);
});

test('concurrent deliveries and rotations never leave an item behind an old address', async () => {
  const a = await reader('Forwarding race C');
  let address = a.address;
  for (let round = 0; round < 6; round++) {
    const before = await itemCount(a.workspaceId);
    const old = address;
    const attempts = [1, 2, 3].map(n => deliverInbound(t, DOMAIN, [old], issue(`round-${round}-${n}`)));
    const rotation = rotateAddress(t.systemDb, a.workspaceId, a.userId);
    const delivered = (await Promise.all(attempts)).reduce((sum, r) => sum + r.delivered, 0);
    address = `${(await rotation).localPart}@${DOMAIN}`;
    assert.equal(await itemCount(a.workspaceId) - before, delivered, 'every delivery that said 1 stored its item, and the others stored nothing');
    assert.deepEqual(await deliverInbound(t, DOMAIN, [old], issue(`late-${round}`)), { delivered: 0 });
  }
});

test('a message with a NUL character is refused with 422 (and by the ingest schema), never a 500', async () => {
  const a = await reader('Forwarding NUL');
  for (const field of ['content', 'title'] as const) {
    const response = await deliver([a.address], issue(`nul-${field}`, { [field]: 'before\u0000after' }));
    assert.equal(response.status, 422, field);
  }
  assert.equal((await deliver([a.address], issue('nul-actor', { actor: { name: 'A\u0000B', handle: 'editor@example.test' } }))).status, 422);
  assert.equal(await itemCount(a.workspaceId), 0);
  assert.equal((await sql`select 1 from forwarding_message where workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  // The ordinary ingest route refuses it per item too, instead of failing the whole request with a 500.
  const device = await makeToken(t.systemDb, { workspaceSlug: a.slug, userHandle: a.handle, name: 'NUL device', scopes: ['ingest'] });
  const response = await app().request('/api/v1/ingest', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ source: 'imap', items: [issue('nul-ingest', { content: 'x\u0000y' }), issue('fine-ingest')] }) });
  assert.ok(response.status < 500, `status ${response.status}`);
  const result = await response.json() as { rejected: number; accepted: number };
  assert.equal(result.rejected, 1);
  assert.equal((await sql`select 1 from item where source_item_id = 'nul-ingest'`.execute(t.systemDb)).rows.length, 0);
  // A literal backslash-u0000 in text is not a NUL and is accepted.
  assert.equal((await deliver([a.address], issue('literal', { content: 'the text \\u0000 is just characters' }))).status, 200);
});

test('a link-only HTML confirmation keeps its destination as plain text for that workspace only', async () => {
  const a = await reader('Forwarding link A');
  const b = await reader('Forwarding link B');
  const htmlOnly = issue('link-confirmation', {
    title: 'Gmail Forwarding Confirmation - Receive Mail from reader@example.test', actor: { name: 'Gmail Team', handle: 'forwarding-noreply@google.com' },
    content: 'To confirm click here',
  });
  const body = { recipients: [a.address], item: htmlOnly, confirmationText: 'To confirm click here (https://confirm.example.test/c?t=abc123&x=<b>)' };
  assert.equal((await post('/api/v1/inbound/message', body)).status, 200);
  const page = await a.browser.get('/sources/newsletters');
  assert.match(page, /click here \(https:\/\/confirm\.example\.test\/c\?t=abc123&amp;x=&lt;b&gt;\)/, 'shown escaped, as text');
  assert.doesNotMatch(page, /<a [^>]*href="https:\/\/confirm\.example\.test/, 'not a link');
  assert.doesNotMatch(page, /<b>\)/);
  assert.doesNotMatch(await b.browser.get('/sources/newsletters'), /confirm\.example\.test|abc123/);
  // The extra text is kept only for recognised confirmations: a look-alike sender's is dropped.
  const spoof = { recipients: [a.address], item: issue('link-spoof', { actor: { name: 'X', handle: 'x@example.test' } }), confirmationText: 'secret-lookalike-text' };
  assert.equal((await post('/api/v1/inbound/message', spoof)).status, 200);
  assert.equal((await sql`select 1 from forwarding_message where confirmation_text like '%secret-lookalike-text%'`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from item where source_item_id = 'link-confirmation'`.execute(t.systemDb)).rows.length, 0, 'still not a newsletter');
});

/** Terminate the backend that holds the shared advisory lock inside this test's own scratch database, nothing else. */
async function terminateLockHolder(): Promise<boolean> {
  const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: t.name });
  await admin.connect();
  try {
    const pids = (await admin.query(`select distinct a.pid from pg_stat_activity a join pg_locks l on l.pid = a.pid
      where a.datname = current_database() and a.pid <> pg_backend_pid() and l.locktype = 'advisory' and l.mode = 'ShareLock' and l.granted`)).rows.map(r => Number(r.pid));
    assert.ok(pids.length > 0, 'a backend holds the shared address lock');
    for (const pid of pids) assert.equal((await admin.query('select pg_terminate_backend($1) as ok', [pid])).rows[0].ok, true);
    return true;
  } finally { await admin.end(); }
}

for (const kind of ['newsletter', 'confirmation'] as const) {
  test(`if the connection holding the address lock dies mid-delivery, nothing is written, even after the rotation (${kind})`, async () => {
    const a = await reader(`Forwarding lock loss ${kind}`);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>(resolve => { locked = resolve; });
    const message = kind === 'newsletter' ? issue('lock-loss') : confirmation('lock-loss');
    const delivery = deliverInbound(t, DOMAIN, [a.address], message, undefined, { afterLock: async () => { locked(); await held; } })
      .then(result => ({ result }), error => ({ error }));
    await lockTaken;
    await terminateLockHolder();
    await rotateAddress(t.systemDb, a.workspaceId, a.userId);    // the lock is gone, so the rotation goes through
    release();
    const outcome = await delivery;
    assert.ok('error' in outcome, 'the delivery failed, so the bridge answers 4xx and the sender retries');
    assert.equal(await itemCount(a.workspaceId), 0, 'no item was committed after the rotation');
    assert.equal((await sql`select 1 from forwarding_message where workspace_id = ${a.workspaceId}`.execute(t.systemDb)).rows.length, 0, 'and no message row');
    // The retry (to the same, now rotated, address) is told there is no such address and stores nothing.
    assert.deepEqual(await deliverInbound(t, DOMAIN, [a.address], message), { delivered: 0 });
    assert.equal(await itemCount(a.workspaceId), 0);
  });
}

/** Which backend this connection is, and whether it holds the shared advisory lock on an address. */
const lockState = async (db: Kysely<Database>) =>
  (await sql<{ pid: number; held: boolean }>`select pg_backend_pid() as pid, exists(select 1 from pg_locks
    where locktype = 'advisory' and mode = 'ShareLock' and granted and pid = pg_backend_pid()) as held`.execute(db)).rows[0]!;

for (const kind of ['newsletter', 'confirmation'] as const) {
  test(`the address lock is held by the same connection that writes the item and the record (${kind})`, async () => {
    const a = await reader(`Forwarding one backend ${kind}`);
    const seen: Record<string, { pid: number; held: boolean }> = {};
    const message = kind === 'newsletter' ? issue('one-backend') : confirmation('one-backend');
    assert.deepEqual(await deliverInbound(t, DOMAIN, [a.address], message, undefined, {
      afterLock: async db => { seen.lock = await lockState(db); },
      beforeRecord: async db => { seen.record = await lockState(db); },
    }), { delivered: 1 });
    assert.equal(seen.lock!.held, true, 'the guard holds the lock');
    assert.equal(seen.record!.held, true, 'the connection that writes the record holds the lock');
    assert.equal(seen.record!.pid, seen.lock!.pid, 'and it is the same backend: the lock is not in a transaction of its own');
    if (kind === 'newsletter') assert.equal(await itemCount(a.workspaceId), 1);
  });
}

test('the record is written in the delivery transaction as lf_app, for its own workspace and address only', async () => {
  const a = await reader('Forwarding record scope A');
  const b = await reader('Forwarding record scope B');
  const ours = (await currentAddress(t.systemDb, a.workspaceId))!;
  const theirs = (await currentAddress(t.systemDb, b.workspaceId))!;
  const insert = (workspaceId: string, addressId: string) => withUserScope(t.appDb, a.userId, a.workspaceId,
    db => sql`insert into forwarding_message(address_id, workspace_id, message_key, sender, subject) values (${addressId}, ${workspaceId}, 'k', 's', 'x')`.execute(db));
  await insert(a.workspaceId, ours.id);                                              // its own address: allowed
  await assert.rejects(insert(b.workspaceId, theirs.id), /row-level security/);       // another workspace's: refused
  await assert.rejects(insert(a.workspaceId, theirs.id), /row-level security/);       // its own workspace, someone else's address: refused
  await assert.rejects(withUserScope(t.appDb, a.userId, a.workspaceId, db => sql`update forwarding_message set subject = 'y'`.execute(db)), /permission denied/);
  await assert.rejects(withUserScope(t.appDb, a.userId, a.workspaceId, db => sql`delete from forwarding_message`.execute(db)), /permission denied/);
  await assert.rejects(withUserScope(t.appDb, a.userId, a.workspaceId, db => sql`insert into forwarding_address(workspace_id, source_id, local_part) values (${a.workspaceId}, ${ours.sourceId}, 'abcdefghjkmnpqrstuvw')`.execute(db)), /permission denied/);
});

test('replacing and turning off ask first, name the address, and a refusal changes nothing', async () => {
  const a = await reader('Forwarding confirm');
  const before = shownAddress(await a.browser.get('/sources/newsletters'));
  for (const [path, title, danger] of [
    ['rotate', 'Replace your forwarding address?', 'Make a new address'],
    ['disable', 'Turn off forwarding?', 'Turn off forwarding'],
  ] as const) {
    const page = await a.browser.get(`/newsletters/forwarding/${path}`);
    assert.match(page, new RegExp(`<h1 class="page-title">${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</h1>`));
    assert.match(page, new RegExp(`<code>${before}</code>`), 'names the address');
    assert.match(page, new RegExp(`action="/newsletters/forwarding/${path}"`));
    assert.match(page, new RegExp(`<button class="btn btn--danger">${danger}</button>`));
    assert.match(page, /<a class="btn btn--text" href="\/sources\/newsletters#forwarding">/, 'one way out');
    assert.match(page, /<nav class="nav"[\s\S]*?href="\/sources" aria-current="page"/, 'Sources stays marked on the confirmation');
  }
  assert.equal(shownAddress(await a.browser.get('/sources/newsletters')), before, 'asking changed nothing');
  await a.browser.post('/newsletters/forwarding/disable', {}, a.csrf);
  assert.equal((await a.browser.request('/newsletters/forwarding/rotate')).status, 303, 'nothing to replace once it is off');
  assert.equal((await a.browser.request('/newsletters/forwarding/disable')).status, 303);
});
