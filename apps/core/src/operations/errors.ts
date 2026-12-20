/**
 * Self-hosted error tracking (#30), built on #44's sanitised codes.
 *
 * Records unexpected errors (uncaught exceptions, failed jobs, 500 responses, model call failures)
 * in `error_event`, grouped per minute by place, code and stack hash with a count. Message text is
 * never stored: the exact `name: message` header is cut by length and only the trailing block of
 * strict stack-frame lines is kept. Rows are kept for 14 days.
 */
import { createHash } from 'node:crypto';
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

// A strict V8 stack frame: "    at fn (file:///x.ts:1:2)", "    at async file:...", bare paths.
const FRAME = /^\s{4}at (?:async )?(?:(?:new )?[^(\n]+ \((?:(?:file|node|\/)[^\n)]*):\d+:\d+\)|(?:(?:file|node|\/)[^\n)]*):\d+:\d+)$/;

/**
 * Keep only a trailing contiguous block of strict stack frames. The exact `name: message` header
 * is removed by length first (V8 repeats multi-line messages in it); if the header cannot be
 * matched, nothing above the trailing frame block is trusted either.
 */
export function sanitizeStack(error: unknown): string {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return '';
  const name = error.name || 'Error';
  const message = error.message ?? '';
  const stack = error.stack;
  let body: string;
  const header = message === '' ? name : `${name}: ${message}`;
  if (stack === header) return '';
  if (stack.startsWith(header)) {
    body = stack.slice(header.length);
    if (body.startsWith('\r\n')) body = body.slice(2);
    else if (body.startsWith('\n')) body = body.slice(1);
  } else if (message === '' && (stack.startsWith(`${name}\n`) || stack.startsWith(`${name}\r\n`))) {
    body = stack.slice(name.length).replace(/^\r?\n/, '');
  } else {
    // The header does not match the error's current name/message (it was changed after
    // construction): drop the stack entirely rather than guess where message text ends.
    return '';
  }
  const lines = body.split(/\r?\n/);
  let end = lines.length - 1;
  while (end >= 0 && lines[end]!.trim() === '') end--;
  const frames: string[] = [];
  for (let i = end; i >= 0; i--) {
    const line = lines[i]!;
    if (!FRAME.test(line)) break;
    frames.push(line.trim().slice(0, 300));
    if (frames.length >= 40) break;
  }
  frames.reverse();
  return frames.join('\n').slice(0, 7500);
}

export interface ErrorRecordInput {
  place: string;
  code: string;
  error?: unknown;
  stack?: string;
  now?: Date;
}

/**
 * Upsert one sanitised error event into its minute bucket. Never stores an error message or any
 * data text. The same place, code and stack hash within a minute increments the count.
 */
export async function recordError(db: Kysely<Database>, input: ErrorRecordInput): Promise<void> {
  const now = input.now ?? new Date();
  const bucket = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const place = safePlace(input.place);
  const code = safeCode(input.code);
  const stack = (input.stack !== undefined ? input.stack : sanitizeStack(input.error)).slice(0, 7500);
  const stackHash = createHash('sha256').update(stack).digest('hex');
  await sql`insert into error_event (created_at, last_seen_at, place, code, stack_hash, stack, count)
    values (${bucket}, ${now}, ${place}, ${code}, ${stackHash}, ${stack}, 1)
    on conflict (created_at, place, code, stack_hash) do update set
      count = error_event.count + 1,
      last_seen_at = greatest(error_event.last_seen_at, excluded.last_seen_at)
  `.execute(db);
}

/** Most errors should not mask the response or the job result they describe. */
export function recordErrorSafely(db: Kysely<Database>, input: ErrorRecordInput): Promise<void> {
  return recordError(db, input).catch(() => {});
}

export { errorSummary24h, type ErrorSummaryRow } from '../console/queries.ts';

/** Delete error events older than 14 days. Returns the number of grouped rows removed. */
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
