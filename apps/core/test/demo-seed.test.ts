import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser } from './helpers.ts';
import { Browser, field } from './ui-helpers.ts';
import { createPool } from '../src/db/pool.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import {
  DEMO_ACCOUNTS,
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
  it('refuses database named gf outright', async () => {
    const t = await setupTestDb();
    try {
      await assert.rejects(
        () =>
          seedDemoDatabase(t.systemDb, {
            databaseName: 'gf',
            publicBaseUrl: 'http://127.0.0.1:47811',
            linkSecret: 'test-demo-secret',
          }),
        /Refusing to seed database "gf"/,
      );
    } finally {
      await teardownTestDb(t);
    }
  });

  it('refuses a non-empty database that is not marked as a demo database', async () => {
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

  it('seeds 5 consecutive days deterministically, renders rich content & hostile cases safely, and serves 200 on main pages', async () => {
    const t = await setupTestDb();
    const ownerPool = createPool(t.config, t.config.owner);
    try {
      const origin = 'http://127.0.0.1:47811';
      const config = { ...readConfig(), db: t.config, port: 47811, publicBaseUrl: origin };

      // 1. Initial seed.
      const first = await seedDemoDatabase(t.systemDb, {
        today: DEMO_DEFAULT_TODAY,
        databaseName: t.name,
        publicBaseUrl: origin,
        linkSecret: config.linkSecret,
        ownerPool,
      });
      assert.deepEqual(first.days, ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
      assert.equal(first.editions.length, 5);
      for (const ed of first.editions) {
        assert.ok(ed.storyCount >= 10, `expected >= 10 stories on ${ed.day}, got ${ed.storyCount}`);
        assert.ok(ed.leads >= 3, `expected >= 3 leads on ${ed.day}, got ${ed.leads}`);
      }

      // Inspect latest edition HTML and trace for genuine build features.
      const latestId = first.editions.at(-1)!.editionId;
      const latestRow = (
        await sql<{ html: string; trace: {
          stories: Array<{ title: string; decision: string; leftOut?: { reason: string } | null; coverage?: number }>;
          grouped: Array<{ tier: string | null }>;
          grouping?: { questions?: Array<{ answer: boolean | null; cached: boolean }> };
          social?: { summaryCheck?: { fallback: boolean; text: string | null }; muted?: Array<{ title: string }> } | null;
          leftOutCount?: number;
        } }>`select html, trace from edition where id = ${latestId}`.execute(t.systemDb)
      ).rows[0]!;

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
      assert.match(latestRow.html, /Reactions:/);
      assert.match(latestRow.html, /Among people you follow/);
      assert.match(latestRow.html, /archived copy/);
      assert.equal(latestRow.trace.social?.summaryCheck?.fallback, false, 'opening summary should pass recheckSummary without fallback');
      assert.ok((latestRow.trace.social?.muted?.length ?? 0) >= 1, 'expected at least one muted social topic');

      // Hostile cases: script/HTML must be escaped, never raw tags.
      assert.ok(!latestRow.html.includes('<script>alert'), 'raw <script> must never appear in edition HTML');
      assert.ok(!latestRow.html.includes('<img src=x'), 'raw <img> must never appear in edition HTML');
      assert.ok(latestRow.html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'escaped script title should appear');

      // 2. Determinism: re-seeding the marked demo DB produces the exact same edition leads and titles.
      const beforeSummary = (
        await sql<{ period: string; leads: string[] }>`
          select period,
                 array(select s->>'title' from jsonb_array_elements(trace->'stories') s where s->>'decision' = 'lead') as leads
          from edition order by period
        `.execute(t.systemDb)
      ).rows;

      const second = await seedDemoDatabase(t.systemDb, {
        today: DEMO_DEFAULT_TODAY,
        databaseName: t.name,
        publicBaseUrl: origin,
        linkSecret: config.linkSecret,
        ownerPool,
      });
      const afterSummary = (
        await sql<{ period: string; leads: string[] }>`
          select period,
                 array(select s->>'title' from jsonb_array_elements(trace->'stories') s where s->>'decision' = 'lead') as leads
          from edition order by period
        `.execute(t.systemDb)
      ).rows;
      assert.deepEqual(afterSummary, beforeSummary, 're-seeding must produce identical leads per day');
      assert.deepEqual(
        second.editions.map((e) => ({ day: e.day, storyCount: e.storyCount, wordCount: e.wordCount, leads: e.leads })),
        first.editions.map((e) => ({ day: e.day, storyCount: e.storyCount, wordCount: e.wordCount, leads: e.leads })),
      );

      // 3. HTTP checks: main pages return 200 for demo accounts, including setup link and feed URL.
      const app = createApp({ config, appDb: t.appDb, systemDb: t.systemDb }, {}, { jobsEnabled: true });

      // Main reader pages.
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
        '/devices',
        '/feed-reader',
        '/account',
      ]) {
        const res = await reader.request(path);
        assert.equal(res.status, 200, `expected 200 for reader on ${path}, got ${res.status}`);
      }
      // Feed reader Atom & JSON Feed endpoints work with the seeded feed token.
      assert.equal((await reader.request(`/feeds/${second.feedToken}/editions.atom`)).status, 200);
      assert.equal((await reader.request(`/feeds/${second.feedToken}/editions.json`)).status, 200);

      // Fresh, running, and failed Today states.
      for (const [email, needle] of [
        [DEMO_ACCOUNTS.fresh.email, 'No edition yet'],
        [DEMO_ACCOUNTS.running.email, 'This run:'],
        [DEMO_ACCOUNTS.failed.email, 'Failed.'],
      ] as const) {
        const b = new Browser(app, origin);
        await signIn(b, email);
        const res = await b.request('/today');
        assert.equal(res.status, 200, `expected 200 on /today for ${email}`);
        const body = await res.text();
        assert.ok(body.includes(needle), `expected "${needle}" on /today for ${email}`);
      }

      // Admin pages.
      const admin = new Browser(app, origin);
      await signIn(admin, DEMO_ACCOUNTS.admin.email);
      for (const path of ['/settings/models', '/settings/schedule']) {
        const res = await admin.request(path);
        assert.equal(res.status, 200, `expected 200 for admin on ${path}`);
      }

      // Valid one-time setup link.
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
