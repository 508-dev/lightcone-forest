/**
 * The daily edition on a schedule. Off by default; when on, a workspace's edition for yesterday is
 * made every day at a local time (06:00 unless changed) in the workspace's time zone, by the same
 * pipeline as Today's button.
 *
 * The core checks once a minute (`startScheduler`), only while its job runner is active, so with
 * `LF_JOBS=off` nothing is scheduled, and only one core per database ever schedules (the runner's
 * lease). Each local day's slot is handled once, recorded in `edition_schedule.last_day`:
 * - clocks falling back can't run a day twice, and a time inside a spring-forward gap runs at the
 *   first minute after it;
 * - a slot missed while the core was down or the machine asleep still runs if the core comes back
 *   within the catch-up window (12 hours unless changed); older slots are recorded as missed and logged;
 * - while a run is active in the workspace the slot waits for it, or counts as done if that run is for
 *   the same day.
 * Times are always passed in, so tests drive it with a fake clock.
 */
import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from './db/types.ts';
import { requestRun } from './pipeline/runs.ts';
import { HN_SETTLE_MS } from './pipeline/steps.ts';

export const DEFAULT_TIME = '06:00';
export const CATCH_UP_KEY = 'schedule.catch_up_hours';
export const DEFAULT_CATCH_UP_HOURS = 12;
export const LEAD_KEY = 'schedule.lead_minutes';
export const DEFAULT_LEAD_MINUTES = 0;
export const MAX_LEAD_MINUTES = 1440;
const MINUTE = 60_000;

export interface ScheduleRow {
  workspace_id: string; enabled: boolean; local_time: string; last_day: string | null;
  last_outcome: string | null; last_message: string | null; last_run_id: string | null; last_at: Date | null;
}
export interface WorkspaceSchedule extends ScheduleRow { name: string; slug: string; timezone: string; hn_subscribed: boolean }

