import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { normalizeEmail } from '../passwords.ts';
import { MailInputError, MailNotConfiguredError } from '../mail/send.ts';
import { InstanceNotSetUpError } from './settings.ts';
import { requestPasswordReset, requestVerificationByEmail } from './accounts.ts';
import { joinWaitlist, WaitlistInputError } from './waitlist.ts';

export type SignupRequestKind = 'password-reset' | 'verify-resend' | 'waitlist-join';

export interface SignupRequestPayload { requestId: string }

export const SIGNUP_REQUEST_TASK = 'signup_request';
export const SIGNUP_REQUEST_RETENTION_HOURS = 24;
/**
 * Tasks whose finished or stuck jobs housekeeping purges. Only the signup request: its row holds an
 * address. Mail jobs carry ids only, and deleting one mid-retry would strand its mail_send row.
 */
export const SIGNUP_JOB_TASK_IDENTIFIERS = ['signup_request'] as const;

/**
 * Queue the account lookup and any mail send as a small job, so the public HTTP path does the same
 * work for a known and an unknown address. The job payload holds only the request id; the row holds
 * the normalised address until the job runs or housekeeping deletes it within 24 hours.
 */
export async function enqueueSignupRequest(db: Kysely<Database>, kind: SignupRequestKind, email: string): Promise<void> {
  const id = randomUUID();
  const address = normalizeEmail(email);
  await db.transaction().execute(async trx => {
    await sql`insert into signup_request(id, kind, email) values (${id}, ${kind}, ${address})`.execute(trx);
    const payload: SignupRequestPayload = { requestId: id };
    await sql`select graphile_worker.add_job(${SIGNUP_REQUEST_TASK}, ${JSON.stringify(payload)}::json,
      queue_name := 'mail', max_attempts := 3, job_key := ${`signup-request:${id}`})`.execute(trx);
  });
}

function parsePayload(raw: unknown): SignupRequestPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.requestId !== 'string' || value.requestId.length < 8 || value.requestId.length > 64) return null;
  return { requestId: value.requestId };
}

/** The `signup_request` job: look up the address and queue any mail, then delete the request row. */
export async function runSignupRequestJob(
  db: Kysely<Database>, raw: unknown, opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const payload = parsePayload(raw);
  if (!payload) return;
  const row = (await sql<{ kind: SignupRequestKind; email: string }>`
    select kind, email from signup_request where id::text = ${payload.requestId}
  `.execute(db)).rows[0];
  if (!row) return;
  const env = opts.env ?? process.env;
  try {
    if (row.kind === 'password-reset') await requestPasswordReset(db, row.email, { env });
    else if (row.kind === 'verify-resend') await requestVerificationByEmail(db, row.email, { env });
    else await joinWaitlist(db, row.email, { env });
  } catch (error) {
    // Non-transient problems are swallowed so the row is cleaned up rather than retried forever.
    if (error instanceof MailNotConfiguredError || error instanceof InstanceNotSetUpError
      || error instanceof WaitlistInputError || error instanceof MailInputError) {
      await sql`delete from signup_request where id::text = ${payload.requestId}`.execute(db).catch(() => {});
      return;
    }
    throw error;
  }
  await sql`delete from signup_request where id::text = ${payload.requestId}`.execute(db);
}

/** Delete request rows older than 24 hours (a stuck or exhausted job may not have cleaned up). */
export async function purgeExpiredSignupRequests(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - SIGNUP_REQUEST_RETENTION_HOURS * 3600_000);
  const result = await sql<{ id: string }>`delete from signup_request where created_at < ${cutoff} returning id`.execute(db);
  return result.rows.length;
}

/** Delete exhausted or failed signup-related jobs, and any older than 24 hours. */
export async function purgeExpiredSignupJobs(db: Kysely<Database>, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - SIGNUP_REQUEST_RETENTION_HOURS * 3600_000);
  const result = await sql<{ id: string }>`
    delete from graphile_worker._private_jobs j
    using graphile_worker._private_tasks t
    where j.task_id = t.id
      and t.identifier = any(${[...SIGNUP_JOB_TASK_IDENTIFIERS]}::text[])
      and j.locked_at is null
      and (j.attempts >= j.max_attempts or j.updated_at < ${cutoff})
    returning j.id
  `.execute(db);
  return result.rows.length;
}
