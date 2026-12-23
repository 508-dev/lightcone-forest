import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth } from '../src/login-auth.ts';
import { readConfig } from '../src/config.ts';
import { DEMO_ACCOUNTS, DEMO_DEFAULT_TODAY, DEMO_PASSWORD, seedDemoDatabase } from '../src/demo/seed.ts';
import { createAddress } from '../src/forwarding/address.ts';
import { recordMessage } from '../src/forwarding/messages.ts';
import { localTime, localTimeShort } from '../src/server/ui/time.ts';
import { nextEditionText } from '../src/server/ui/schedule.ts';

const ISO_DAY = /\b\d{4}-\d{2}-\d{2}\b/;
const US_DATE = /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}\b/;
const AMPM = /\b(?:AM|PM)\b/;

/** Visible reader text, excluding code/pre, the technical trace and hidden elements; attributes are not in textContent. */
function visibleText(html: string): string {
  const document = new JSDOM(html).window.document;
  for (const el of document.querySelectorAll('script, style, code, pre, .why__raw, .trace, [hidden], template')) el.remove();
  return (document.body.textContent ?? '').replace(/\s+/g, ' ').trim();
}

test('localTime uses the shared editorial date formats', () => {
  assert.equal(localTime(new Date('2026-12-19T06:30:00Z'), 'UTC').value,
    '<time datetime="2026-12-19T06:30:00.000Z">Saturday 19 December 2026, 06:30 UTC</time>');
  assert.equal(localTimeShort(new Date('2026-12-19T06:30:00Z'), 'UTC').value,
    '<time datetime="2026-12-19T06:30:00.000Z">19 December, 06:30 UTC</time>');
  const next = nextEditionText({ enabled: true, timezone: 'UTC', next: { day: '2026-12-19', at: new Date('2026-12-19T06:30:00Z'), due: false } }, true).value;
  assert.equal(next, 'Next edition: <time datetime="2026-12-19T06:30:00.000Z">Saturday 19 December at 06:30</time>, the edition of Friday 18 December 2026.');
});

test('every management, Today and harness page shows editorial dates without ISO dates or AM/PM', async () => {
  const scratch = await setupTestDb();
  const savedEnv = { domain: process.env.LF_INBOUND_DOMAIN, token: process.env.LF_INBOUND_TOKEN };
  process.env.LF_INBOUND_DOMAIN = 'in.example.net';
  process.env.LF_INBOUND_TOKEN = 'synthetic-inbound-token-0123456789abcdef';
  try {
    const origin = 'http://127.0.0.1:47811';
    const config = { ...readConfig(), db: scratch.config, port: 47811, publicBaseUrl: origin };
    await seedDemoDatabase(scratch.systemDb, { databaseName: scratch.name, publicBaseUrl: origin, linkSecret: config.linkSecret });
    await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
      on conflict (key) do update set value=excluded.value`.execute(scratch.systemDb);
    const readerOwner = (await sql<{ workspace_id: string; id: string }>`
      select u.workspace_id, u.id from app_user u join workspace w on w.id=u.workspace_id where w.slug=${DEMO_ACCOUNTS.reader.slug}`.execute(scratch.systemDb)).rows[0]!;
    const address = await createAddress(scratch.systemDb, readerOwner.workspace_id, readerOwner.id);
    await recordMessage(scratch.systemDb, { addressId: address.id, workspaceId: readerOwner.workspace_id, key: 'date-test', sender: 'editor@example.test', subject: 'Forwarded newsletter', confirmationText: null });

    const app = createApp({ config, appDb: scratch.appDb, systemDb: scratch.systemDb }, {}, {
      jobsEnabled: true, now: () => new Date(`${DEMO_DEFAULT_TODAY}T22:00:00.000Z`),
    });
    const auth = createLoginAuth(scratch.systemDb);
    const tokens = new Map<string, string>();
    const cookieFor = async (account: string) => {
      if (!tokens.has(account)) {
        const outcome = await auth.loginAttempt(DEMO_ACCOUNTS[account as keyof typeof DEMO_ACCOUNTS].email, DEMO_PASSWORD);
        assert.equal(outcome.ok, true, `login ${account}`);
        if (outcome.ok) tokens.set(account, outcome.session.token);
      }
      return `lf_session=${tokens.get(account)}`;
    };
    const get = async (path: string, account: string) => {
      const response = await app.request(origin + path, { headers: { cookie: await cookieFor(account) } });
      assert.equal(response.status, 200, `${account} ${path}`);
      return response.text();
    };
    const editions = await get('/editions', 'reader');
    const latest = /href="\/editions\/([0-9a-f-]{36})"/.exec(editions)?.[1];
    assert.ok(latest, 'a latest edition link');
    const accounts = await get('/admin/accounts', 'admin');
    const accountPath = /href="(\/admin\/accounts\/[0-9a-f-]{36})"/.exec(accounts)?.[1];
    assert.ok(accountPath, 'an account detail link');

    const pages: Array<[string, string]> = [
      ['settings index', await get('/settings', 'reader')],
      ['edition settings', await get('/settings/edition', 'reader')],
      ['interests', await get('/settings/interests', 'reader')],
      ['delivery', await get('/settings/delivery', 'reader')],
      ['usage', await get('/settings/usage', 'reader')],
      ['sources', await get('/sources', 'reader')],
      ['social', await get('/sources/social', 'reader')],
      ['newsletters', await get('/sources/newsletters', 'reader')],
      ['devices', await get('/sources/devices', 'reader')],
      ['account', await get('/account', 'reader')],
      ['delete account', await get('/settings/account/delete', 'reader')],
      ['models', await get('/settings/models', 'admin')],
      ['schedule', await get('/settings/schedule', 'admin')],
      ['instance settings', await get('/settings/instance', 'admin')],
      ['console overview', await get('/admin', 'admin')],
      ['console accounts', accounts],
      ['console account detail', await get(accountPath, 'admin')],
      ['console waitlist', await get('/admin/waitlist', 'admin')],
      ['components', await get('/admin/components', 'admin')],
      ['editions', editions],
      ['editions empty', await get('/editions', 'fresh')],
      ['edition page', await get(`/editions/${latest}`, 'reader')],
      ['left out', await get(`/editions/${latest}/left-out`, 'reader')],
      ['start models', await get('/start/models', 'admin')],
      ['start sources admin', await get('/start/sources', 'admin')],
      ['start sources reader', await get('/start/sources', 'fresh')],
      ['start schedule admin', await get('/start/schedule', 'admin')],
      ['start schedule reader', await get('/start/schedule', 'fresh')],
      ['start first edition', await get('/start/first-edition', 'sourced')],
    ];
    for (const account of ['reader', 'fresh', 'sourced', 'unverified', 'partial', 'stale', 'running', 'failed', 'stopped', 'admin'] as const) {
      pages.push([`today ${account}`, await get('/today', account)]);
    }
    for (const [label, html] of pages) {
      const text = visibleText(html);
      assert.doesNotMatch(text, ISO_DAY, `${label}: visible ISO date in ${text.slice(0, 200)}`);
      assert.doesNotMatch(text, US_DATE, `${label}: visible US date`);
      assert.doesNotMatch(text, AMPM, `${label}: visible AM/PM time`);
    }
  } finally {
    if (savedEnv.domain === undefined) delete process.env.LF_INBOUND_DOMAIN; else process.env.LF_INBOUND_DOMAIN = savedEnv.domain;
    if (savedEnv.token === undefined) delete process.env.LF_INBOUND_TOKEN; else process.env.LF_INBOUND_TOKEN = savedEnv.token;
    await teardownTestDb(scratch);
  }
});
