/**
 * An edition's day in words. The period is a calendar date ("2026-12-18"), not a moment, so it
 * is formatted as that date in every time zone: a reader in Auckland and one in Lima both see the
 * day the edition is for. The built time, which is a moment, is shown in the reader's own zone.
 */
const WEEKDAY_DAY_MONTH_YEAR = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const WEEKDAY_DAY_MONTH = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function parse(period: string): Date | null {
  if (!ISO_DAY.test(period)) return null;
  const date = new Date(`${period}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(period) ? date : null;
}

/** "Friday 18 December 2026". A period that is not a date comes back unchanged. */
export function dayInWords(period: string): string {
  const date = parse(period);
  return date ? WEEKDAY_DAY_MONTH_YEAR.format(date).replace(',', '') : period;
}

/** "Thursday 17 December": the same without the year, for a link to a neighbouring day. */
export function shortDayInWords(period: string): string {
  const date = parse(period);
  return date ? WEEKDAY_DAY_MONTH.format(date).replace(',', '') : period;
}

/** The title feeds and pages show for a daily edition, never with an ISO date. */
export function editionName(kind: string, period: string, storedTitle: string | null): string {
  if (kind === 'daily' && parse(period)) return `Daily edition, ${dayInWords(period)}`;
  return storedTitle ?? `${kind} ${period}`;
}

/** "22:45 UTC": a 24-hour time in a zone. */
export function timeInZone(value: Date | string, zone: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).format(date);
}

/** "Friday 18 December 2026, 22:45 UTC": a moment, in the reader's zone, in the same style as the edition's day. */
export function momentInWords(value: Date | string, zone: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(date).replace(',', '');
  return `${day}, ${timeInZone(date, zone)}`;
}
