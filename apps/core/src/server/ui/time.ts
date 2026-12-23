import type { Session } from '../../login-auth.ts';
import type { UiContext } from './context.ts';
import { withUserScope } from '../../db/scope.ts';
import { dayInWords, shortDayInWords, momentInWords, timeInZone } from '../../edition/day.ts';
import { loadEditionSettings } from '../../edition/settings.ts';
import { html, type Html } from './html.ts';

/** Server-rendered local time in the app's editorial style: "Saturday 19 December 2026, 06:30 UTC". */
export function localTime(value: Date | string | null | undefined, zone: string): Html {
  if (!value) return html`Never`;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return html`Unknown`;
  return html`<time datetime="${date.toISOString()}">${momentInWords(date, zone)}</time>`;
}

/** Shorter row timestamp: "19 December, 06:30 UTC". */
export function localTimeShort(value: Date | string | null | undefined, zone: string): Html {
  if (!value) return html`Never`;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return html`Unknown`;
  const p = dateParts(date, zone);
  return html`<time datetime="${date.toISOString()}">${p.day} ${p.month}, ${timeInZone(date, zone)}</time>`;
}

export async function workspaceZone(ctx: UiContext, session: Session): Promise<string> {
  return withUserScope(ctx.appDb, session.userId, session.workspaceId,
    async db => (await loadEditionSettings(db, session.workspaceId)).timezone);
}

/** Parse a YYYY-MM-DD calendar day as noon UTC so UTC formatting never shifts days. */
function parseCalendarDay(day: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return Number.isFinite(d.getTime()) ? d : null;
}

function dateParts(date: Date, zone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const out: Record<string, string> = {};
  for (const p of parts) out[p.type] = p.value;
  return out;
}

/** Calendar date in words: "Friday 18 December 2026" (shared with #13 edition/day.ts). */
export function formatDayLong(day: string): string {
  return dayInWords(day);
}

/** Weekday + day + month: "Friday 18 December" (shared with #13 edition/day.ts). */
export function formatDayWeekdayDate(day: string): string {
  return shortDayInWords(day);
}

/** ICU-independent weekday: "Friday". */
export function formatDayWeekday(day: string): string {
  const d = parseCalendarDay(day);
  if (!d) return day;
  return dateParts(d, 'UTC').weekday ?? day;
}

/** ICU-independent short day: "18 December". */
export function formatDayShort(day: string): string {
  const d = parseCalendarDay(day);
  if (!d) return day;
  const p = dateParts(d, 'UTC');
  return `${p.day} ${p.month}`;
}

/**
 * Shared editorial timestamp in the reader's time zone, using formatToParts so
 * punctuation never varies across ICU builds: "Friday 18 December at 22:45".
 */
export function formatEditorialTime(value: Date | string | null | undefined, zone: string): Html {
  if (!value) return html`Never`;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return html`Unknown`;
  const p = dateParts(date, zone);
  return html`<time datetime="${date.toISOString()}">${p.weekday} ${p.day} ${p.month} at ${p.hour}:${p.minute}</time>`;
}

/** Same-day clock time only ("22:45") when the date was already stated on the same line. */
export function formatClock(value: Date | string | null | undefined, zone: string): Html {
  if (!value) return html`Unknown`;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return html`Unknown`;
  const p = dateParts(date, zone);
  return html`<time datetime="${date.toISOString()}">${p.hour}:${p.minute}</time>`;
}

/** Calendar key (YYYY-MM-DD) for a timestamp in the reader's time zone. */
export function calendarDayInZone(date: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const part = (name: string) => parts.find(p => p.type === name)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
