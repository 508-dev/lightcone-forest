/**
 * Scheduled housekeeping (#30): purge operational records past their retention. Error events are
 * kept for 14 days. Runs at start and hourly in the core that runs jobs; the same helper is used by
 * tests and can be run by an operator from a timer.
 */
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { purgeExpiredErrors } from './errors.ts';
import { deletionLedgerPath, pruneDeletionLedger } from '../account/deletions.ts';
import { purgeExpiredMailSends, resolveStaleMailSends } from '../mail/send.ts';
import { purgeWaitlist } from '../signup/waitlist.ts';
import { purgeUnverifiedAccounts } from '../signup/accounts.ts';
import { purgeExpiredLimitHits } from '../instance/limit-hits.ts';
import { purgeExpiredSignupJobs, purgeExpiredSignupRequests } from '../signup/requests.ts';
import { purgeExpiredForwardingMessages } from '../forwarding/messages.ts';
import { runBillingMaintenance } from '../billing/maintenance.ts';
import { purgeExpiredStripeEvents } from '../billing/cleanup.ts';

export interface MaintenanceResult {
  errorsPurged: number; deletionsPruned: number; mailPurged: number; mailResolved: number;
  waitlistPurged: number; accountsPurged: number; limitHitsPurged: number;
  signupRequestsPurged: number; signupJobsPurged: number; forwardingPurged: number;
  billingLapsed: number; billingPaused: number; billingWarnings: number; billingDeletions: number;
  stripeEventsPurged: number;
}

export async function runMaintenance(
  db: Kysely<Database>, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env,
): Promise<MaintenanceResult> {
  const billing = await runBillingMaintenance(db, now, env).catch(() => ({
    lapsedStarted: 0, graceMails: 0, paused: 0, warnings: 0, deletions: 0, mailFailures: 0, otherErrors: 0,
  }));
  return {
    errorsPurged: await purgeExpiredErrors(db, now),
    deletionsPruned: await pruneDeletionLedger(deletionLedgerPath(env), now).catch(() => 0),
    mailPurged: await purgeExpiredMailSends(db, now),
    mailResolved: await resolveStaleMailSends(db, now),
    waitlistPurged: await purgeWaitlist(db, now),
    accountsPurged: await purgeUnverifiedAccounts(db, now),
    limitHitsPurged: await purgeExpiredLimitHits(db, now),
    signupRequestsPurged: await purgeExpiredSignupRequests(db, now),
    signupJobsPurged: await purgeExpiredSignupJobs(db, now),
    forwardingPurged: await purgeExpiredForwardingMessages(db, now),
    billingLapsed: billing.lapsedStarted,
    billingPaused: billing.paused,
    billingWarnings: billing.warnings,
    billingDeletions: billing.deletions,
    stripeEventsPurged: await purgeExpiredStripeEvents(db, now),
  };
}

export function startMaintenance(
  db: Kysely<Database>,
  options: { active?: boolean; intervalMs?: number; now?: () => Date; log?: (message: string) => void } = {},
): { stop: () => Promise<void> } {
  if (options.active === false) return { stop: async () => {} };
  const log = options.log ?? ((message: string) => console.log(message));
  const intervalMs = options.intervalMs ?? 3600_000;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const run = () => {
    if (stopped) return;
    running = runMaintenance(db, options.now?.() ?? new Date())
      .then(result => {
        if (result.errorsPurged > 0) log(`Maintenance: purged ${result.errorsPurged} expired error records.`);
        if (result.deletionsPruned > 0) log(`Maintenance: pruned ${result.deletionsPruned} old deletion ledger entries.`);
        if (result.mailPurged > 0) log(`Maintenance: purged ${result.mailPurged} old mail records.`);
        if (result.forwardingPurged > 0) log(`Maintenance: purged ${result.forwardingPurged} expired forwarded-message records.`);
        if (result.mailResolved > 0) log(`Maintenance: marked ${result.mailResolved} interrupted mail sends as unknown.`);
        if (result.waitlistPurged > 0) log(`Maintenance: purged ${result.waitlistPurged} expired waitlist entries.`);
        if (result.accountsPurged > 0) log(`Maintenance: purged ${result.accountsPurged} unverified accounts.`);
        if (result.limitHitsPurged > 0) log(`Maintenance: purged ${result.limitHitsPurged} old cap-hit records.`);
        if (result.signupRequestsPurged > 0) log(`Maintenance: purged ${result.signupRequestsPurged} old signup request rows.`);
        if (result.signupJobsPurged > 0) log(`Maintenance: purged ${result.signupJobsPurged} old signup-related jobs.`);
        if (result.billingPaused > 0) log(`Maintenance: paused ${result.billingPaused} lapsed workspace${result.billingPaused === 1 ? '' : 's'}.`);
        if (result.billingWarnings > 0) log(`Maintenance: sent ${result.billingWarnings} deletion warning${result.billingWarnings === 1 ? '' : 's'}.`);
        if (result.billingDeletions > 0) log(`Maintenance: deleted ${result.billingDeletions} lapsed workspace${result.billingDeletions === 1 ? '' : 's'}.`);
        if (result.stripeEventsPurged > 0) log(`Maintenance: purged ${result.stripeEventsPurged} old Stripe event records.`);
      })
      .catch(() => log('Maintenance: housekeeping failed; it will try again later.'));
  };
  run();
  const handle = setInterval(run, intervalMs);
  handle.unref?.();
  return { stop: async () => { stopped = true; clearInterval(handle); await running; } };
}