/** The local date and minute of the day at an instant. */
export function wallClock(at: Date, timezone: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${part('year')}-${part('month')}-${part('day')}`, minutes: Number(part('hour')) * 60 + Number(part('minute')) };
}
const localMs = (at: number, timezone: string) => {
  const wall = wallClock(new Date(at), timezone);
  return Date.parse(`${wall.date}T00:00:00Z`) + wall.minutes * MINUTE;
};
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
}
export function validTime(value: string): boolean { return /^([01]\d|2[0-3]):[0-5]\d$/.test(value); }

/**
 * The first instant on a local date whose wall clock reads `time` or later. When clocks fall back and
 * the time happens twice, that is the first; when they spring forward over it, the first minute after.
 */
export function slotInstant(date: string, time: string, timezone: string): Date {
  const [h, m] = time.split(':').map(Number) as [number, number];
  const target = Date.parse(`${date}T00:00:00Z`) + (h * 60 + m) * MINUTE;
  // The UTC offsets in force a day either side cover both sides of any clock change that day.
  const offsets = new Set([-1, 0, 1].map((days) => { const probe = target + days * 86_400_000; return localMs(probe, timezone) - probe; }));
  const candidates = [...offsets].map((offset) => target - offset);
  const exact = candidates.filter((c) => localMs(c, timezone) === target);
  if (exact.length) return new Date(Math.min(...exact));
  // A spring-forward gap: find the first minute whose wall clock is past the target.
  let lo = Math.min(...candidates), hi = Math.max(...candidates);
  while (hi - lo > MINUTE) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE;
    if (localMs(mid, timezone) >= target) hi = mid; else lo = mid;
  }
  return new Date(hi);
}

/** The local date of the latest slot at or before `now`. */
export function latestPastSlot(now: Date, time: string, timezone: string): string {
  const today = wallClock(now, timezone).date;
  return slotInstant(today, time, timezone).getTime() <= now.getTime() ? today : addDays(today, -1);
}

/**
 * When a slot's run actually starts: the slot minus the workspace's deterministic lead offset, but
 * never before the edition day has ended in the workspace's time zone, and for workspaces that
 * subscribe to Hacker News never before that UTC day has settled (two hours after it ended). The
 * lead window only limits how early a run may start: the result is never later than the slot.
 */
export function scheduledStart(date: string, localTime: string, timezone: string, workspaceId: string,
  lead: number, hnSubscribed: boolean): Date {
  const slot = slotInstant(date, localTime, timezone);
  const offset = leadOffsetMinutes(workspaceId, lead);
  const editionDay = addDays(date, -1);
  // The edition day ends at local midnight at the start of `date`.
  let earliest = slotInstant(date, '00:00', timezone).getTime();
  if (hnSubscribed) {
    const hnReady = Date.parse(`${editionDay}T00:00:00.000Z`) + 86_400_000 + HN_SETTLE_MS;
    earliest = Math.max(earliest, hnReady);
  }
  // The clamp only limits how early a lead window may start: never move a run later than its slot.
  const start = Math.max(slot.getTime() - offset * MINUTE, earliest);
  return new Date(Math.min(slot.getTime(), start));
}

/**
 * The next slot this schedule will handle, when its run will actually start, and whether it is
 * already due (waiting for the next check or for an active run). Null when off.
 */
export function nextSlot(row: Pick<ScheduleRow, 'enabled' | 'local_time' | 'last_day'> & { workspace_id?: string; hn_subscribed?: boolean },
  timezone: string, now: Date, catchUpHours: number, lead = 0):
  { day: string; at: Date; due: boolean } | null {
  if (!row.enabled) return null;
  const today = wallClock(now, timezone).date;
  for (let offset = -1; offset <= 2; offset++) {
    const day = addDays(today, offset);
    if (row.last_day && day <= row.last_day) continue;
    const slotAt = slotInstant(day, row.local_time, timezone);
    const at = scheduledStart(day, row.local_time, timezone, row.workspace_id ?? '', lead, row.hn_subscribed ?? false);
    if (now.getTime() - slotAt.getTime() > catchUpHours * 3600_000) continue;
    return { day, at, due: at.getTime() <= now.getTime() };
  }
  return null;
}

export async function catchUpHours(db: Kysely<Database>): Promise<number> {
  const value = (await sql<{ value: unknown }>`select value from instance_setting where key = ${CATCH_UP_KEY}`.execute(db)).rows[0]?.value;
  return typeof value === 'number' && value >= 0 && value <= 48 ? value : DEFAULT_CATCH_UP_HOURS;
}
export async function setCatchUpHours(db: Kysely<Database>, hours: number): Promise<void> {
  if (!Number.isInteger(hours) || hours < 0 || hours > 48) throw new Error('Use a whole number of hours from 0 to 48.');
  await sql`insert into instance_setting (key, value) values (${CATCH_UP_KEY}, ${JSON.stringify(hours)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(db);
}

export async function leadMinutes(db: Kysely<Database>): Promise<number> {
  const value = (await sql<{ value: unknown }>`select value from instance_setting where key = ${LEAD_KEY}`.execute(db)).rows[0]?.value;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_LEAD_MINUTES ? value : DEFAULT_LEAD_MINUTES;
}
export async function setLeadMinutes(db: Kysely<Database>, minutes: number): Promise<void> {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_LEAD_MINUTES) {
    throw new Error(`Use a whole number of minutes from 0 to ${MAX_LEAD_MINUTES}.`);
  }
  await sql`insert into instance_setting (key, value) values (${LEAD_KEY}, ${JSON.stringify(minutes)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(db);
}

/**
 * How many minutes before its slot a workspace starts, spread deterministically over the lead
 * window by workspace id. With no window every workspace starts at its slot (0).
 */
export function leadOffsetMinutes(workspaceId: string, lead: number): number {
  if (!Number.isInteger(lead) || lead <= 0) return 0;
  const digest = createHash('sha256').update(workspaceId).digest();
  const value = digest.readUIntBE(0, 6); // 48 bits, exact in a JavaScript number
  return value % (lead + 1);
}

/** Every workspace with its schedule, off when none was ever saved. */
export async function listSchedules(db: Kysely<Database>, workspaceId?: string): Promise<WorkspaceSchedule[]> {
  return (await sql<WorkspaceSchedule>`select w.id as workspace_id, w.name, w.slug,
      coalesce(tz.value #>> '{}', 'UTC') as timezone, coalesce(s.enabled, false) as enabled,
      coalesce(s.local_time, ${DEFAULT_TIME}) as local_time, s.last_day, s.last_outcome, s.last_message, s.last_run_id, s.last_at,
      exists(select 1 from subscription sub join source hn on hn.id = sub.source_id
        where sub.workspace_id = w.id and sub.ended_at is null and hn.scope = 'shared' and hn.key = 'hn:front') as hn_subscribed
    from workspace w
    left join edition_schedule s on s.workspace_id = w.id
    left join workspace_setting tz on tz.workspace_id = w.id and tz.key = 'edition.timezone'
    where ${workspaceId ?? null}::uuid is null or w.id = ${workspaceId ?? null}::uuid
    order by w.name, w.id`.execute(db)).rows;
}

/**
 * Turns a schedule on or off or changes its time. A slot already past today is not run: the next one
 * is the first after this change.
 */
export async function saveSchedule(db: Kysely<Database>, workspaceId: string, input: { enabled: boolean; time: string },
  actorUserId: string | null, now = new Date()): Promise<void> {
  if (!validTime(input.time)) throw new Error('Enter a time such as 06:00.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId)) throw new Error('Workspace not found.');
  const [current] = await listSchedules(db, workspaceId);
  if (!current) throw new Error('Workspace not found.');
  const past = latestPastSlot(now, input.time, current.timezone);
  const last = current.last_day && current.last_day > past ? current.last_day : past;
  await sql`insert into edition_schedule (workspace_id, enabled, local_time, last_day, updated_by)
    values (${workspaceId}, ${input.enabled}, ${input.time}, ${last}, ${actorUserId})
    on conflict (workspace_id) do update set enabled = excluded.enabled, local_time = excluded.local_time,
      last_day = excluded.last_day, updated_by = excluded.updated_by, updated_at = now()`.execute(db);
}

export interface TickOutcome { workspaceId: string; day: string; outcome: 'queued' | 'missed' | 'already-running' | 'no-account' | 'waiting'; runId?: string }

/** One check: queue the due slots, record the missed ones. Runs only in the core that holds the job runner. */
export async function tick(db: Kysely<Database>, now: Date, log: (message: string) => void = () => {}): Promise<TickOutcome[]> {
  const [hours, lead] = await Promise.all([catchUpHours(db), leadMinutes(db)]);
  const outcomes: TickOutcome[] = [];
  for (const ws of (await listSchedules(db)).filter((s) => s.enabled)) {
    const today = wallClock(now, ws.timezone).date;
    let last = ws.last_day;
    for (const day of [addDays(today, -1), today, addDays(today, 1)]) {
      if (last && day <= last) continue;
      const slotAt = slotInstant(day, ws.local_time, ws.timezone);
      const at = scheduledStart(day, ws.local_time, ws.timezone, ws.workspace_id, lead, ws.hn_subscribed);
      if (at.getTime() > now.getTime()) continue;
      const editionDay = addDays(day, -1);
      const record = async (outcome: TickOutcome['outcome'], message: string, runId: string | null = null) => {
        await sql`update edition_schedule set last_day = ${day}, last_outcome = ${outcome}, last_message = ${message},
          last_run_id = ${runId}, last_at = ${now} where workspace_id = ${ws.workspace_id}
          and (last_day is null or last_day < ${day})`.execute(db);
        last = day;
        outcomes.push({ workspaceId: ws.workspace_id, day, outcome, ...(runId ? { runId } : {}) });
      };
      if (now.getTime() - slotAt.getTime() > hours * 3600_000) {
        const message = `Missed the ${ws.local_time} edition of ${day}: the core was not running within ${hours} hours of it.`;
        await record('missed', message);
        log(`Schedule: ${ws.slug}: ${message}`);
        continue;
      }
      const active = (await sql<{ day: string }>`select day from pipeline_run where workspace_id = ${ws.workspace_id}
        and status in ('queued','running','cancelling')`.execute(db)).rows[0];
      if (active) {
        if (active.day === editionDay) await record('already-running', `A run for ${editionDay} was already active.`);
        else outcomes.push({ workspaceId: ws.workspace_id, day, outcome: 'waiting' });
        break;
      }
      const owner = (await sql<{ user_id: string }>`select m.user_id from membership m join app_user u on u.id = m.user_id
        where m.workspace_id = ${ws.workspace_id} order by (m.role = 'owner') desc, m.created_at limit 1`.execute(db)).rows[0];
      if (!owner) { await record('no-account', 'This workspace has no account to run as.'); continue; }
      const run = await requestRun(db, ws.workspace_id, owner.user_id, editionDay);
      if ((run as { existing?: boolean }).existing) { outcomes.push({ workspaceId: ws.workspace_id, day, outcome: 'waiting' }); break; }
      await record('queued', `Made the edition of ${editionDay}.`, run.id);
      log(`Schedule: ${ws.slug}: queued the edition of ${editionDay}.`);
    }
  }
  return outcomes;
}

/**
 * Checks once a minute while the job runner is active. With jobs off it does nothing and says so.
 * The timer functions are injectable for tests.
 */
export function startScheduler(db: Kysely<Database>, options: { active: boolean; now?: () => Date; log?: (message: string) => void;
  setInterval?: (fn: () => void, ms: number) => unknown; clearInterval?: (handle: unknown) => void }): { active: boolean; stop: () => Promise<void> } {
  if (!options.active) return { active: false, stop: async () => {} };
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((message: string) => console.log(message));
  let running: Promise<unknown> = Promise.resolve();
  let busy = false;
  const check = () => {
    if (busy) return;
    busy = true;
    running = tick(db, now(), log).catch(() => log('Schedule: the check failed; it will try again in a minute.')).finally(() => { busy = false; });
  };
  const handle = (options.setInterval ?? setInterval)(check, MINUTE);
  check();
  return { active: true, stop: async () => { (options.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(handle); await running; } };
}
