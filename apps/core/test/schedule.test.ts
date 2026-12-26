// The daily edition on a schedule, driven by a fake clock on a scratch database. No job runner is
// started: a queued run is enough to show what the scheduler did.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { setSetting } from '../src/edition/settings.ts';
import { addDays, latestPastSlot, leadMinutes, leadOffsetMinutes, listSchedules, nextSlot, saveSchedule, scheduledStart,
  setCatchUpHours, setLeadMinutes, slotInstant, startScheduler, tick, wallClock } from '../src/schedule.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { signedIn, assertCsrf, enrichFor, deadUrl } from './run-fixtures.ts';
import { formData } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const at = (iso: string) => new Date(iso);
async function workspace(name: string, timezone = 'UTC') {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  await setSetting(t.systemDb, ws.workspaceId, 'edition.timezone', timezone);
  return ws;
}
const runs = async (workspaceId: string) => (await sql<{ id: string; day: string; status: string }>`select id, day, status from pipeline_run
  where workspace_id=${workspaceId} order by created_at`.execute(t.systemDb)).rows;
const finish = (workspaceId: string) => sql`update pipeline_run set status='done', finished_at=now() where workspace_id=${workspaceId}
  and status in ('queued','running')`.execute(t.systemDb);
const mine = (outcomes: Awaited<ReturnType<typeof tick>>, ws: { workspaceId: string }) => outcomes.filter((o) => o.workspaceId === ws.workspaceId);

test('slot times: the local time on the local day, the first of a repeated time, the first minute after a skipped one', () => {
  assert.equal(slotInstant('2026-06-10', '06:00', 'UTC').toISOString(), '2026-06-10T06:00:00.000Z');
  assert.equal(slotInstant('2026-06-10', '06:00', 'Asia/Kolkata').toISOString(), '2026-06-10T00:30:00.000Z');
  assert.equal(slotInstant('2026-06-10', '06:00', 'Pacific/Auckland').toISOString(), '2026-06-09T18:00:00.000Z');
  // New York: clocks spring forward 02:00 → 03:00 on 8 March and fall back 02:00 → 01:00 on 1 November 2026.
  assert.equal(slotInstant('2026-03-08', '02:30', 'America/New_York').toISOString(), '2026-03-08T07:00:00.000Z', '03:00 EDT');
  assert.equal(slotInstant('2026-03-08', '06:00', 'America/New_York').toISOString(), '2026-03-08T10:00:00.000Z');
  assert.equal(slotInstant('2026-11-01', '01:30', 'America/New_York').toISOString(), '2026-11-01T05:30:00.000Z', 'the first 01:30, EDT');
  assert.equal(slotInstant('2026-11-01', '06:00', 'America/New_York').toISOString(), '2026-11-01T11:00:00.000Z');
  // Berlin: 29 March 02:00 → 03:00; 25 October 03:00 → 02:00.
  assert.equal(slotInstant('2026-03-29', '02:15', 'Europe/Berlin').toISOString(), '2026-03-29T01:00:00.000Z');
  assert.equal(slotInstant('2026-10-25', '02:15', 'Europe/Berlin').toISOString(), '2026-10-25T00:15:00.000Z');
  assert.deepEqual(wallClock(at('2026-11-01T06:30:00Z'), 'America/New_York'), { date: '2026-11-01', minutes: 90 });
  assert.equal(latestPastSlot(at('2026-06-10T05:59:00Z'), '06:00', 'UTC'), '2026-06-09');
  assert.equal(latestPastSlot(at('2026-06-10T06:00:00Z'), '06:00', 'UTC'), '2026-06-10');
});

test('off by default: nothing is scheduled until it is turned on', async () => {
  const ws = await workspace('Schedule default');
  const [row] = await listSchedules(t.systemDb, ws.workspaceId);
  assert.deepEqual({ enabled: row!.enabled, time: row!.local_time, timezone: row!.timezone }, { enabled: false, time: '06:00', timezone: 'UTC' });
  assert.equal(nextSlot(row!, 'UTC', new Date(), 12), null);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T06:00:00Z')), ws), []);
  assert.deepEqual(await runs(ws.workspaceId), []);
});

