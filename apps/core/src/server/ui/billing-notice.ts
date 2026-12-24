import { formatBillingDate } from '../../billing/settings.ts';
import type { UiContext } from './context.ts';
import { callout, html, type Html } from './html.ts';

type BillingToday = Awaited<ReturnType<UiContext['actions']['billingToday']>>;

/** The billing notice shared by Today and the first-edition onboarding step. */
export function renderBillingNotice(billing: BillingToday): Html {
  return !billing ? html``
    : billing.state === 'grace' ? callout('warn', html`<p>Payment failed for this workspace. Editions are still being made until ${formatBillingDate(billing.graceEndsAt)}. <a href="/settings/billing">Update payment in Billing</a>.</p>`, 'status')
    : billing.state === 'paused' ? callout('warn', html`<p>This workspace is paused because payment lapsed, so new editions will not start. You can still read old editions and <a href="/settings/export">export your data</a>. <a href="/settings/billing">Update payment in Billing</a>.</p>`, 'status')
    : billing.state === 'deletion_warning' || billing.state === 'deletion_due' ? callout('err', html`<p>This workspace and its data will be deleted on ${formatBillingDate(billing.deletionDueAt)} unless payment resumes. <a href="/settings/export">Export your data</a> or <a href="/settings/billing">update payment in Billing</a>.</p>`, 'status')
    : billing.state === 'free_beta' ? callout('info', html`<p>This workspace is free until ${formatBillingDate(billing.freeUntilEnd)}. <a href="/settings/billing">Billing</a>.</p>`, 'status')
    : billing.state === 'trial' ? callout('info', html`<p>This workspace is on a free trial until ${formatBillingDate(billing.trialEndsAt)}. <a href="/settings/billing">Billing</a>.</p>`, 'status')
    : billing.state === 'not_subscribed' ? callout('info', html`<p>This workspace has no active subscription yet. <a href="/settings/billing">Subscribe in Billing</a> to make new editions.</p>`, 'status')
    : html``;
}

/** Whether billing currently refuses to start a run for this workspace. */
export function billingBlocksRuns(billing: BillingToday): boolean {
  return billing ? !billing.canRun : false;
}
