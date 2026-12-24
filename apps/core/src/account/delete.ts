import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { DUMMY_HASH, verifyPassword } from '../passwords.ts';
import { appendDeletion } from './deletions.ts';
import { recordErrorSafely, safeCode } from '../operations/errors.ts';
import { billingCleanupEntriesForWorkspaces, enqueueBillingCleanup } from '../billing/cleanup.ts';

export type DeleteAccountError = 'not-found' | 'invalid-password' | 'last-admin';

export interface DeleteAccountOutcome {
  ok: boolean;
  error?: DeleteAccountError;
  deletedWorkspaces: number;
  leftWorkspaces: number;
}

/**
 * Billing cleanup (#34). Runs inside the account-deletion transaction before any row is removed.
 * It never calls Stripe: each workspace with Stripe ids gets a `billing_cleanup` job carrying only
 * those ids, and the row cascades away with the workspace. For a deletion the job cancels the
 * subscription and deletes the customer, retrying if Stripe is unreachable, so deletion never waits
 * on Stripe.
 */
export async function cancelBilling(db: Kysely<Database>, workspaceIds: readonly string[]): Promise<void> {
  const entries = await billingCleanupEntriesForWorkspaces(db, workspaceIds);
  if (entries.length) await enqueueBillingCleanup(db, entries);
}

/** Whether this account is the last instance admin and therefore cannot be deleted. */
export async function isLastInstanceAdmin(db: Kysely<Database>, userId: string): Promise<boolean> {
  const row = (await sql<{ is_admin: boolean; active: boolean; others: string }>`
    select u.is_admin, l.disabled_at is null as active,
      (select count(*)::text from app_user a join login_identity al on al.user_id = a.id
        where a.is_admin and a.id <> u.id and al.disabled_at is null) as others
    from app_user u left join login_identity l on l.user_id = u.id
    where u.id = ${userId}
  `.execute(db)).rows[0];
  return Boolean(row?.is_admin && row?.active) && Number(row?.others ?? 0) === 0;
}

/**
 * The deletion body, for callers that already hold a transaction (lapse deletion re-checks billing
 * in it):
 * - each workspace where the user is the only member is deleted with its personal data;
 * - each shared workspace stays for the other members, while the user's votes, devices, sessions,
 *   credentials and membership go and history that named the user is anonymised by foreign keys;
 * - llm_usage loses its workspace link and keeps its counts.
 * With `password` set the password is checked like sign-in (including backoff) inside the same
 * transaction; a wrong password deletes nothing. Operators using the CLI omit it.
 */