test('due and not due: once a day at the local time, for yesterday, never queued twice', async () => {
  const ws = await workspace('Schedule due', 'Asia/Kolkata');
  // Turned on at 05:00 local (23:30 UTC the day before): today's 06:00 is the first slot.
  await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time: '06:00' }, ws.userId, at('2026-06-09T23:30:00Z'));
  const [row] = await listSchedules(t.systemDb, ws.workspaceId);
  assert.deepEqual(nextSlot(row!, row!.timezone, at('2026-06-09T23:30:00Z'), 12),
    { day: '2026-06-10', at: at('2026-06-10T00:30:00Z'), due: false });
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T00:29:00Z')), ws), [], '05:59 local: not due');
  const due = mine(await tick(t.systemDb, at('2026-06-10T00:30:00Z')), ws);
  assert.deepEqual(due.map((o) => [o.day, o.outcome]), [['2026-06-10', 'queued']]);
  assert.deepEqual((await runs(ws.workspaceId)).map((r) => [r.day, r.status]), [['2026-06-09', 'queued']], "yesterday's edition");
  for (const minute of ['00:31', '05:00', '18:29']) assert.deepEqual(mine(await tick(t.systemDb, at(`2026-06-10T${minute}:00Z`)), ws), [], minute);
  await finish(ws.workspaceId);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T20:00:00Z')), ws), [], 'still the same local day');
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-11T00:30:00Z')), ws).map((o) => o.outcome), ['queued'], 'the next day');
  assert.deepEqual((await runs(ws.workspaceId)).map((r) => r.day), ['2026-06-09', '2026-06-10']);
  const [after] = await listSchedules(t.systemDb, ws.workspaceId);
  assert.deepEqual([after!.last_day, after!.last_outcome, after!.last_message], ['2026-06-11', 'queued', 'Made the edition of 2026-06-10.']);

  // Turning it on after today's time doesn't run today: the next slot is tomorrow's.
  const late = await workspace('Schedule turned on late');
  await saveSchedule(t.systemDb, late.workspaceId, { enabled: true, time: '06:00' }, late.userId, at('2026-06-10T09:00:00Z'));
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T09:01:00Z')), late), []);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-11T06:00:00Z')), late).map((o) => o.outcome), ['queued']);
});

test('an active run: the slot waits for it, or counts as done when it is for the same day; no duplicate', async () => {
  const ws = await workspace('Schedule busy');
  await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time: '06:00' }, ws.userId, at('2026-06-10T00:00:00Z'));
  const { requestRun } = await import('../src/pipeline/runs.ts');
  await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-06-01');
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T06:00:00Z')), ws).map((o) => o.outcome), ['waiting']);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T06:01:00Z')), ws).map((o) => o.outcome), ['waiting']);
  assert.equal((await runs(ws.workspaceId)).length, 1, 'no second run while one is active');
  await finish(ws.workspaceId);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T06:05:00Z')), ws).map((o) => o.outcome), ['queued']);
  assert.deepEqual((await runs(ws.workspaceId)).map((r) => r.day), ['2026-06-01', '2026-06-09']);
  await finish(ws.workspaceId);

  // The reader already pressed the button for that day.
  await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-06-10');
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-11T06:00:00Z')), ws).map((o) => o.outcome), ['already-running']);
  assert.equal((await runs(ws.workspaceId)).length, 3);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-11T07:00:00Z')), ws), []);
});

