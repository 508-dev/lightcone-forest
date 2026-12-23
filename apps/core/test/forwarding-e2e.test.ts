// End to end (#23): a newsletter sent over SMTP to a forwarding address, through the real inbound
// bridge process (python3, standard library) into a test core, ends up in the next edition.
// Everything listens on loopback ports chosen by the system; the mail is synthetic.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, waitFor, deadUrl, enrichFor } from './run-fixtures.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { generateLocalPart } from '../src/forwarding/address.ts';
import { runArticleSummary } from '../src/enrich/article-summary.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';

const DOMAIN = 'in.example.net';
const TOKEN = 'synthetic-inbound-token-0123456789abcdef';
const bridgePath = fileURLToPath(new URL('../../../bridges/inbound/bridge.py', import.meta.url));
const digest = readFileSync(new URL('./fixtures/newsletters/sections.html', import.meta.url), 'utf8');
const saved = { domain: process.env.LF_INBOUND_DOMAIN, token: process.env.LF_INBOUND_TOKEN };
const shownAddress = (html: string): string => /<code id="forwarding-address">([\s\S]*?)<\/code>/.exec(html)?.[1]?.replace(/<wbr>/g, '') ?? '';

let t: TestDb;
let core: ReturnType<typeof serve>;
let coreUrl: string;
let bridge: ChildProcessByStdio<null, Readable, Readable>;
let bridgePort: number;
let bridgeOutput = '';