export async function deleteAccountInTransaction(
  trx: Kysely<Database>,
  userId: string,
  opts: { password?: string; recordDeletion?: boolean; now?: Date; ledgerPath?: string | null } = {},
): Promise<DeleteAccountOutcome> {
  const user = (await sql<{ id: string; workspace_id: string; is_admin: boolean; home_is_demo: boolean }>`
    select u.id, u.workspace_id, u.is_admin, coalesce(w.is_demo, false) as home_is_demo
    from app_user u left join workspace w on w.id = u.workspace_id
    where u.id = ${userId} for update of u
  `.execute(trx)).rows[0];
  if (!user) return { ok: false, error: 'not-found', deletedWorkspaces: 0, leftWorkspaces: 0 };

  if (opts.password !== undefined) {
    const identity = (await sql<{
      password_hash: string | null; disabled_at: Date | null; failed_attempts: number; next_allowed_at: Date | null;
    }>`select password_hash, disabled_at, failed_attempts, next_allowed_at
      from login_identity where user_id = ${userId} for update`.execute(trx)).rows[0];
    const valid = await verifyPassword(opts.password, identity?.password_hash ?? DUMMY_HASH);
    if (!identity || identity.disabled_at || (identity.next_allowed_at && identity.next_allowed_at.getTime() > Date.now())) {
      return { ok: false, error: 'invalid-password', deletedWorkspaces: 0, leftWorkspaces: 0 };
    }
    if (!valid || !identity.password_hash) {
      const seconds = Math.min(900, 2 ** Math.min(identity.failed_attempts, 10));
      await sql`update login_identity set failed_attempts = failed_attempts + 1,
        next_allowed_at = now() + ${seconds} * interval '1 second', updated_at = now()
        where user_id = ${userId}`.execute(trx);
      return { ok: false, error: 'invalid-password', deletedWorkspaces: 0, leftWorkspaces: 0 };
    }
  }

  // Serialize the last-admin check against concurrent deletions and disables.
  await sql`select pg_advisory_xact_lock(5151, 7)`.execute(trx);
  if (user.is_admin) {
    const others = Number((await sql<{ n: string }>`
      select count(*)::text as n from app_user a join login_identity l on l.user_id = a.id
      where a.is_admin and a.id <> ${userId} and l.disabled_at is null
    `.execute(trx)).rows[0]!.n);
    if (others === 0) return { ok: false, error: 'last-admin', deletedWorkspaces: 0, leftWorkspaces: 0 };
  }

  const memberships = (await sql<{ workspace_id: string }>`
    select workspace_id from membership where user_id = ${userId} order by created_at, workspace_id
  `.execute(trx)).rows.map(row => row.workspace_id);
  const workspaceIds = [...new Set([...memberships, user.workspace_id])];
  const sole: string[] = [];
  const shared: string[] = [];
  for (const workspaceId of workspaceIds) {
    const workspace = (await sql<{ is_demo: boolean; other: boolean }>`
      select w.is_demo, (
        exists(select 1 from membership where workspace_id = w.id and user_id <> ${userId})
        or exists(select 1 from app_user where workspace_id = w.id and id <> ${userId})
      ) as other
      from workspace w where w.id = ${workspaceId}
    `.execute(trx)).rows[0];
    // The demo workspace is never a sole personal workspace: it always survives account deletion.
    ((workspace?.is_demo || workspace?.other) ? shared : sole).push(workspaceId);
  }

  await cancelBilling(trx, workspaceIds);
  // Notes on actions targeting this account may contain its email or other personal details.
  await sql`update admin_action set note = null where target_user_id = ${userId}`.execute(trx);
  // Mail delivery records carry the recipient address; clear the account's rows and any row sent
  // to its address, including those with no user link.
  const emails = (await sql<{ normalized_email: string }>`select normalized_email from login_identity
    where user_id = ${userId}`.execute(trx)).rows.map(row => row.normalized_email);
  for (const email of emails) {
    await sql`delete from mail_send where recipient = ${email}`.execute(trx);
    await sql`delete from waitlist_entry where email = ${email}`.execute(trx);
    await sql`delete from signup_request where email = ${email}`.execute(trx);
  }
  await sql`delete from mail_send where user_id = ${userId}`.execute(trx);

  for (const workspaceId of sole) {
    await sql`delete from workspace where id = ${workspaceId}`.execute(trx);
  }
  // If the home workspace was sole, its cascade has already removed the account row. The demo's
  // minimal owner is part of the workspace and stays too.
  if (!user.home_is_demo) await sql`delete from app_user where id = ${userId}`.execute(trx);

  return { ok: true, deletedWorkspaces: sole.length, leftWorkspaces: shared.length };
}

/** Record a committed deletion in the opt-in ledger; never undone, fixed error code on failure. */
export async function recordDeletionLedger(
  db: Kysely<Database>, userId: string,
  opts: { recordDeletion?: boolean; now?: Date; ledgerPath?: string | null } = {},
): Promise<void> {
  try {
    await appendDeletion(userId, { at: opts.now, path: opts.ledgerPath, enabled: opts.recordDeletion });
  } catch {
    // The deletion has committed; keep it successful for the reader and record a fixed error so
    // lf check can warn that a restore could bring this account back.
    await recordErrorSafely(db, {
      place: 'account:deletion-ledger',
      code: safeCode('deletion-ledger-write-failed'),
    });
  }
}

export async function deleteAccount(
  db: Kysely<Database>,
  userId: string,
  opts: { password?: string; recordDeletion?: boolean; now?: Date; ledgerPath?: string | null } = {},
): Promise<DeleteAccountOutcome> {
  const outcome = await db.transaction().execute(trx => deleteAccountInTransaction(trx, userId, opts));
  if (outcome.ok) await recordDeletionLedger(db, userId, opts);
  return outcome;
}