test('missed runs: made up within the window, skipped and logged outside it', async () => {
  const ws = await workspace('Schedule missed');
  await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time: '06:00' }, ws.userId, at('2026-06-10T00:00:00Z'));
  // The core was down from 05:00 to 17:00: 11 hours late is inside the 12-hour window.
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T17:00:00Z')), ws).map((o) => o.outcome), ['queued']);
  await finish(ws.workspaceId);
  // Down again until 19:00 the next day: 13 hours late.
  const logs: string[] = [];
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-11T19:00:00Z'), (m) => logs.push(m)), ws).map((o) => o.outcome), ['missed']);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /Missed the 06:00 edition of 2026-06-11: the core was not running within 12 hours of it\./);
  assert.equal((await runs(ws.workspaceId)).length, 1);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-11T19:01:00Z'), (m) => logs.push(m)), ws), [], 'logged once');
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-12T06:00:00Z')), ws).map((o) => o.outcome), ['queued'], 'the next day runs as usual');
  await finish(ws.workspaceId);

  // Across midnight: a 23:00 slot made up at 02:00, for the right day.
  const night = await workspace('Schedule night');
  await saveSchedule(t.systemDb, night.workspaceId, { enabled: true, time: '23:00' }, night.userId, at('2026-06-10T12:00:00Z'));
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-11T02:00:00Z')), night).map((o) => [o.day, o.outcome]), [['2026-06-10', 'queued']]);
  assert.deepEqual((await runs(night.workspaceId)).map((r) => r.day), ['2026-06-09']);

  // The window is a setting.
  await setCatchUpHours(t.systemDb, 2);
  try {
    await finish(night.workspaceId);
    assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-12T02:00:00Z')), night).map((o) => o.outcome), ['missed']);
    await assert.rejects(setCatchUpHours(t.systemDb, 49), /0 to 48/);
  } finally { await setCatchUpHours(t.systemDb, 12); }
});

test('DST: one run per local day, with no double run when clocks fall back and no lost run when they spring forward', async () => {
  // Every 10 minutes for three days around each change; each run is finished before the next tick.
  const simulate = async (name: string, time: string, from: string, hours: number) => {
    const ws = await workspace(name, 'America/New_York');
    await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time }, ws.userId, at(from));
    const start = at(from).getTime();
    for (let minutes = 0; minutes <= hours * 60; minutes += 10) {
      await tick(t.systemDb, new Date(start + minutes * 60_000));
      await finish(ws.workspaceId);
    }
    return (await runs(ws.workspaceId)).map((r) => r.day);
  };
  assert.deepEqual(await simulate('DST back 0130', '01:30', '2026-10-31T00:00:00Z', 72), ['2026-10-30', '2026-10-31', '2026-11-01']);
  assert.deepEqual(await simulate('DST forward 0230', '02:30', '2026-03-07T00:00:00Z', 72), ['2026-03-06', '2026-03-07', '2026-03-08']);
  // The exact moments.
  const back = await workspace('DST back exact', 'America/New_York');
  await saveSchedule(t.systemDb, back.workspaceId, { enabled: true, time: '01:30' }, back.userId, at('2026-11-01T04:00:00Z'));
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-11-01T05:30:00Z')), back).map((o) => o.outcome), ['queued'], 'the first 01:30');
  await finish(back.workspaceId);
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-11-01T06:30:00Z')), back), [], 'not again at the second 01:30');
  const forward = await workspace('DST forward exact', 'America/New_York');
  await saveSchedule(t.systemDb, forward.workspaceId, { enabled: true, time: '02:30' }, forward.userId, at('2026-03-08T05:00:00Z'));
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-03-08T06:59:00Z')), forward), [], '01:59 EST');
  assert.deepEqual(mine(await tick(t.systemDb, at('2026-03-08T07:00:00Z')), forward).map((o) => o.outcome), ['queued'], '03:00 EDT');
});

test('the scheduler runs only beside an active job runner: LF_JOBS=off means no checks at all', async () => {
  let timers = 0;
  const off = startScheduler(t.systemDb, { active: false, setInterval: () => { timers++; return 0; } });
  assert.equal(off.active, false);
  assert.equal(timers, 0);
  const saved = process.env.LF_JOBS;
  process.env.LF_JOBS = 'off';
  try {
    const jobs = await startJobs(t.systemPool, t.systemDb, {});
    assert.equal(jobs.active, false, 'LF_JOBS=off: no runner, so the core starts the scheduler inactive');
  } finally { if (saved === undefined) delete process.env.LF_JOBS; else process.env.LF_JOBS = saved; }

  let interval = 0, checks = 0;
  const fakeNow = () => { checks++; return at('2000-01-01T00:00:00Z'); };
  const on = startScheduler(t.systemDb, { active: true, now: fakeNow, log: () => {}, setInterval: (_fn, ms) => { interval = ms; return 1; }, clearInterval: () => {} });
  assert.equal(on.active, true);
  assert.equal(interval, 60_000, 'once a minute');
  await on.stop();
  assert.equal(checks, 1, 'one check at start');
});

