import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceBilling } from '../db/types.ts';
import { billingEnabled, stripeConfig } from './config.ts';
import { addDaysFrom, computeBillingSummary, type BillingRowForState } from './state.ts';
import { loadBillingSettings, type BillingSettings } from './settings.ts';
import { queueMail } from '../mail/send.ts';
import { recordErrorSafely, safeCode } from '../operations/errors.ts';
import { deleteAccount } from '../account/delete.ts';
import { deletionLedgerPath } from '../account/deletions.ts';
import { enqueueBillingCleanup } from './cleanup.ts';

export type BillingMailKind = 'billing-grace' | 'billing-paused' | 'billing-deletion-warning';

export interface BillingMaintenanceResult {
  lapsedStarted: number;
  graceMails: number;
  paused: number;
  warnings: number;
  deletions: number;
}

const EMPTY_RESULT: BillingMaintenanceResult = { lapsedStarted: 0, graceMails: 0, paused: 0, warnings: 0, deletions: 0 };

function rowForState(row: WorkspaceBilling | null): BillingRowForState | null {
  if (!row) return null;
  return {
    workspace_id: row.workspace_id,
    customer_id: row.customer_id,
    subscription_id: row.subscription_id,
    subscription_status: row.subscription_status,
    current_period_end: row.current_period_end,
    lapse_started_at: row.lapse_started_at,
    grace_ends_at: row.grace_ends_at,
    grace_notified_at: row.grace_notified_at,
    paused_at: row.paused_at,
    deletion_warned_at: row.deletion_warned_at,
    deletion_due_at: row.deletion_due_at,
    comped_at: row.comped_at,
    trial_ends_at: row.trial_ends_at,
  };
}

/** Queue one lapse-step mail to every active, verified member of the workspace. Failures never block the step. */
export async function queueBillingStepMail(
  db: Kysely<Database>, workspaceId: string, kind: BillingMailKind, env: NodeJS.ProcessEnv,
): Promise<number> {
  const members = (await sql<{ user_id: string }>`
    select distinct l.user_id
    from membership m
    join login_identity l on l.user_id = m.user_id
    where m.workspace_id = ${workspaceId}
      and l.disabled_at is null and l.email_verified_at is not null
    order by l.user_id
  `.execute(db)).rows;
  let queued = 0;
  for (const member of members) {
    try {
      const result = await queueMail(db, { kind, userId: member.user_id, workspaceId }, { env });
      if (result.created) queued++;
    } catch (error) {
      await recordErrorSafely(db, { place: 'billing:mail', code: safeCode('billing-mail-queue-failed') });
    }
  }
  return queued;
}

async function queueStepMailSafely(
  db: Kysely<Database>, workspaceId: string, kind: BillingMailKind, env: NodeJS.ProcessEnv,
): Promise<number> {
  try { return await queueBillingStepMail(db, workspaceId, kind, env); }
  catch {
    await recordErrorSafely(db, { place: 'billing:mail', code: 'billing-mail-queue-failed' });
    return 0;
  }
}

async function deleteWorkspaceForLapse(
  db: Kysely<Database>, workspaceId: string, now: Date, env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const users = (await sql<{ id: string }>`
    select id from app_user where workspace_id = ${workspaceId} order by created_at, id
  `.execute(db)).rows;
  for (const user of users) {
    const outcome = await deleteAccount(db, user.id, {
      recordDeletion: true, now, ledgerPath: deletionLedgerPath(env),
    });
    if (!outcome.ok) {
      await recordErrorSafely(db, { place: 'billing:deletion', code: safeCode(`billing-deletion-${outcome.error ?? 'failed'}`) });
    }
  }
  const stillThere = (await sql<{ id: string }>`select id from workspace where id = ${workspaceId}`.execute(db)).rows[0];
  if (!stillThere) return true;
  // No home account left (for example a membership-only workspace): call the closest cleanup path.
  const billing = (await sql<{ customer_id: string | null; subscription_id: string | null }>`
    select customer_id, subscription_id from workspace_billing where workspace_id = ${workspaceId}
  `.execute(db)).rows[0];
  if (billing && (billing.customer_id || billing.subscription_id)) {
    await enqueueBillingCleanup(db, [{
      workspaceId,
      ...(billing.customer_id ? { customerId: billing.customer_id } : {}),
      ...(billing.subscription_id ? { subscriptionId: billing.subscription_id } : {}),
    }]);
  }
  const deleted = await sql<{ id: string }>`delete from workspace where id = ${workspaceId} returning id`.execute(db);
  return deleted.rows.length > 0;
}

/**
 * Run the lapse steps from the hourly maintenance job. Safe if it runs twice or late:
 * - a lapse starts grace, and grace ends at grace_started + graceDays;
 * - grace sends one mail and moves to paused at grace_ends;
 * - paused sends one mail and sets deletion_due = paused_at + pausedDays;
 * - the deletion warning sends one mail at deletion_due - warningDays (late runs grant the full
 *   warning window from when the warning is actually sent);
 * - deletion calls #28's deleteAccount, with its deletion ledger record.
 */
