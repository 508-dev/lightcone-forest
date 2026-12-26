import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser } from './helpers.ts';
import { Browser, field } from './ui-helpers.ts';
import { createPool } from '../src/db/pool.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import {
  assertNotGfDatabase,
  DEMO_ACCOUNTS,
  DEMO_DEFAULT_BASE_URL,
  DEMO_DEFAULT_TODAY,
  DEMO_PASSWORD,
  seedDemoDatabase,
} from '../src/demo/seed.ts';

async function signIn(browser: Browser, email: string, password = DEMO_PASSWORD): Promise<void> {
  const loginRes = await browser.request('/login');
  assert.equal(loginRes.status, 200);
  const csrf = field(await loginRes.text(), 'csrf');
  const postRes = await browser.post('/login', { email, password, next: '/today' }, csrf);
  assert.equal(postRes.status, 303, `sign-in failed for ${email}`);
  assert.equal(postRes.headers.get('location'), '/today');
}

describe('demo seed (#8)', () => {
  it('refuses database named gf however it is given', async () => {
    assert.throws(() => assertNotGfDatabase('gf', {}), /Refusing to touch database "gf"/);
    assert.throws(() => assertNotGfDatabase('lightcone', { LF_DB_NAME: 'gf' }), /Refusing to touch database "gf"/);
    assert.throws(() => assertNotGfDatabase('lightcone', { GF_DB_NAME: 'gf' }), /Refusing to touch database "gf"/);
    assert.throws(
      () => assertNotGfDatabase('lightcone', { DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:55432/gf' }),
      /Refusing to touch database "gf"/,
    );

    const t = await setupTestDb();
    try {
      await assert.rejects(
        () =>
          seedDemoDatabase(t.systemDb, {
            databaseName: 'gf',
            publicBaseUrl: 'http://127.0.0.1:47811',
            linkSecret: 'test-demo-secret',
          }),
        /Refusing to touch database "gf"/,
      );
    } finally {
      await teardownTestDb(t);
    }
  });

  it('refuses a non-empty database with workspaces that is not marked as a demo database', async () => {
    const t = await setupTestDb();
    try {
      await createWorkspaceUser(t.systemDb, 'Real Workspace', 'alice');
      await assert.rejects(
        () =>
          seedDemoDatabase(t.systemDb, {
            databaseName: t.name,
            publicBaseUrl: 'http://127.0.0.1:47811',
            linkSecret: 'test-demo-secret',
          }),
        /not marked as a demo database/,
      );
    } finally {
      await teardownTestDb(t);
    }
  });

  it('refuses a zero-workspace database that already has an instance_setting row', async () => {
    const t = await setupTestDb();
    try {
      await sql`
        insert into instance_setting (key, value)
        values ('models', '{"chat":{"model":"operator-model"}}'::jsonb)
      `.execute(t.systemDb);
      await assert.rejects(
        () =>
          seedDemoDatabase(t.systemDb, {
            databaseName: t.name,
            publicBaseUrl: 'http://127.0.0.1:47811',
            linkSecret: 'test-demo-secret',
          }),
        /not fresh.*instance_setting/,
      );
    } finally {
      await teardownTestDb(t);
    }
  });

  it('refuses a zero-workspace database that already has a shared source row', async () => {
    const t = await setupTestDb();
    try {
      await sql`
        insert into source (kind, platform, key, scope)
        values ('hn', 'hacker-news', 'hn:front', 'shared')
      `.execute(t.systemDb);
      await assert.rejects(
        () =>
          seedDemoDatabase(t.systemDb, {
            databaseName: t.name,
            publicBaseUrl: 'http://127.0.0.1:47811',
            linkSecret: 'test-demo-secret',
          }),
        /not fresh.*source/,
      );
    } finally {
      await teardownTestDb(t);
    }
  });

  it('seeds 5 consecutive days deterministically, clears graphile_worker on re-seed, and serves 200 on main pages', async () => {
    const t = await setupTestDb();
    const ownerPool = createPool(t.config, t.config.owner);
    try {
      const origin = DEMO_DEFAULT_BASE_URL;
      const config = { ...readConfig(), db: t.config, port: 47811, publicBaseUrl: origin };

      // 1. Initial seed (defaults publicBaseUrl to DEMO_DEFAULT_BASE_URL = http://127.0.0.1:47811).
      const first = await seedDemoDatabase(t.systemDb, {
        today: DEMO_DEFAULT_TODAY,
        databaseName: t.name,
        linkSecret: config.linkSecret,
        ownerPool,
      });
      assert.equal(first.publicBaseUrl, DEMO_DEFAULT_BASE_URL);
      assert.deepEqual(first.days, ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
      assert.equal(first.editions.length, 5);
      const errors = (await sql<{error:string}>`select distinct error from enrichment where error is not null`.execute(t.systemDb)).rows;
      assert.deepEqual(errors, [{ error: 'access denied (403)' }], 'demo errors use the live fetch reason');
      for (const ed of first.editions) {
        assert.ok(ed.storyCount >= 10, `expected >= 10 stories on ${ed.day}, got ${ed.storyCount}`);
        assert.ok(ed.leads >= 3, `expected >= 3 leads on ${ed.day}, got ${ed.leads}`);
      }

      // Inspect latest edition HTML and trace for genuine build features and matching base URL.
      const latestId = first.editions.at(-1)!.editionId;
      const latestRow = (
        await sql<{ html: string; trace: {
          stories: Array<{ title: string; section?: string; decision: string; score: number; reasons: string[]; leftOut?: { reason: string } | null; coverage?: number }>;
          grouped: Array<{ title: string; tier: string | null; groupedIntoTitle?: string }>;
          grouping?: { questions?: Array<{ answer: boolean | null; cached: boolean }> };
          social?: { summaryCheck?: { fallback: boolean; text: string | null }; muted?: Array<{ title: string }> } | null;
          leftOutCount?: number;
        } }>`select html, trace from edition where id = ${latestId}`.execute(t.systemDb)
      ).rows[0]!;

      assert.ok(latestRow.html.includes(`${origin}/f/`), 'seeded feedback links must use the configured demo base URL');
      assert.ok(!latestRow.html.includes('127.0.0.1:47801/f/'), 'seeded feedback links must never point at 47801 by default');

      // Realistic candidate volume (60-120/day) and long left-out list.
      const totalCandidates = latestRow.trace.stories.length + latestRow.trace.grouped.length;
      assert.ok(totalCandidates >= 60 && totalCandidates <= 120, `expected 60-120 candidates, got ${totalCandidates}`);
      assert.ok((latestRow.trace.leftOutCount ?? 0) >= 30, `expected realistic left-out list, got ${latestRow.trace.leftOutCount}`);

      // Every left-out reason appears genuinely from the real build.
      const reasons = new Set(latestRow.trace.stories.map((s) => s.leftOut?.reason).filter(Boolean));
      assert.ok(reasons.has('didnt_fit'), 'expected didnt_fit in left-out reasons');
      assert.ok(reasons.has('not_ready'), 'expected not_ready in left-out reasons');
      assert.ok(reasons.has('lowered'), 'expected lowered in left-out reasons');
      assert.ok(latestRow.trace.grouped.length >= 4, 'expected grouped stories');

      // Widely covered + social reactions + Among people you follow + genuine opening summary (not fallback template).
      assert.match(latestRow.html, /Widely covered · 4 sources/);
      assert.match(latestRow.html, /<h4>Reactions<\/h4>/);
      assert.match(latestRow.html, /Among people you follow/);
      assert.match(latestRow.html, /archived copy/);
      assert.equal(latestRow.trace.social?.summaryCheck?.fallback, false, 'opening summary should pass recheckSummary without fallback');
      assert.ok((latestRow.trace.social?.muted?.length ?? 0) >= 1, 'expected at least one muted social topic');

      // Hostile cases: script/HTML must be escaped, never raw tags.
      assert.ok(!latestRow.html.includes('<script>alert'), 'raw <script> must never appear in edition HTML');
      assert.ok(!latestRow.html.includes('<img src=x'), 'raw <img> must never appear in edition HTML');
      assert.ok(latestRow.html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'escaped script title should appear');

      // Snapshot full ordered traces (modulo varying edition IDs and link exp) before re-seeding.
      const snapshotTraces = async () => {
        const rows = (
          await sql<{ period: string; trace: { stories: Array<{ itemId: string; title: string; section: string; decision: string; score: number; reasons: string[]; leftOut: unknown }>; grouped: Array<{ itemId: string; title: string; tier: string | null; groupedInto: string }> } }>`
            select period, trace from edition order by period
          `.execute(t.systemDb)
        ).rows;
        return rows.map((r) => ({
          period: r.period,
          stories: r.trace.stories.map((s) => ({
            itemId: s.itemId,
            title: s.title,
            section: s.section,
            decision: s.decision,
            score: s.score,
            reasons: s.reasons,
            leftOut: s.leftOut,
          })),
          grouped: r.trace.grouped.map((g) => ({
            itemId: g.itemId,
            title: g.title,
            tier: g.tier,
            groupedInto: g.groupedInto,
          })),
        }));
      };
      const beforeTraces = await snapshotTraces();

      // Queue a stale graphile_worker job and confirm re-seeding clears it.
      await sql`select graphile_worker.add_job('stale_demo_job', '{"test":true}'::json)`.execute(t.systemDb);
      const queuedBefore = (await sql<{ n: number }>`select count(*)::int as n from graphile_worker._private_jobs`.execute(t.systemDb)).rows[0]!.n;
      assert.equal(queuedBefore, 1, 'expected queued stale job before re-seed');

      // 2. Determinism & re-seed cleanup.
      const second = await seedDemoDatabase(t.systemDb, {
        today: DEMO_DEFAULT_TODAY,
        databaseName: t.name,
        publicBaseUrl: origin,
        linkSecret: config.linkSecret,
        ownerPool,
      });
      const queuedAfter = (await sql<{ n: number }>`select count(*)::int as n from graphile_worker._private_jobs`.execute(t.systemDb)).rows[0]!.n;
      assert.equal(queuedAfter, 0, 're-seeding must clear graphile_worker queued jobs');

      const afterTraces = await snapshotTraces();
      assert.deepEqual(afterTraces, beforeTraces, 're-seeding must produce identical story traces across all 5 days');
      assert.deepEqual(
        second.editions.map((e) => ({ day: e.day, storyCount: e.storyCount, wordCount: e.wordCount, leads: e.leads })),
        first.editions.map((e) => ({ day: e.day, storyCount: e.storyCount, wordCount: e.wordCount, leads: e.leads })),
      );

      // 3. HTTP checks: main pages return 200 for demo accounts, including setup link, relative feedback links, and feed URL.
      const demoNow = () => new Date('2026-12-19T06:00:00.000Z');
      const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, { jobsEnabled: true, now: demoNow });

      const reader = new Browser(app, origin);
      await signIn(reader, DEMO_ACCOUNTS.reader.email);
      const latestEditionId = second.editions.at(-1)!.editionId;
      for (const path of [
        '/today',
        '/editions',
        `/editions/${latestEditionId}`,
        `/editions/${latestEditionId}/left-out`,
        '/sources',
        '/settings/edition',
        '/settings/interests',
        '/settings/delivery',
        '/sources/social',
        '/sources/newsletters',
        '/account/devices',
        '/account',
      ]) {
        const res = await reader.request(path);
        assert.equal(res.status, 200, `expected 200 for reader on ${path}, got ${res.status}`);
        if (path === `/editions/${latestEditionId}`) {
          const body = await res.text();
          assert.match(body, /href="\/f\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?"/, 'web reader should rewrite matching feedback links to relative paths');
          assert.ok(!body.includes('127.0.0.1:47801/f/'), 'web reader must not leak 47801 feedback links');
        }
        if (path === '/settings/delivery') {
          const body = await res.text();
          assert.match(body, /Build a new edition every day at 06:30/);
          assert.doesNotMatch(body, /every morning/i);
          assert.match(body, /value="06:30"/);
        }
        if (path === '/sources') {
          const body = await res.text();
          assert.match(body, /<h1 class="page-title">Sources<\/h1>/);
          assert.match(body, /Shared feeds are fetched once for every reader, personal ones only for you\./);
        }
      }
      assert.equal((await reader.request(`/feeds/${second.feedToken}/editions.atom`)).status, 200);
      assert.equal((await reader.request(`/feeds/${second.feedToken}/editions.json`)).status, 200);

      for (const [email, needles] of [
        [DEMO_ACCOUNTS.fresh.email, ['Add your sources']],
        [DEMO_ACCOUNTS.sourced.email, ['Make your first edition']],
        [DEMO_ACCOUNTS.unverified.email, ['Verify your email address']],
        [DEMO_ACCOUNTS.partial.email, ['Ready with warnings']],
        [DEMO_ACCOUNTS.stale.email, ['Latest edition', 'Tuesday 15 December 2026']],
        [DEMO_ACCOUNTS.running.email, ['Building Friday’s edition', 'Friday 18 December 2026 · Started 22:20', 'Earlier edition']],
        [DEMO_ACCOUNTS.failed.email, ['Couldn’t finish Friday’s edition', 'Started 21:30 · Finished 21:36', 'Earlier edition']],
        [DEMO_ACCOUNTS.stopped.email, ['Stopped building Friday’s edition', 'Started 21:40 · Finished 21:43', 'Earlier edition']],
      ] as const) {
        const b = new Browser(app, origin);
        await signIn(b, email);
        const res = await b.request('/today');
        assert.equal(res.status, 200, `expected 200 on /today for ${email}`);
        const body = await res.text();
        const plain = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        for (const needle of needles) {
          assert.ok(plain.includes(needle), `expected "${needle}" on /today for ${email}`);
        }
      }

      const admin = new Browser(app, origin);
      await signIn(admin, DEMO_ACCOUNTS.admin.email);
      assert.ok((await admin.get('/today')).includes('Open model settings'), 'admin failed run shows model settings link');
      for (const path of ['/settings/models', '/settings/schedule', '/settings/instance']) {
        const res = await admin.request(path);
        assert.equal(res.status, 200, `expected 200 for admin on ${path}`);
        if (path === '/settings/instance') assert.match(await res.text(), /Reader schedules/);
      }

      const anon = new Browser(app, origin);
      const setupRes = await anon.request(second.setupPath);
      assert.equal(setupRes.status, 200, 'expected 200 on seeded setup link');
      assert.ok((await setupRes.text()).includes(DEMO_ACCOUNTS.invited.email));
    } finally {
      await ownerPool.end();
      await teardownTestDb(t);
    }
  });
});
