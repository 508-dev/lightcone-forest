import { z } from 'zod';

/**
 * An ISO 8601 UTC timestamp in the exact canonical form produced by
 * Date.prototype.toISOString(), e.g. "2026-12-10T10:30:00.000Z". Rejects
 * anything Date would normalise (missing milliseconds, non-UTC offsets,
 * lowercase "z", etc.) as well as unparseable strings.
 */
export const isoUtcSchema = z.string().refine(
  (value) => {
    const parsed = new Date(value);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
  },
  { message: 'must be an ISO 8601 UTC timestamp (Date.toISOString() form)' },
);