before(async () => {
  process.env.LF_INBOUND_DOMAIN = DOMAIN;
  process.env.LF_INBOUND_TOKEN = TOKEN;
  t = await setupTestDb();
  core = serve({ fetch: createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb }).fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise(resolve => core.once('listening', resolve));
  coreUrl = `http://127.0.0.1:${(core.address() as { port: number }).port}`;
  bridge = spawn('python3', ['-B', bridgePath], { stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: process.env.PATH ?? '', LF_INBOUND_DOMAIN: DOMAIN, LF_INBOUND_TOKEN: TOKEN, LF_INBOUND_CORE_URL: coreUrl,
    LF_INBOUND_BIND: '127.0.0.1', LF_INBOUND_PORT: '0' } });
  bridge.stderr.on('data', chunk => { bridgeOutput += chunk; });
  bridgePort = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the bridge did not start')), 15_000);
    bridge.stdout.on('data', chunk => {
      bridgeOutput += chunk;
      const start = /"event":"start","port":(\d+)/.exec(bridgeOutput);
      if (start) { clearTimeout(timer); resolve(Number(start[1])); }
    });
    bridge.once('exit', () => { clearTimeout(timer); reject(new Error(`the bridge exited: ${bridgeOutput}`)); });
  });
});
after(async () => {
  if (bridge && bridge.exitCode === null) {
    bridge.kill('SIGTERM');
    await new Promise(resolve => bridge.once('exit', resolve));
  }
  if (core) await new Promise(resolve => { core.close(resolve); (core as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); });
  for (const [name, value] of [['LF_INBOUND_DOMAIN', saved.domain], ['LF_INBOUND_TOKEN', saved.token]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  if (t) await teardownTestDb(t);
});

/** A tiny SMTP client: one command, one (possibly multi-line) reply. */
class Smtp {
  private socket: Socket;
  private buffer = '';
  private waiting: (() => void) | null = null;
  private constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', chunk => { this.buffer += chunk; this.waiting?.(); });
    socket.on('close', () => this.waiting?.());
  }
  static async open(): Promise<Smtp> {
    const socket = connect({ host: '127.0.0.1', port: bridgePort });
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    const client = new Smtp(socket);
    assert.equal((await client.reply()).code, 220);
    return client;
  }
  async reply(): Promise<{ code: number; text: string }> {
    for (;;) {
      const lines = this.buffer.split('\r\n');
      const complete = lines.findIndex(line => /^\d{3} /.test(line));
      if (complete !== -1) {
        const taken = lines.slice(0, complete + 1);
        this.buffer = lines.slice(complete + 1).join('\r\n');
        return { code: Number(taken.at(-1)!.slice(0, 3)), text: taken.join('\n') };
      }
      if (this.socket.destroyed) return { code: 0, text: 'closed' };
      await new Promise<void>(resolve => { this.waiting = resolve; setTimeout(resolve, 15_000).unref(); });
    }
  }
  async command(line: string) { this.socket.write(`${line}\r\n`); return this.reply(); }
  async send(to: string[], message: string) {
    assert.equal((await this.command('EHLO client.example.test')).code, 250);
    assert.equal((await this.command('MAIL FROM:<editor@example.test>')).code, 250);
    for (const address of to) assert.equal((await this.command(`RCPT TO:<${address}>`)).code, 250);
    assert.equal((await this.command('DATA')).code, 354);
    this.socket.write(message.replace(/^\./gm, '..').replace(/\r?\n/g, '\r\n') + '\r\n.\r\n');
    return this.reply();
  }
  close() { this.socket.destroy(); }
}

function mime(id: string, subject: string, body: string, html = false) {
  const encoded = Buffer.from(body).toString('base64').replace(/(.{76})/g, '$1\n');
  return ['From: Example Editor <editor@example.test>', 'To: reader@example.test', `Subject: ${subject}`, `Message-ID: <${id}@example.test>`,
    `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', `Content-Type: text/${html ? 'html' : 'plain'}; charset=utf-8`,
    'Content-Transfer-Encoding: base64', '', encoded].join('\n');
}

test('a newsletter sent over SMTP to the address appears in the next edition; others are refused at RCPT', { timeout: 120_000 }, async () => {
  const r = await signedIn(t, 'Forwarding e2e');
  assert.equal((await r.browser.post('/newsletters/forwarding/create', {}, r.csrf)).status, 303);
  const address = shownAddress(await r.browser.get('/sources/newsletters'));

  const smtp = await Smtp.open();
  const accepted = await smtp.send([address], mime('e2e-digest', 'Daily Workshop Digest', digest, true));
  assert.equal(accepted.code, 250, accepted.text);
  assert.equal((await smtp.command('QUIT')).code, 221);
  smtp.close();

  const issue = (await waitFor(async () => (await sql<{ source_item_id: string }>`select source_item_id from item where owner_workspace_id = ${r.workspaceId}
    and title = 'Daily Workshop Digest'`.execute(t.systemDb)).rows, rows => rows.length > 0))[0]!;
  const entries = (await sql<{ id: string }>`select id from item where owner_workspace_id = ${r.workspaceId} and thread_root = ${issue.source_item_id}`.execute(t.systemDb)).rows;
  assert.equal(entries.length, 4, 'the link digest was split into its entries');
  assert.equal((await sql`select 1 from item where owner_workspace_id = ${r.workspaceId} and content_html is not null`.execute(t.systemDb)).rows.length, 0, 'no HTML stored');
  assert.match(await r.browser.get('/sources/newsletters'), /Daily Workshop Digest/, 'the page lists the message');

  const enrich = enrichFor(await deadUrl());
  for (const entry of entries) assert.equal(await runArticleSummary(t.systemDb, entry.id, enrich), 'done');
  const day = (await sql<{ day: string }>`select (published_at at time zone 'UTC')::date::text as day from item where id = ${entries[0]!.id}`.execute(t.systemDb)).rows[0]!.day;
  const built = await buildEditionForWorkspace(t.systemDb, r.workspaceId, day, { dryRun: true, waitMs: 0, enrichConfig: enrich, linkSecret: '', publicBaseUrl: 'http://127.0.0.1' });
  assert.ok(built?.html?.includes('Appliance maker opens a spare parts program'), 'the forwarded newsletter is in the edition');

  // An unknown address and a rotated one get 550 at RCPT, and nothing is stored for them.
  const before = Number((await sql<{ n: number }>`select count(*)::int as n from item`.execute(t.systemDb)).rows[0]!.n);
  const refused = await Smtp.open();
  await refused.command('EHLO client.example.test');
  await refused.command('MAIL FROM:<editor@example.test>');
  assert.equal((await refused.command(`RCPT TO:<${generateLocalPart()}@${DOMAIN}>`)).code, 550);
  assert.equal((await refused.command('RCPT TO:<someone@elsewhere.example.test>')).code, 550);
  assert.equal((await refused.command('DATA')).code, 503);
  await r.browser.post('/newsletters/forwarding/rotate', {}, r.csrf);
  // Nothing about a "yes" is remembered, so the rotated address is refused at the very next RCPT.
  const stale = await Smtp.open();
  await stale.command('EHLO client.example.test');
  await stale.command('MAIL FROM:<editor@example.test>');
  assert.equal((await stale.command(`RCPT TO:<${address}>`)).code, 550);
  refused.close(); stale.close();
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from item`.execute(t.systemDb)).rows[0]!.n), before);

  // The bridge logged connections by reply code only.
  for (const secret of [address.split('@')[0]!, 'Daily Workshop', 'editor@example.test', 'Appliance maker', TOKEN, '127.0.0.1:']) {
    assert.equal(bridgeOutput.includes(secret), false, `the bridge log holds no ${secret}`);
  }
  assert.match(bridgeOutput, /"event":"connection","outcome":"quit"/);
});

