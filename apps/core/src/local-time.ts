/** Small calendar helpers shared by scheduling and quota day boundaries. */

const MINUTE = 60_000;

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
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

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
