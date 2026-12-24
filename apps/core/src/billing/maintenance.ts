import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceBilling } from '../db/types.ts';
import { billingEnabled, stripeConfig } from './config.ts';
import {
  addDaysFrom, applySubscriptionState, computeBillingSummary, ensureBillingStarted, lockBillingWorkspace,
  subscriptionFromStripe, type BillingRowForState,
} from './state.ts';
import { loadBillingSettings, type BillingSettings } from './settings.ts';
import { queueMailInTransaction } from '../mail/send.ts';
import { MailInputError, MailNotConfiguredError, MailRateLimitError } from '../mail/send.ts';
import { recordErrorSafely, safeCode } from '../operations/errors.ts';
import { deleteAccountInTransaction, recordDeletionLedger } from '../account/delete.ts';
import { deletionLedgerPath } from '../account/deletions.ts';
import { enqueueBillingCleanup } from './cleanup.ts';
import { fetchStripeSubscription, listStripeSubscriptions, StripeError } from './stripe.ts';
import { isDemoWorkspace } from '../instance/demo.ts';

export type BillingMailKind = 'billing-grace' | 'billing-paused' | 'billing-deletion-warning';

export interface BillingMaintenanceResult {
  lapsedStarted: number;
  graceMails: number;
  paused: number;
  warnings: number;
  deletions: number;
  mailFailures: number;
  otherErrors: number;
}

const EMPTY_RESULT: BillingMaintenanceResult = {
  lapsedStarted: 0, graceMails: 0, paused: 0, warnings: 0, deletions: 0, mailFailures: 0, otherErrors: 0,
};

