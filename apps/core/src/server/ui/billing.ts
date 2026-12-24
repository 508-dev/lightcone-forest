import type { Hono } from 'hono';
import { BillingActionError } from '../../billing/actions.ts';
import { formatBillingDate } from '../../billing/settings.ts';
import { freeBetaEnd } from '../../billing/settings.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { callout, html, join, notices, page, type Html } from './html.ts';
import { UiNotFound } from './system-actions.ts';

/**
 * Settings -> Billing (#34), under Account. Its own file so #15 can reorganise settings and
 * account around it; the navigation change is one line in html.ts.
 */

function summarizeDates(view: NonNullable<Awaited<ReturnType<UiContext['actions']['billingView']>>>, session: Parameters<typeof page>[2]): {
  notice: Html;
  dates: Html;
  action: Html;
} {
  const s = view.summary;
  const plan = view.plan;
  const expiry = s.deletionDueAt;
  const exportLink = html`<a href="/settings/export">Export your data</a>`;
  const billingLink = html`<a href="/settings/billing">Billing</a>`;
  let notice: Html = html``;
  switch (s.state) {
    case 'grace':
      notice = callout('warn', html`<p>Payment failed for this workspace. Editions are still being made until <strong>${formatBillingDate(s.graceEndsAt)}</strong>. Update your payment details in Billing to keep them coming.</p>`, 'status');
      break;
    case 'paused':
      notice = callout('warn', html`<p>This workspace is paused because its subscription payment lapsed. New editions will not start until payment is updated. You can still sign in, read old editions and ${exportLink}.${expiry ? html` Your workspace and its data will be deleted on <strong>${formatBillingDate(expiry)}</strong> unless payment resumes.` : html``}</p>`, 'status');
      break;
    case 'deletion_warning':
    case 'deletion_due':
      notice = callout('err', html`<p>This workspace and its data will be deleted${expiry ? html` on <strong>${formatBillingDate(expiry)}</strong>` : html` soon`} unless payment is resumed. ${exportLink} now, or update payment in ${billingLink}.</p>`, 'status');
      break;
    case 'not_subscribed':
      notice = callout('info', html`<p>This workspace does not have an active subscription yet. Subscribe to make new editions.</p>`, 'status');
      break;
    case 'active':
    case 'comped':
    case 'free_beta':
    case 'trial':
      notice = html``;
      break;
  }
  let dates = html``;
  if (s.state === 'active') {
    dates = html`<div><dt>${s.cancelAtPeriodEnd ? 'Ends on' : 'Renews on'}</dt><dd>${formatBillingDate(s.currentPeriodEnd)}</dd></div>`;
  } else if (s.state === 'free_beta') {
    dates = html`<div><dt>Free period ends</dt><dd>${formatBillingDate(s.freeUntilEnd ?? freeBetaEnd(s.freeUntil))}</dd></div>`;
  } else if (s.state === 'trial') {
    dates = html`<div><dt>Free period ends</dt><dd>${formatBillingDate(s.trialEndsAt)}</dd></div>`;
  } else if (s.state === 'grace') {
    dates = html`<div><dt>Grace ends</dt><dd>${formatBillingDate(s.graceEndsAt)}</dd></div>`;
  } else if (s.state === 'paused' || s.state === 'deletion_warning' || s.state === 'deletion_due') {
    dates = html`<div><dt>Deletion date</dt><dd>${formatBillingDate(s.deletionDueAt)}</dd></div>`;
  }
  const needsPortal = Boolean(s.subscriptionId && s.subscriptionStatus && s.subscriptionStatus !== 'canceled' && s.subscriptionStatus !== 'incomplete_expired');
  let action: Html;
  if (s.state === 'comped') {
    action = html`<p>An operator has comped this workspace: it is free and needs no payment.</p>`;
  } else if (needsPortal) {
    action = html`<form method="post" action="/settings/billing/portal">${hiddenCsrf(session!)}
      <div class="actions"><button class="btn btn--primary">Manage billing</button></div>
      <p class="small muted">Change your card or cancel your subscription in the secure Stripe Customer Portal. No card details pass through Lightcone Forest.</p></form>`;
  } else if (view.availablePrices.length > 0) {
    const choice = view.availablePrices.length > 1
      ? html`<fieldset><legend>Billing period</legend><div class="choices">${join(view.availablePrices.map((key, index) => html`
          <label class="choice"><input type="radio" name="price" value="${key}" ${index === 0 ? html`checked` : html``}>
          <span class="choice__title">${key === 'monthly' ? 'Monthly' : 'Yearly'}</span></label>`))}</div></fieldset>`
      : html`<input type="hidden" name="price" value="${view.availablePrices[0]}">`;
    action = html`<form method="post" action="/settings/billing/subscribe">${hiddenCsrf(session!)}
      ${choice}
      <div class="actions"><button class="btn btn--primary">Subscribe</button></div>
      <p class="small muted">You will pay in Stripe Checkout. Automatic tax is calculated there, and no card details pass through Lightcone Forest.</p></form>`;
  } else {
    action = callout('info', html`<p>Subscriptions are not available right now. Ask the operator to configure a price.</p>`);
  }
  return { notice, dates, action };
}

