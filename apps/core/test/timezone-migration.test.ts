// Stored time zones: tolerant reads before 0044, the 0044 rewrite, and real builds after it.
// Invented data only; scratch databases only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser } from './helpers.ts';
import { enrichFor } from './run-fixtures.ts';
import { readConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { migrate, migrateTo } from '../src/db/migrate.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { upsertItem } from '../src/ingest.ts';
import { loadEditionSettings } from '../src/edition/settings.ts';
import { IANA_TIMEZONES, CANONICAL_TIMEZONES, canonicalTimezone, resolveLegacyTimezone, resolveStoredTimezone } from '../src/edition/window.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { up as backfillTimezones } from '../src/db/migrations/0044_timezone_backfill.ts';

const bootstrapSql = readFileSync(fileURLToPath(new URL('../src/db/bootstrap.sql', import.meta.url)), 'utf8');
const enrichConfig = enrichFor('http://127.0.0.1:1/v1');

test('0044 rewrites every stored time-zone shape and restores forced RLS', { timeout: 60_000 }, async () => {
  const base = readConfig();
  const name = `lf_test_tz_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
  const adminPostgres = new Client({
    host: base.db.host, port: base.db.port, user: base.db.admin.user, password: base.db.admin.password, database: 'postgres',
  });
  let scratch: Client | undefined;
  let ownerPool: ReturnType<typeof createPool> | undefined;
  await adminPostgres.connect();
  await adminPostgres.query(`create database "${name}"`);
  try {
    scratch = new Client({
      host: base.db.host, port: base.db.port, user: base.db.admin.user, password: base.db.admin.password, database: name,
    });
    await scratch.connect();
    await scratch.query(bootstrapSql);
    const config = { ...base.db, database: name };
    ownerPool = createPool(config, config.owner);
    const owner = createKysely(ownerPool);
    await migrateTo(owner, '0042_edition_mail');

    const cases = [
      ['Europe/London', 'Europe/London'],
      ['GMT', 'UTC'],
      ['Etc/GMT+5', 'Etc/GMT+5'],
      ['EST5EDT', 'America/New_York'],
      ['europe/london', 'Europe/London'],
      ['+05:00', 'Etc/GMT-5'],
      ['+14:00', 'Etc/GMT-14'],
      ['-03:00', 'Etc/GMT+3'],
      ['-13:00', 'UTC'],
      ['-14:00', 'UTC'],
      ['Asia/Calcutta', 'Asia/Kolkata'],
      ['Europe/Kiev', 'Europe/Kyiv'],
      ['CST6CDT', 'America/Chicago'],
      ['MST7MDT', 'America/Denver'],
      ['PST8PDT', 'America/Los_Angeles'],
      ['Etc/GMT', 'UTC'],
      ['Etc/UTC', 'UTC'],
      ['Etc/Universal', 'UTC'],
      ['Universal', 'UTC'],
      ['Zulu', 'UTC'],
      ['UCT', 'UTC'],
      ['Mars/Phobos', 'UTC'],
      ['not a zone', 'UTC'],
    ] as const;
    const ids = new Map<string, string>();
    for (const [i, [raw]] of cases.entries()) {
      const id = (await scratch.query(`insert into lf.workspace(name, slug) values ($1, $2) returning id`,
        [`Zone ${i}`, `zone-${i}`])).rows[0].id as string;
      ids.set(raw, id);
      await scratch.query(`insert into lf.workspace_setting(workspace_id, key, value)
        values ($1, 'edition.timezone', $2::jsonb)`, [id, JSON.stringify(raw)]);
    }

    await migrate(owner);
    for (const [raw, expected] of cases) {
      const result = await scratch.query(`select value #>> '{}' as value from lf.workspace_setting
        where workspace_id = $1 and key = 'edition.timezone'`, [ids.get(raw)]);
      const stored = result.rows[0]?.value as string | undefined;
      assert.equal(stored, expected, `${JSON.stringify(raw)} becomes ${expected}`);
    }
    const forced = (await scratch.query(`select relforcerowsecurity from pg_class where oid = 'lf.workspace_setting'::regclass`)).rows[0];
    assert.equal(forced.relforcerowsecurity, true, 'forced RLS is restored after the backfill');
  } finally {
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});

async function buildForZone(t: Awaited<ReturnType<typeof setupTestDb>>, label: string, rawZone: string) {
  const ws = await createWorkspaceUser(t.systemDb, `Zone build ${label}`, `zone-${label.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`);
  const sourceId = await addFeed(t.systemDb, ws.workspaceId, `https://${ws.slug}.example.test/feed`, { title: 'Zone feed' });
  await upsertItem(t.systemDb, sourceId, null, {
    sourcePlatform: 'rss', sourceId: 'zone-story-1', type: 'article',
    url: `https://${ws.slug}.example.test/story-1`, title: 'A story from a quiet feed',
    published: '2026-12-18T12:00:00.000Z',
  }, {});
  const itemId = (await sql<{ id: string }>`select id from item where source_id = ${sourceId} and source_item_id = 'zone-story-1'`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output) values
    (${itemId}, 'article_summary', 'tz-h1', 'v3', 'test-chat', 'done',
      ${JSON.stringify({ summary: 'A summary from a quiet feed.', key_points: ['One point.'], one_line: 'A quiet feed story.' })}::jsonb),
    (${itemId}, 'embedding', 'tz-h2', 'v1', 'test-embedding', 'done', '{"embedding":[1,0,0]}'::jsonb)`.execute(t.systemDb);
  await sql`insert into workspace_setting(workspace_id, key, value)
    values (${ws.workspaceId}, 'edition.timezone', ${JSON.stringify(rawZone)}::jsonb)
    on conflict (workspace_id, key) do update set value = excluded.value`.execute(t.systemDb);
  const build = () => buildEditionForWorkspace(t.systemDb, ws.workspaceId, '2026-12-18', {
    waitMs: 0, linkSecret: 'zone-test-secret', publicBaseUrl: 'http://127.0.0.1:47811', enrichConfig,
  });
  return { ...ws, build };
}

test('real builds work with stored GMT, Etc/GMT+5, EST5EDT, europe/london, +05:00 and Asia/Calcutta before and after 0044', { timeout: 60_000 }, async () => {
  const t = await setupTestDb();
  try {
    const zones: Array<[string, string]> = [
      ['GMT', 'UTC'],
      ['Etc/GMT+5', 'Etc/GMT+5'],
      ['EST5EDT', 'America/New_York'],
      ['europe/london', 'Europe/London'],
      ['+05:00', 'Etc/GMT-5'],
      ['Asia/Calcutta', 'Asia/Kolkata'],
    ];
    const scenarios = [] as Array<{ raw: string; expected: string; ws: Awaited<ReturnType<typeof buildForZone>> }>;
    for (const [i, [raw, expected]] of zones.entries()) {
      const ws = await buildForZone(t, `before-${i}`, raw);
      const built = await ws.build();
      assert.ok(built?.editionId, `tolerant read builds with stored ${raw}`);
      scenarios.push({ raw, expected, ws });
    }

    const ownerPool = createPool(t.config, t.config.owner);
    const owner = createKysely(ownerPool);
    try {
      await backfillTimezones(owner);
    } finally {
      await ownerPool.end();
    }
    for (const { raw, expected, ws } of scenarios) {
      const stored = (await sql<{ value: string }>`select value #>> '{}' as value from workspace_setting
        where workspace_id = ${ws.workspaceId} and key = 'edition.timezone'`.execute(t.systemDb)).rows[0]!.value;
      assert.equal(stored, expected, `${raw} is rewritten to ${expected}`);
      const settings = await loadEditionSettings(t.systemDb, ws.workspaceId);
      assert.equal(settings.timezone, expected);
      await sql`delete from edition where workspace_id = ${ws.workspaceId} and period = '2026-12-18'`.execute(t.systemDb);
      const built = await ws.build();
      assert.ok(built?.editionId, `build works after migration for ${raw} -> ${expected}`);
    }
  } finally {
    await teardownTestDb(t);
  }
});

test('an unmappable stored zone builds on UTC and records one operator error per workspace', { timeout: 60_000 }, async () => {
  const t = await setupTestDb();
  try {
    const ws = await buildForZone(t, 'unmappable', 'Mars/Phobos');
    const first = await ws.build();
    assert.ok(first?.editionId, 'the build falls back to UTC instead of failing');
    await sql`delete from edition where workspace_id = ${ws.workspaceId} and period = '2026-12-18'`.execute(t.systemDb);
    const second = await ws.build();
    assert.ok(second?.editionId, 'the second build also succeeds on the fallback');
    assert.equal((await loadEditionSettings(t.systemDb, ws.workspaceId)).timezone, 'UTC');
    const events = (await sql<{ place: string; code: string; count: number }>`select place, code, count from error_event
      where place = ${`timezone:${ws.workspaceId}`}`.execute(t.systemDb)).rows;
    assert.equal(events.length, 1, 'one error_event row per workspace, not one per build');
    assert.equal(events[0]!.code, 'invalid-timezone');
    assert.equal(events[0]!.count, 1, 'the single event is recorded once, not incremented per build');
  } finally {
    await teardownTestDb(t);
  }
});

test('explicit legacy time-zone aliases do not depend on ICU resolution', () => {
  const aliases = [
    ['EST5EDT', 'America/New_York'], ['CST6CDT', 'America/Chicago'],
    ['MST7MDT', 'America/Denver'], ['PST8PDT', 'America/Los_Angeles'],
    ['GMT', 'UTC'], ['Etc/GMT', 'UTC'], ['Etc/UTC', 'UTC'], ['Etc/Universal', 'UTC'],
    ['Universal', 'UTC'], ['Zulu', 'UTC'], ['UCT', 'UTC'],
    ['Asia/Calcutta', 'Asia/Kolkata'], ['Europe/Kiev', 'Europe/Kyiv'],
  ] as const;
  const blocked = new Set<string>(aliases.map(([raw]) => raw));
  const OriginalDateTimeFormat = Intl.DateTimeFormat;
  Intl.DateTimeFormat = function (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
    if (options?.timeZone && blocked.has(options.timeZone)) throw new RangeError('ICU alias resolution unavailable');
    return new OriginalDateTimeFormat(locales, options);
  } as unknown as typeof Intl.DateTimeFormat;
  try {
    for (const [raw, expected] of aliases) {
      assert.equal(canonicalTimezone(raw), expected, `canonical ${raw}`);
      assert.deepEqual(resolveStoredTimezone(raw), { timezone: expected, fellBack: false }, `stored ${raw}`);
      assert.equal(resolveLegacyTimezone(raw), expected, `legacy ${raw}`);
    }
  } finally { Intl.DateTimeFormat = OriginalDateTimeFormat; }
});

test('every zone the select offers and every canonical resolver result is accepted by Postgres', async () => {
  const t = await setupTestDb();
  try {
    const postgresZones = new Set((await sql<{ name: string }>`select name from pg_timezone_names`.execute(t.systemDb)).rows.map(row => row.name));
    for (const zone of [...IANA_TIMEZONES, ...CANONICAL_TIMEZONES]) {
      assert.ok(postgresZones.has(zone), `${zone} is missing from Postgres pg_timezone_names`);
    }
    for (const stored of ['GMT', 'EST5EDT', 'europe/london', 'Asia/Calcutta', 'Europe/Kiev', '+05:00', 'Mars/Phobos', 'Etc/GMT+5']) {
      const resolved = resolveStoredTimezone(stored).timezone;
      assert.ok(postgresZones.has(resolved), `${stored} resolves to ${resolved}, which Postgres does not know`);
    }
  } finally {
    await teardownTestDb(t);
  }
});