test('Settings → Schedule is admin-only; Today shows the next edition or "Schedule off"; lf schedule status', async () => {
  const admin = await signedIn(t, 'Schedule admin', { enrich: enrichFor(await deadUrl()), jobsEnabled: true });
  const reader = await signedIn(t, 'Schedule reader', { enrich: enrichFor(await deadUrl()), jobsEnabled: true });
  assert.equal((await reader.browser.request('/settings/schedule')).status, 403);
  assert.equal((await reader.browser.post('/settings/schedule', { workspace: reader.workspaceId, enabled: '1', time: '06:00' }, reader.csrf)).status, 403);
  assert.doesNotMatch(await reader.browser.get('/today'), /No edition arrives by itself/, 'no schedule status before sources exist');
  await reader.browser.post('/sources/hn/subscribe', {}, reader.csrf);
  assert.match(await reader.browser.get('/today'), /No edition arrives by itself while the schedule is off\./);
  assert.doesNotMatch(await reader.browser.get('/today'), /href="\/settings\/schedule"/);

  const page = await admin.browser.get('/settings/schedule');
  assert.match(page, /Schedule reader/);
  const values = formData(page, `#schedule-${reader.workspaceId} form`);
  assert.equal(values.time, '06:00');
  assert.equal(values.enabled, undefined, 'off by default');
  const saved = await admin.browser.post('/settings/schedule', { ...values, enabled: '1', time: '07:15' }, values.csrf!);
  assert.equal(saved.status, 303);
  assert.match(await admin.browser.get('/settings/schedule'), /Schedule saved: every day at 07:15\./);
  assert.match(await reader.browser.get('/today'), /Next edition: (today|tomorrow|[A-Z][a-z]+ \d{1,2} [A-Z][a-z]+) at 07:15/);
  const bad = await admin.browser.post('/settings/schedule', { ...values, enabled: '1', time: '25:00' }, values.csrf!);
  assert.equal(bad.status, 303);
  assert.match(await admin.browser.get('/settings/schedule'), /Enter a time such as 06:00\./);
  await admin.browser.post('/settings/schedule/catch-up', { hours: 'lots' }, admin.csrf);
  assert.match(await admin.browser.get('/settings/schedule'), /whole number of hours/);
  await assertCsrf(admin.browser, admin.csrf, ['/settings/schedule', '/settings/schedule/catch-up'], { workspace: reader.workspaceId, time: '06:00', hours: '12' });

  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'schedule', 'status'], { env: { ...process.env, LF_DB_NAME: t.name } });
  const status = JSON.parse(stdout) as { catchUpHours: number; workspaces: Array<{ workspace: string; enabled: boolean; time: string; nextRun: { edition: string; local: string } | null }> };
  assert.equal(status.catchUpHours, 12);
  const row = status.workspaces.find((w) => w.workspace === reader.slug)!;
  assert.deepEqual([row.enabled, row.time], [true, '07:15']);
  assert.match(row.nextRun!.local, /^\d{4}-\d{2}-\d{2} 07:15$/);
  assert.equal(row.nextRun!.edition, addDays(row.nextRun!.local.slice(0, 10), -1));
  assert.equal(status.workspaces.find((w) => w.workspace === admin.slug)!.nextRun, null, 'off');
});