test('with the core down, the bridge answers 4xx so the sender retries', { timeout: 60_000 }, async () => {
  const dead = await deadUrl();
  const port = new URL(dead).port;
  const process2 = spawn('python3', ['-B', bridgePath], { stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: process.env.PATH ?? '', LF_INBOUND_DOMAIN: DOMAIN, LF_INBOUND_TOKEN: TOKEN, LF_INBOUND_CORE_URL: `http://127.0.0.1:${port}`,
    LF_INBOUND_BIND: '127.0.0.1', LF_INBOUND_PORT: '0' } });
  try {
    let output = '';
    process2.stdout.on('data', chunk => { output += chunk; });
    const bridgeStarted = await waitFor(async () => /"event":"start","port":(\d+)/.exec(output), match => match !== null);
    const socket = connect({ host: '127.0.0.1', port: Number(bridgeStarted![1]) });
    socket.setEncoding('utf8');
    let received = '';
    socket.on('data', chunk => { received += chunk; });
    await new Promise<void>(resolve => socket.once('connect', resolve));
    socket.write('EHLO client.example.test\r\nMAIL FROM:<a@example.test>\r\n');
    socket.write(`RCPT TO:<${generateLocalPart()}@${DOMAIN}>\r\n`);
    await waitFor(async () => received, text => /\n451 4\.3\.0/.test(text));
    socket.destroy();
  } finally {
    process2.kill('SIGTERM');
    await new Promise(resolve => process2.once('exit', resolve));
  }
});

async function addressOf(r: Awaited<ReturnType<typeof signedIn>>) {
  assert.equal((await r.browser.post('/newsletters/forwarding/create', {}, r.csrf)).status, 303);
  return shownAddress(await r.browser.get('/sources/newsletters'));
}
const itemsOf = async (workspaceId: string) =>
  Number((await sql<{ n: number }>`select count(*)::int as n from item where owner_workspace_id = ${workspaceId}`.execute(t.systemDb)).rows[0]!.n);

test('mixed recipients: the second is deferred with 452 and the first is delivered alone', { timeout: 60_000 }, async () => {
  const a = await signedIn(t, 'Forwarding mixed A');
  const b = await signedIn(t, 'Forwarding mixed B');
  const [first, second] = [await addressOf(a), await addressOf(b)];
  const smtp = await Smtp.open();
  await smtp.command('EHLO client.example.test');
  await smtp.command('MAIL FROM:<editor@example.test>');
  assert.equal((await smtp.command(`RCPT TO:<${first}>`)).code, 250);
  const deferred = await smtp.command(`RCPT TO:<${second}>`);
  assert.equal(deferred.code, 452);
  assert.match(deferred.text, /4\.5\.3/);
  assert.equal((await smtp.command('DATA')).code, 354);
  smtp['socket'].write(mime('mixed-1', 'Mixed recipients', 'Only the first address got this.').replace(/\n/g, '\r\n') + '\r\n.\r\n');
  assert.equal((await smtp.reply()).code, 250);
  assert.equal(await itemsOf(a.workspaceId), 1);
  assert.equal(await itemsOf(b.workspaceId), 0, 'the deferred recipient got nothing, and was told to try again');
  assert.equal((await smtp.send([second], mime('mixed-1', 'Mixed recipients', 'Only the first address got this.'))).code, 250);
  assert.equal(await itemsOf(b.workspaceId), 1);
  smtp.close();
});

