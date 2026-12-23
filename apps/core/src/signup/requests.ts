import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { normalizeEmail } from '../passwords.ts';
import { MailNotConfiguredError } from '../mail/send.ts';
import { InstanceNotSetUpError } from './settings.ts';
import { requestPasswordReset, requestVerificationByEmail } from './accounts.ts';
import { joinWaitlist, WaitlistInputError } from './waitlist.ts';

export type SignupRequestKind = 'password-reset' | 'verify-resend' | 'waitlist-join';

export interface SignupRequestPayload {
  kind: SignupRequestKind;
  email: string;
}

export const SIGNUP_REQUEST_TASK = 'signup_request';

/**
 * Queue the account lookup and any mail send as a small job, so the public HTTP path does the same
 * work for a known and an unknown address. The payload holds only the kind and the normalised
 * address; tokens are still created only when the mail send row is rendered.
 */
export async function enqueueSignupRequest(db: Kysely<Database>, kind: SignupRequestKind, email: string): Promise<void> {
  const payload: SignupRequestPayload = { kind, email: normalizeEmail(email) };
  await sql`select graphile_worker.add_job(${SIGNUP_REQUEST_TASK}, ${JSON.stringify(payload)}::json,
    queue_name := 'mail', max_attempts := 3, job_key := ${`signup-request:${randomUUID()}`})`.execute(db);
}

function parsePayload(raw: unknown): SignupRequestPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.kind !== 'password-reset' && value.kind !== 'verify-resend' && value.kind !== 'waitlist-join') return null;
  if (typeof value.email !== 'string' || value.email.length === 0 || value.email.length > 320) return null;
  return { kind: value.kind, email: normalizeEmail(value.email) };
}

/** The `signup_request` job: look up the address and queue any mail. */
export async function runSignupRequestJob(
  db: Kysely<Database>, raw: unknown, opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const payload = parsePayload(raw);
  if (!payload) return;
  const env = opts.env ?? process.env;
  try {
    if (payload.kind === 'password-reset') await requestPasswordReset(db, payload.email, { env });
    else if (payload.kind === 'verify-resend') await requestVerificationByEmail(db, payload.email, { env });
    else await joinWaitlist(db, payload.email, { env });
  } catch (error) {
    if (error instanceof MailNotConfiguredError || error instanceof InstanceNotSetUpError || error instanceof WaitlistInputError) return;
    throw error;
  }
}