test('lead window spreads starts deterministically and never runs a day twice', { timeout: 30_000 }, async () => {
  await setLeadMinutes(t.systemDb, 10);
  try {
    assert.equal(await leadMinutes(t.systemDb), 10);
    await assert.rejects(setLeadMinutes(t.systemDb, -1), /0 to 1440/);
    await assert.rejects(setLeadMinutes(t.systemDb, 12.5), /0 to 1440/);
    const offsets = Array.from({ length: 20 }, (_, i) => leadOffsetMinutes(`workspace-${i}`, 10));
    assert.ok(offsets.every(o => o >= 0 && o <= 10));
    assert.ok(new Set(offsets).size > 1, 'spread over the window');
    assert.deepEqual(offsets, Array.from({ length: 20 }, (_, i) => leadOffsetMinutes(`workspace-${i}`, 10)), 'deterministic');
    assert.equal(leadOffsetMinutes('workspace-0', 0), 0);

    const workspaces = [];
    for (let i = 0; i < 4; i++) workspaces.push(await workspace(`Lead window ${i}`));
    for (const ws of workspaces) {
      await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time: '06:00' }, ws.userId, at('2026-06-10T00:00:00Z'));
    }
    const expected = new Map(workspaces.map(ws => [ws.workspaceId, leadOffsetMinutes(ws.workspaceId, 10)]));
    const slot = at('2026-06-10T06:00:00Z').getTime();
    assert.deepEqual(mine(await tick(t.systemDb, new Date(slot - 11 * 60_000)), workspaces[0]!), [], 'nothing starts before the widest window');
    const firstQueued = new Map<string, number>();
    for (let minute = -10; minute <= 2; minute++) {
      const now = new Date(slot + minute * 60_000);
      const outcomes = await tick(t.systemDb, now);
      for (const ws of workspaces) {
        const outcomesFor = mine(outcomes, ws).filter(o => o.day === '2026-06-10');
        if (outcomesFor.length) {
          assert.equal(outcomesFor[0]!.outcome, 'queued');
          assert.ok(!firstQueued.has(ws.workspaceId), 'a day is never queued twice');
          firstQueued.set(ws.workspaceId, now.getTime());
          const startAt = slot - expected.get(ws.workspaceId)! * 60_000;
          assert.ok(now.getTime() >= startAt && now.getTime() < startAt + 60_000,
            `workspace starts within its offset minute (offset ${expected.get(ws.workspaceId)})`);
        }
      }
      for (const ws of workspaces) await finish(ws.workspaceId);
    }
    assert.equal(firstQueued.size, workspaces.length);
    const wsIds = workspaces.map(w => w.workspaceId);
    const after = await tick(t.systemDb, at('2026-06-10T07:00:00Z'));
    assert.deepEqual(after.filter(o => wsIds.includes(o.workspaceId)), [], 'no second run after the slot');
  } finally {
    await setLeadMinutes(t.systemDb, 0);
  }
});