export async function runBillingMaintenance(
  db: Kysely<Database>, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env,
): Promise<BillingMaintenanceResult> {
  if (!await billingEnabled(db, env)) return { ...EMPTY_RESULT };
  if (!stripeConfig(env).config) return { ...EMPTY_RESULT };
  const settings = await loadBillingSettings(db);
  const workspaces = (await sql<{ id: string; plan: string; created_at: Date }>`
    select id, plan, created_at from workspace order by created_at, id
  `.execute(db)).rows;
  const result: BillingMaintenanceResult = { ...EMPTY_RESULT };
  const mails: Array<{ workspaceId: string; kind: BillingMailKind }> = [];
  const deletions: string[] = [];

  for (const workspace of workspaces) {
    await db.transaction().execute(async trx => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`billing:maintenance:${workspace.id}`}, 0))`.execute(trx);
      const current = (await sql<WorkspaceBilling>`select * from workspace_billing where workspace_id = ${workspace.id} for update`.execute(trx)).rows[0] ?? null;
      let row = current;
      const before = computeBillingSummary(rowForState(row), settings, workspace, now);

      const planExists = (await sql`select 1 from quota_plan where name = ${settings.paidPlan}`.execute(trx)).rows.length > 0;
      if (planExists && workspace.plan === 'default'
        && (before.state === 'active' || before.state === 'comped' || before.state === 'free_beta' || before.state === 'trial')) {
        await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspace.id}`.execute(trx);
        workspace.plan = settings.paidPlan;
      }

      const needsLapse = before.state === 'grace' || before.state === 'paused'
        || before.state === 'deletion_warning' || before.state === 'deletion_due'
        || (before.rawLapseStart !== null && before.state !== 'comped');
      if (!needsLapse) return;

      if (!row) {
        const start = before.rawLapseStart ?? now;
        const inserted = (await sql<WorkspaceBilling>`insert into workspace_billing
          (workspace_id, lapse_started_at, grace_ends_at) values (${workspace.id}, ${start}, ${addDaysFrom(start, settings.graceDays)})
          returning *`.execute(trx)).rows[0]!;
        row = inserted;
        result.lapsedStarted++;
        await sql`update workspace set plan = 'default', updated_at = now()
          where id = ${workspace.id} and plan = ${settings.paidPlan}`.execute(trx);
      } else if (!row.lapse_started_at) {
        const start = before.rawLapseStart ?? now;
        const updated = (await sql<WorkspaceBilling>`update workspace_billing set
          lapse_started_at = ${start}, grace_ends_at = ${addDaysFrom(start, settings.graceDays)},
          grace_notified_at = null, paused_at = null, deletion_warned_at = null, deletion_due_at = null,
          updated_at = now() where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
        row = updated;
        result.lapsedStarted++;
        await sql`update workspace set plan = 'default', updated_at = now()
          where id = ${workspace.id} and plan = ${settings.paidPlan}`.execute(trx);
      }
      const lapseStartedAt = row.lapse_started_at;
      if (!lapseStartedAt) return;
      if (!row.grace_notified_at) {
        row = (await sql<WorkspaceBilling>`update workspace_billing set grace_notified_at = ${now}, updated_at = now()
          where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
        result.graceMails++;
        mails.push({ workspaceId: workspace.id, kind: 'billing-grace' });
      }
      const graceEndsAt = row.grace_ends_at ?? addDaysFrom(lapseStartedAt, settings.graceDays);
      if (now.getTime() >= graceEndsAt.getTime() && !row.paused_at) {
        const deletionDue = addDaysFrom(graceEndsAt, settings.pausedDays);
        row = (await sql<WorkspaceBilling>`update workspace_billing set
          paused_at = ${graceEndsAt}, deletion_due_at = ${deletionDue}, updated_at = now()
          where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
        result.paused++;
        mails.push({ workspaceId: workspace.id, kind: 'billing-paused' });
      }
      if (row.paused_at) {
        const deletionDue = row.deletion_due_at ?? addDaysFrom(row.paused_at, settings.pausedDays);
        const warningDue = new Date(Math.max(
          row.paused_at.getTime(),
          deletionDue.getTime() - settings.deletionWarningDays * 24 * 3600_000,
        ));
        if (!row.deletion_warned_at && now.getTime() >= warningDue.getTime()) {
          const grantedDue = addDaysFrom(now, settings.deletionWarningDays);
          const nextDue = grantedDue.getTime() > deletionDue.getTime() ? grantedDue : deletionDue;
          row = (await sql<WorkspaceBilling>`update workspace_billing set
            deletion_warned_at = ${now}, deletion_due_at = ${nextDue}, updated_at = now()
            where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
          result.warnings++;
          mails.push({ workspaceId: workspace.id, kind: 'billing-deletion-warning' });
        }
        if (row.deletion_warned_at && row.deletion_due_at && now.getTime() >= row.deletion_due_at.getTime()) {
          deletions.push(workspace.id);
        }
      }
    });
  }

  for (const mail of mails) {
    await queueStepMailSafely(db, mail.workspaceId, mail.kind, env);
  }
  for (const workspaceId of deletions) {
    const exists = (await sql`select 1 from workspace where id = ${workspaceId}`.execute(db)).rows.length > 0;
    if (!exists) continue;
    try {
      if (await deleteWorkspaceForLapse(db, workspaceId, now, env)) result.deletions++;
    } catch {
      await recordErrorSafely(db, { place: 'billing:deletion', code: 'billing-deletion-failed' });
    }
  }
  return result;
}