// Keep this explicit so a new billing column cannot silently be missed by the state machine.
function stateRow(row: WorkspaceBilling | null): BillingRowForState | null {
  if (!row) return null;
  return {
    workspace_id: row.workspace_id,
    customer_id: row.customer_id,
    subscription_id: row.subscription_id,
    subscription_status: row.subscription_status,
    current_period_end: row.current_period_end,
    cancel_at_period_end: row.cancel_at_period_end,
    subscription_created_at: row.subscription_created_at,
    subscription_ended_at: row.subscription_ended_at,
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

/**
 * Queue one lapse-step mail for every active, verified member inside the caller's transaction.
 * No recipient is reported, not thrown: the step still advances (so it does not fail every hour)
 * and the caller records one operator error_event; the deletion-warning marker is still required
 * before deletion.
 */
async function queueBillingStepMailInTrx(
  trx: Kysely<Database>, workspaceId: string, kind: BillingMailKind, env: NodeJS.ProcessEnv,
): Promise<{ queued: number; missingRecipient: boolean }> {
  const members = (await sql<{ user_id: string }>`
    select distinct l.user_id
    from membership m
    join login_identity l on l.user_id = m.user_id
    where m.workspace_id = ${workspaceId}
      and l.disabled_at is null and l.email_verified_at is not null
    order by l.user_id
  `.execute(trx)).rows;
  if (!members.length) return { queued: 0, missingRecipient: true };
  let queued = 0;
  for (const member of members) {
    await queueMailInTransaction(trx, { kind, userId: member.user_id, workspaceId }, { env });
    queued++;
  }
  return { queued, missingRecipient: false };
}

class BillingDeletionAbort extends Error {
  readonly reason: string;
  constructor(reason: string) { super(reason); this.name = 'BillingDeletionAbort'; this.reason = reason; }
}

type DeletionAttempt =
  | { outcome: 'deleted'; userIds: string[] }
  | { outcome: 'recovered' | 'skipped'; };

/**
 * The irreversible step, re-checked in its own transaction with the billing row locked FOR UPDATE
 * and the shared workspace advisory lock held. Before deleting, one read-only Stripe fetch checks
 * the stored subscription: if it is active or trialing, the workspace is synced and recovered; if
 * Stripe cannot be reached or is not configured, the deletion is postponed to the next run.
 */
async function attemptBillingDeletion(
  db: Kysely<Database>, workspaceId: string, now: Date, env: NodeJS.ProcessEnv, settings: BillingSettings,
): Promise<DeletionAttempt> {
  let attempt: DeletionAttempt;
  try {
    attempt = await db.transaction().execute(async trx => {
      await lockBillingWorkspace(trx, workspaceId);
      const workspace = (await sql<{ id: string; plan: string; created_at: Date; is_demo: boolean }>`
        select id, plan, created_at, is_demo from workspace where id = ${workspaceId} for update
      `.execute(trx)).rows[0];
      if (!workspace) return { outcome: 'skipped' as const };
      if (workspace.is_demo) return { outcome: 'skipped' as const };
      const row = (await sql<WorkspaceBilling>`select * from workspace_billing where workspace_id = ${workspaceId} for update`.execute(trx)).rows[0] ?? null;
      const summary = computeBillingSummary(stateRow(row), settings, workspace, now);
      if (summary.state !== 'deletion_due' || !row?.deletion_warned_at || !row.deletion_due_at
        || now.getTime() < row.deletion_due_at.getTime()) {
        return { outcome: 'skipped' as const };
      }
      const config = stripeConfig(env).config;
      if (row.subscription_id || row.customer_id) {
        if (!config) throw new StripeError('stripe-not-configured');
      }
      if (row.subscription_id && config) {
        let fetched = null;
        try {
          fetched = await fetchStripeSubscription(config, row.subscription_id);
        } catch (error) {
          if (error instanceof StripeError && (error.status === 404 || error.apiCode === 'resource_missing')) {
            fetched = null;
          } else {
            throw error;
          }
        }
        if (fetched && (fetched.status === 'active' || fetched.status === 'trialing')) {
          const applied = await applySubscriptionState(trx, workspaceId, subscriptionFromStripe(fetched), settings, now);
          if (applied.accepted) return { outcome: 'recovered' as const };
          // A real deletion-due row is never comped; skip only for the other definite rejection.
          if (applied.reason !== 'comped') return { outcome: 'skipped' as const };
        }
      }
      if (row.customer_id && config) {
        // A newer subscription whose webhook never got linked can still rescue the workspace.
        const subscriptions = await listStripeSubscriptions(config, row.customer_id);
        const active = subscriptions
          .filter(subscription => subscription.status === 'active' || subscription.status === 'trialing')
          .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0];
        if (active) {
          const applied = await applySubscriptionState(trx, workspaceId, subscriptionFromStripe(active), settings, now);
          if (applied.accepted) return { outcome: 'recovered' as const };
          if (applied.reason !== 'comped') return { outcome: 'skipped' as const };
        }
      }
      const users = (await sql<{ id: string }>`
        select id from app_user where workspace_id = ${workspaceId} order by created_at, id
      `.execute(trx)).rows;
      const deletedUserIds: string[] = [];
      let failure: string | null = null;
      for (const user of users) {
        const outcome = await deleteAccountInTransaction(trx, user.id);
        if (outcome.ok) deletedUserIds.push(user.id);
        else failure = outcome.error ?? 'failed';
      }
      const stillThere = (await sql<{ id: string }>`select id from workspace where id = ${workspaceId}`.execute(trx)).rows[0];
      if (stillThere) {
        if (users.length > 0) throw new BillingDeletionAbort(failure ?? 'failed');
        // Membership-only workspace with no home account: enqueue cleanup and delete the row.
        const billing = (await sql<{ customer_id: string | null; subscription_id: string | null }>`
          select customer_id, subscription_id from workspace_billing where workspace_id = ${workspaceId}
        `.execute(trx)).rows[0];
        if (billing && (billing.customer_id || billing.subscription_id)) {
          await enqueueBillingCleanup(trx, [{
            workspaceId, action: 'delete',
            ...(billing.customer_id ? { customerId: billing.customer_id } : {}),
            ...(billing.subscription_id ? { subscriptionId: billing.subscription_id } : {}),
          }]);
        }
        await sql`delete from workspace where id = ${workspaceId}`.execute(trx);
      }
      return { outcome: 'deleted' as const, userIds: deletedUserIds };
    });
  } catch (error) {
    const code = error instanceof StripeError ? error.code
      : error instanceof BillingDeletionAbort ? `billing-deletion-${error.reason}`
        : 'billing-deletion-postponed';
    await recordErrorSafely(db, { place: 'billing:deletion', code: safeCode(code) });
    return { outcome: 'skipped' };
  }
  if (attempt.outcome === 'deleted') {
    const ledgerPath = deletionLedgerPath(env);
    for (const userId of attempt.userIds) {
      await recordDeletionLedger(db, userId, { recordDeletion: true, now, ledgerPath });
    }
  }
  return attempt;
}

/**
 * Run the lapse steps from the hourly maintenance job. Safe if it runs twice or late:
 * - a lapse starts grace, and grace ends at grace_started + graceDays;
 * - grace sends one mail (queued in the same transaction as the marker; a failed queue rolls back
 *   and retries next run) and moves to paused at grace_ends; a very late run skips the grace mail;
 * - paused sends one mail and sets deletion_due = paused_at + pausedDays;
 * - the deletion warning sends one mail at deletion_due - warningDays (late runs grant the full
 *   warning window from when the warning is actually sent);
 * - deletion re-checks the locked billing row and Stripe in its own transaction, calls #28's
 *   deletion code with its ledger record, and postpones on any unknown Stripe answer.
 */
export async function runBillingMaintenance(
  db: Kysely<Database>, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env,
): Promise<BillingMaintenanceResult> {
  if (!await billingEnabled(db, env)) return { ...EMPTY_RESULT };
  if (!stripeConfig(env).config) return { ...EMPTY_RESULT };
  await ensureBillingStarted(db, now, env, { sweep: true });
  const settings = await loadBillingSettings(db);
  const workspaces = (await sql<{ id: string; plan: string; created_at: Date }>`
    select id, plan, created_at from workspace where not is_demo order by created_at, id
  `.execute(db)).rows;
  const result: BillingMaintenanceResult = { ...EMPTY_RESULT };
  const deletions: string[] = [];

  for (const workspace of workspaces) {
    if (await isDemoWorkspace(db, workspace.id)) continue;
    try {
      const step = await db.transaction().execute(async trx => {
        await lockBillingWorkspace(trx, workspace.id);
        let row = (await sql<WorkspaceBilling>`select * from workspace_billing where workspace_id = ${workspace.id} for update`.execute(trx)).rows[0] ?? null;
        const before = computeBillingSummary(stateRow(row), settings, workspace, now);
        const planExists = (await sql`select 1 from quota_plan where name = ${settings.paidPlan}`.execute(trx)).rows.length > 0;
        if (planExists && workspace.plan === 'default'
          && (before.state === 'active' || before.state === 'comped' || before.state === 'free_beta' || before.state === 'trial')) {
          await sql`update workspace set plan = ${settings.paidPlan}, updated_at = now() where id = ${workspace.id}`.execute(trx);
        }
        const needsLapse = before.state === 'grace' || before.state === 'paused'
          || before.state === 'deletion_warning' || before.state === 'deletion_due'
          || (before.rawLapseStart !== null && before.state !== 'comped');
        if (!needsLapse) {
          return { lapsedStarted: 0, graceMails: 0, paused: 0, warnings: 0, delete: false, missingRecipient: false };
        }

        let lapsedStarted = 0, graceMails = 0, paused = 0, warnings = 0, missingRecipient = false;
        if (!row) {
          const start = before.rawLapseStart ?? now;
          row = (await sql<WorkspaceBilling>`insert into workspace_billing
            (workspace_id, lapse_started_at, grace_ends_at) values (${workspace.id}, ${start}, ${addDaysFrom(start, settings.graceDays)})
            returning *`.execute(trx)).rows[0]!;
          lapsedStarted++;
          await sql`update workspace set plan = 'default', updated_at = now()
            where id = ${workspace.id} and plan = ${settings.paidPlan}`.execute(trx);
        } else if (!row.lapse_started_at) {
          const start = before.rawLapseStart ?? now;
          row = (await sql<WorkspaceBilling>`update workspace_billing set
            lapse_started_at = ${start}, grace_ends_at = ${addDaysFrom(start, settings.graceDays)},
            grace_notified_at = null, paused_at = null, deletion_warned_at = null, deletion_due_at = null,
            updated_at = now() where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
          lapsedStarted++;
          await sql`update workspace set plan = 'default', updated_at = now()
            where id = ${workspace.id} and plan = ${settings.paidPlan}`.execute(trx);
        }
        const lapseStartedAt = row.lapse_started_at;
        if (!lapseStartedAt) {
          return { lapsedStarted, graceMails, paused, warnings, delete: false, missingRecipient };
        }
        const graceEndsAt = row.grace_ends_at ?? addDaysFrom(lapseStartedAt, settings.graceDays);
        if (now.getTime() >= graceEndsAt.getTime() && !row.paused_at) {
          // Grace has already ended (a late run): skip the grace mail and send the paused notice.
          if (!row.grace_notified_at) {
            row = (await sql<WorkspaceBilling>`update workspace_billing set grace_notified_at = ${now}, updated_at = now()
              where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
          }
          const pausedMail = await queueBillingStepMailInTrx(trx, workspace.id, 'billing-paused', env);
          missingRecipient ||= pausedMail.missingRecipient;
          const deletionDue = addDaysFrom(graceEndsAt, settings.pausedDays);
          row = (await sql<WorkspaceBilling>`update workspace_billing set
            paused_at = ${graceEndsAt}, deletion_due_at = ${deletionDue}, updated_at = now()
            where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
          paused++;
        } else if (!row.grace_notified_at) {
          const graceMail = await queueBillingStepMailInTrx(trx, workspace.id, 'billing-grace', env);
          missingRecipient ||= graceMail.missingRecipient;
          row = (await sql<WorkspaceBilling>`update workspace_billing set grace_notified_at = ${now}, updated_at = now()
            where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
          graceMails += graceMail.queued;
        }
        let deleteDue = false;
        if (row.paused_at) {
          const deletionDue = row.deletion_due_at ?? addDaysFrom(row.paused_at, settings.pausedDays);
          const warningDue = new Date(Math.max(
            row.paused_at.getTime(),
            deletionDue.getTime() - settings.deletionWarningDays * 24 * 3600_000,
          ));
          if (!row.deletion_warned_at && now.getTime() >= warningDue.getTime()) {
            const warningMail = await queueBillingStepMailInTrx(trx, workspace.id, 'billing-deletion-warning', env);
            missingRecipient ||= warningMail.missingRecipient;
            const grantedDue = addDaysFrom(now, settings.deletionWarningDays);
            const nextDue = grantedDue.getTime() > deletionDue.getTime() ? grantedDue : deletionDue;
            row = (await sql<WorkspaceBilling>`update workspace_billing set
              deletion_warned_at = ${now}, deletion_due_at = ${nextDue}, updated_at = now()
              where workspace_id = ${workspace.id} returning *`.execute(trx)).rows[0]!;
            warnings++;
          }
          deleteDue = Boolean(row.deletion_warned_at && row.deletion_due_at && now.getTime() >= row.deletion_due_at.getTime());
        }
        return { lapsedStarted, graceMails, paused, warnings, delete: deleteDue, missingRecipient };
      });
      result.lapsedStarted += step.lapsedStarted;
      result.graceMails += step.graceMails;
      result.paused += step.paused;
      result.warnings += step.warnings;
      if (step.missingRecipient) {
        // Record once for this workspace in this run; the step marker has advanced so it does not
        // repeat every hour. Deletion still requires deletion_warned_at to have been recorded.
        await recordErrorSafely(db, { place: 'billing:mail', code: safeCode('billing-mail-no-recipient') });
      }
      if (step.delete) deletions.push(workspace.id);
    } catch (error) {
      if (error instanceof MailNotConfiguredError || error instanceof MailRateLimitError || error instanceof MailInputError) {
        result.mailFailures++;
        const code = error instanceof MailNotConfiguredError ? 'billing-mail-not-configured'
          : error instanceof MailRateLimitError ? 'billing-mail-rate-limited'
            : 'billing-mail-queue-failed';
        await recordErrorSafely(db, { place: 'billing:mail', code: safeCode(code) });
      } else {
        result.otherErrors++;
        await recordErrorSafely(db, { place: 'billing:maintenance', code: safeCode('billing-maintenance-error') });
      }
    }
  }

  for (const workspaceId of deletions) {
    const exists = (await sql`select 1 from workspace where id = ${workspaceId}`.execute(db)).rows.length > 0;
    if (!exists) continue;
    const attempt = await attemptBillingDeletion(db, workspaceId, now, env, settings);
    if (attempt.outcome === 'deleted') result.deletions++;
  }
  return result;
}