test('lead window clamps a midnight crossing to the end of the edition day and HN to its settle time', { timeout: 30_000 }, async () => {
  await setLeadMinutes(t.systemDb, 1440);
  try {
    // Find a workspace whose 1440-minute offset pulls a 00:10 slot back across midnight.
    let ws: { workspaceId: string; userId: string };
    for (let i = 0; i < 10; i++) {
      ws = await workspace(`Lead midnight ${i}`, 'UTC');
      if (leadOffsetMinutes(ws.workspaceId, 1440) >= 10) break;
    }
    await saveSchedule(t.systemDb, ws!.workspaceId, { enabled: true, time: '00:10' }, ws!.userId, at('2026-06-09T23:30:00Z'));
    const [row] = await listSchedules(t.systemDb, ws!.workspaceId);
    const dayStart = at('2026-06-10T00:00:00.000Z');
    assert.equal(nextSlot(row!, 'UTC', at('2026-06-09T23:45:00Z'), 12, 1440)!.at.toISOString(), dayStart.toISOString());
    assert.equal(nextSlot(row!, 'UTC', at('2026-06-09T23:45:00Z'), 12, 1440)!.due, false);
    assert.ok(leadOffsetMinutes(ws!.workspaceId, 1440) >= 10);
    assert.equal(scheduledStart('2026-06-10', '00:10', 'UTC', ws!.workspaceId, 1440, false).toISOString(), dayStart.toISOString(),
      'the start is clamped to the end of the edition day instead of crossing into it');
    assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-09T23:59:00Z')), ws!), [], 'not before the edition day ends');
    assert.deepEqual(mine(await tick(t.systemDb, dayStart), ws!).map(o => [o.day, o.outcome]), [['2026-06-10', 'queued']]);
    await finish(ws!.workspaceId);
    assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T00:10:00Z')), ws!), [], 'the slot does not queue the day again');

    // A Hacker News subscriber's lead window cannot pull the start before the UTC day settles (two
    // hours after it ended), but with a late slot the lead can still start it before the slot.
    const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values('hn','hacker-news','hn:front','shared')
      on conflict (key) where scope='shared' do update set updated_at=now() returning id`.execute(t.systemDb)).rows[0]!;
    let hn: { workspaceId: string; userId: string };
    for (let i = 0; i < 10; i++) {
      hn = await workspace(`Lead HN subscriber ${i}`, 'UTC');
      if (leadOffsetMinutes(hn.workspaceId, 720) >= 240) break;
    }
    assert.ok(leadOffsetMinutes(hn!.workspaceId, 720) >= 240);
    await sql`insert into subscription(workspace_id,source_id) values(${hn!.workspaceId},${source.id})
      on conflict (workspace_id,source_id) do update set ended_at=null`.execute(t.systemDb);
    await saveSchedule(t.systemDb, hn!.workspaceId, { enabled: true, time: '06:00' }, hn!.userId, at('2026-06-09T23:30:00Z'));
    await setLeadMinutes(t.systemDb, 720);
    const [hnRow] = await listSchedules(t.systemDb, hn!.workspaceId);
    assert.equal(hnRow!.hn_subscribed, true);
    const hnReady = at('2026-06-10T02:00:00.000Z');
    assert.equal(nextSlot(hnRow!, 'UTC', at('2026-06-10T00:30:00Z'), 12, 720)!.at.toISOString(), hnReady.toISOString());
    assert.equal(scheduledStart('2026-06-10', '06:00', 'UTC', hn!.workspaceId, 720, true).toISOString(), hnReady.toISOString(),
      'a lead window does not pull an HN subscriber before the UTC day plus two hours');
    assert.deepEqual(mine(await tick(t.systemDb, at('2026-06-10T01:59:00Z')), hn!), [], 'HN day is not settled yet');
    assert.deepEqual(mine(await tick(t.systemDb, hnReady), hn!).map(o => [o.day, o.outcome]), [['2026-06-10', 'queued']]);
  } finally {
    await setLeadMinutes(t.systemDb, 0);
  }
});


test('HN subscribers with lead 0 start exactly at their slot in far-east time zones', { timeout: 30_000 }, async () => {
  await setLeadMinutes(t.systemDb, 0);
  const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
    values('hn','hacker-news','hn:front','shared')
    on conflict (key) where scope='shared' do update set updated_at=now() returning id`.execute(t.systemDb)).rows[0]!;
  // UTC+5:30, UTC+8 and UTC+14: all east of UTC+4, so the HN settle clamp is later than their slot.
  for (const zone of ['Asia/Kolkata', 'Asia/Shanghai', 'Pacific/Kiritimati']) {
    for (const time of ['00:30', '06:00']) {
      const ws = await workspace(`HN zero lead ${zone} ${time}`, zone);
      await sql`insert into subscription(workspace_id,source_id) values(${ws.workspaceId},${source.id})
        on conflict (workspace_id,source_id) do update set ended_at=null`.execute(t.systemDb);
      const slot = slotInstant('2026-06-10', time, zone);
      await saveSchedule(t.systemDb, ws.workspaceId, { enabled: true, time }, ws.userId, new Date(slot.getTime() - 60 * 60_000));
      const [row] = await listSchedules(t.systemDb, ws.workspaceId);
      assert.equal(row!.hn_subscribed, true);
      assert.equal(scheduledStart('2026-06-10', time, zone, ws.workspaceId, 0, true).toISOString(), slot.toISOString(),
        `${zone} ${time}: lead 0 starts at the slot, never later`);
      assert.equal(nextSlot(row!, zone, new Date(slot.getTime() - 60_000), 12, 0)!.at.toISOString(), slot.toISOString());
      assert.deepEqual(mine(await tick(t.systemDb, new Date(slot.getTime() - 60_000)), ws), [], `${zone} ${time}: not early`);
      assert.deepEqual(mine(await tick(t.systemDb, slot), ws).map(o => [o.day, o.outcome]), [['2026-06-10', 'queued']],
        `${zone} ${time}: queued at the slot, not missed`);
      await finish(ws.workspaceId);
    }
  }
});
