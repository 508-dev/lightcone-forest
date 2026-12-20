/**
 * Self-hosted error tracking (#30), built on #44's sanitised codes.
 *
 * Records unexpected errors (uncaught exceptions, failed jobs, 500 responses, model call failures)
 * in `error_event` with a time, a place (route pattern or task name), a sanitised code and a stack
 * trace. Message text is never stored: stacks are reduced to their `at ...` frames and any line
 * containing the error's message is dropped. Rows are kept for 14 days.
 */
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { modelErrorCode } from '../enrich/errors.ts';

export const ERROR_RETENTION_DAYS = 14;

const PLACE_SAFE = /^[a-z0-9:_.\/-]{1,100}$/;
const CODE_SAFE = /^[a-z0-9-]{1,64}$/;

/** A fixed, safe place name (route pattern or task name), never a URL with a token or query. */
export function safePlace(value: string, fallback = 'unknown'): string {
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9:_.\/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
  return PLACE_SAFE.test(cleaned) ? cleaned : fallback;
}

export function safeCode(value: string, fallback = 'unexpected-error'): string {
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return CODE_SAFE.test(cleaned) ? cleaned : fallback;
}

/**
 * A fixed code for an unexpected error. Known model errors use #44's codes; everything else is
 * one of a small fixed set chosen by the caller, never exception text.
 */
export function unexpectedErrorCode(error: unknown, fallback = 'unexpected-error'): string {
  if (error instanceof Error && error.name === 'QuotaError') return 'quota-exceeded';
  const model = modelErrorCode(error);
  if (model !== 'model-error') return model;
  return safeCode(fallback);
}

/**
 * Keep only stack frames, never the message line. The first line of an Error's stack repeats the
 * error's message, and messages can contain reader data, so it is always dropped.
 */
export function sanitizeStack(error: unknown, now: Date = new Date()): string {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return '';
  const message = error.message ?? '';
  const lines = error.stack.split(/\r?\n/);
  const frames: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === 0 && !/^\s+at\s/.test(line)) continue;
    if (!/^\s*at\s/.test(line)) continue;
    if (message && line.includes(message)) continue;
    // A frame contains identifiers and file positions only; cap its length defensively.
    frames.push(line.trim().slice(0, 300));
    if (frames.length >= 40) break;
  }
  const text = frames.join('\n');
  return text.slice(0, 7500);
}

export interface ErrorRecordInput {
  place: string;
  code: string;
  error?: unknown;
  stack?: string;
  now?: Date;
}

/** Insert one sanitised error event. Never stores an error message or any data text. */
export async function recordError(db: Kysely<Database>, input: ErrorRecordInput): Promise<void> {
  const place = safePlace(input.place);
  const code = safeCode(input.code);
  const stack = (input.stack !== undefined ? input.stack : sanitizeStack(input.error)).slice(0, 7500);
  await sql`insert into error_event (created_at, place, code, stack)
    values (${input.now ?? new Date()}, ${place}, ${code}, ${stack})`.execute(db);
}

/** Most errors should not mask the response or the job result they describe. */
export function recordErrorSafely(db: Kysely<Database>, input: ErrorRecordInput): Promise<void> {
  return recordError(db, input).catch(() => {});
}

export { errorSummary24h, type ErrorSummaryRow } from '../console/queries.ts';

/** Delete error events older than 14 days. Returns the number removed. */
export async function purgeExpiredErrors(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - ERROR_RETENTION_DAYS * 24 * 3600_000);
  const result = await sql<{ id: string }>`delete from error_event where created_at < ${cutoff} returning id`.execute(db);
  return result.rows.length;
}

/** The place recorded for a failed HTTP response: the route pattern or a generic label. */
export function routePlace(c: { req: { method: string; routePath?: string } }, fallback: string): string {
  const path = typeof c.req.routePath === 'string' && c.req.routePath.startsWith('/') ? c.req.routePath : '';
  return safePlace(`${c.req.method.toLowerCase()}:${path || fallback}`, `route:${fallback}`);
}