export function billingRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/billing', async c => {
    const session = c.get('session');
    const view = await ctx.actions.billingView(session);
    if (!view) throw new UiNotFound('Not found.');
    const flash = await ctx.auth.takeFlash(session);
    const { notice, dates, action } = summarizeDates(view, session);
    const s = view.summary;
    const checkout = c.req.query('checkout');
    const checkoutNotice = checkout === 'success'
      ? callout('info', html`<p>Thanks. Waiting for Stripe to confirm the subscription; this page shows the new status when its webhook arrives.</p>`, 'status')
      : checkout === 'cancelled'
        ? callout('info', html`<p>Checkout cancelled. Nothing was changed.</p>`, 'status')
        : html``;
    return c.html(page('Billing', html`${notices(flash)}${checkoutNotice}
      <p>One subscription covers this workspace. Payment and card details are handled by Stripe.</p>
      ${notice}
      <section class="section" id="billing" aria-labelledby="billing-heading"><h2 id="billing-heading">Plan and status</h2>
        <dl class="kv">
          <div><dt>Plan</dt><dd>${view.plan}</dd></div>
          <div><dt>Status</dt><dd><span class="badge badge--${s.badge}">${s.word}</span></dd></div>
          ${dates}
          ${s.customerId || s.subscriptionId ? html`<div><dt>Billing account</dt><dd class="mono">${s.customerId ?? '—'}${s.subscriptionId ? html` · ${s.subscriptionId}` : html``}</dd></div>` : html``}
        </dl>
      </section>
      <section class="section" id="payment" aria-labelledby="payment-heading"><h2 id="payment-heading">Payment</h2>
        ${action}
      </section>`, session));
  });

  app.post('/settings/billing/subscribe', async c => {
    const session = c.get('session');
    const view = await ctx.actions.billingView(session);
    if (!view) throw new UiNotFound('Not found.');
    const price = formText(c.get('form'), 'price');
    try {
      const result = await ctx.actions.startBillingCheckout(session, price, ctx.config.publicBaseUrl);
      return c.redirect(result.url, 303);
    } catch (error) {
      const message = error instanceof BillingActionError ? error.message : 'Billing is temporarily unavailable. Try again in a moment.';
      await ctx.auth.flash(session, { errors: { billing: message } });
      return c.redirect('/settings/billing', 303);
    }
  });

  app.post('/settings/billing/portal', async c => {
    const session = c.get('session');
    const view = await ctx.actions.billingView(session);
    if (!view) throw new UiNotFound('Not found.');
    try {
      const result = await ctx.actions.startBillingPortal(session, ctx.config.publicBaseUrl);
      return c.redirect(result.url, 303);
    } catch (error) {
      const message = error instanceof BillingActionError ? error.message : 'Billing is temporarily unavailable. Try again in a moment.';
      await ctx.auth.flash(session, { errors: { billing: message } });
      return c.redirect('/settings/billing', 303);
    }
  });
}