test('an address rotated between RCPT and the end of DATA is refused with 550 and stores nothing', { timeout: 60_000 }, async () => {
  const r = await signedIn(t, 'Forwarding rotate mid-transaction');
  const address = await addressOf(r);
  const smtp = await Smtp.open();
  await smtp.command('EHLO client.example.test');
  await smtp.command('MAIL FROM:<editor@example.test>');
  assert.equal((await smtp.command(`RCPT TO:<${address}>`)).code, 250);
  assert.equal((await smtp.command('DATA')).code, 354);
  await r.browser.post('/newsletters/forwarding/rotate', {}, r.csrf);
  smtp['socket'].write(mime('mid-rotation', 'Mid rotation', 'Sent while the address was being replaced.').replace(/\n/g, '\r\n') + '\r\n.\r\n');
  const reply = await smtp.reply();
  assert.equal(reply.code, 550, reply.text);
  assert.equal(await itemsOf(r.workspaceId), 0);
  assert.equal((await sql`select 1 from forwarding_message where workspace_id = ${r.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  smtp.close();
});

test('a NUL byte is refused with a permanent 554 by the bridge, and by the core when it is sent there directly', { timeout: 60_000 }, async () => {
  const r = await signedIn(t, 'Forwarding NUL e2e');
  const address = await addressOf(r);
  const smtp = await Smtp.open();
  const refused = await smtp.send([address], 'From: Example Editor <editor@example.test>\nSubject: Nul\nMessage-ID: <nul-1@example.test>\n\nbefore\u0000after');
  assert.equal(refused.code, 554, refused.text);
  assert.match(refused.text, /5\.6\.0/);
  assert.equal((await smtp.command('NOOP')).code, 250, 'the session is still in step');
  smtp.close();
  // Past the bridge (a bug or another client), the core answers 422, which the bridge maps to 554: never a 500 and a retry loop.
  const direct = await fetch(`${coreUrl}/api/v1/inbound/message`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ recipients: [address], item: { sourcePlatform: 'email', sourceId: 'nul-direct', type: 'article', title: 'Nul', content: 'a\u0000b' } }) });
  assert.equal(direct.status, 422);
  assert.equal(await itemsOf(r.workspaceId), 0);
});

test('an HTML-only confirmation keeps its link as plain text, and a multipart one prefers its plain part', { timeout: 60_000 }, async () => {
  const r = await signedIn(t, 'Forwarding confirm e2e');
  const address = await addressOf(r);
  const from = 'From: Gmail Team <forwarding-noreply@google.com>';
  const common = ['To: reader@example.test', 'Subject: Gmail Forwarding Confirmation - Receive Mail from reader@example.test', `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0'];
  const htmlOnly = [from, 'Message-ID: <confirm-html@example.test>', ...common, 'Content-Type: text/html; charset=utf-8', '',
    '<p>Reader asked to forward mail to you.</p><p><a href="https://confirm.example.test/c?t=html-token">click here</a> to confirm.</p>'].join('\n');
  const multipart = [from, 'Message-ID: <confirm-multi@example.test>', ...common, 'Content-Type: multipart/alternative; boundary="b1"', '',
    '--b1', 'Content-Type: text/plain; charset=utf-8', '', 'Your confirmation code is 424242. Or open https://confirm.example.test/c?t=plain-token', '',
    '--b1', 'Content-Type: text/html; charset=utf-8', '', '<p><a href="https://confirm.example.test/c?t=html-part-token">Confirm</a></p>', '--b1--', ''].join('\n');
  const smtp = await Smtp.open();
  assert.equal((await smtp.send([address], htmlOnly)).code, 250);
  assert.equal((await smtp.command('RSET')).code, 250);
  assert.equal((await smtp.send([address], multipart)).code, 250);
  smtp.close();
  const page = await r.browser.get('/sources/newsletters');
  assert.match(page, /click here \(https:\/\/confirm\.example\.test\/c\?t=html-token\)/, 'the HTML-only link is written out as text');
  assert.match(page, /Your confirmation code is 424242\. Or open https:\/\/confirm\.example\.test\/c\?t=plain-token/, 'the plain alternative is preferred');
  assert.doesNotMatch(page, /html-part-token/);
  assert.doesNotMatch(page, /<a [^>]*href="https:\/\/confirm\.example\.test/, 'never a link');
  assert.equal(await itemsOf(r.workspaceId), 0, 'confirmations are not newsletters');
  // Another workspace sees none of it.
  const other = await signedIn(t, 'Forwarding confirm other');
  assert.doesNotMatch(await other.browser.get('/sources/newsletters'), /html-token|424242/);
});
