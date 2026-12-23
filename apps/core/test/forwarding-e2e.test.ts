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
  const address = /<code id="forwarding-address">([^<]+)<\/code>/.exec(await r.browser.get('/sources'))![1]!;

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
  assert.match(await r.browser.get('/sources'), /Daily Workshop Digest/, 'the page lists the message');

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
  // The bridge may still remember the old address for a minute; the core has already dropped it, so DATA is refused.
  const stale = await Smtp.open();
  await stale.command('EHLO client.example.test');
  await stale.command('MAIL FROM:<editor@example.test>');
  const staleRcpt = await stale.command(`RCPT TO:<${address}>`);
  if (staleRcpt.code === 250) {
    assert.equal((await stale.command('DATA')).code, 354);
    stale['socket'].write(mime('e2e-stale', 'Stale', 'Sent to a rotated address.') .replace(/\n/g, '\r\n') + '\r\n.\r\n');
    assert.equal((await stale.reply()).code, 550);
  } else assert.equal(staleRcpt.code, 550);
  refused.close(); stale.close();
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from item`.execute(t.systemDb)).rows[0]!.n), before);
  assert.equal((await sql`select 1 from item where source_item_id = (select encode(sha256('<e2e-stale@example.test>'::bytea), 'hex'))`.execute(t.systemDb)).rows.length, 0);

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
