import type { Hono } from 'hono';
import { FEATURE_ENV, FEATURE_KEYS, type Features } from '../../instance/features.ts';
import { PREFETCH_ENV, PREFETCH_LIMITS, validatePrefetchSettings, type PrefetchSettings } from '../../prefetch/settings.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { fieldError, html, invalid, join, notices, page, settingsSubnav } from './html.ts';
import { localTimeShort } from './time.ts';
import { ExportImportError, MAX_IMPORT_ZIP_BYTES } from '../../account/import.ts';
import { UiForbidden } from './system-actions.ts';
import { LIMIT_KEYS, LIMIT_LABELS } from '../../quotas.ts';
import { MAIL_ENV, MAX_EDITION_MAIL_MAX_AGE_HOURS, MailSettingsError, type MailField } from '../../mail/settings.ts';
import { MAX_SIGNUP_GLOBAL_HOURLY_LIMIT, SIGNUP_GLOBAL_LIMIT_ENV } from '../../signup/settings.ts';
import { BillingSettingsError, formatBillingDate, MAX_BILLING_PERIOD_DAYS, MAX_TRIAL_DAYS, type BillingSettings } from '../../billing/settings.ts';
import { LegalSettingsError, type LegalField } from '../../legal/settings.ts';

const labels = { signup: 'Signup', billing: 'Billing', quotas: 'Quotas', reader_schedules: 'Reader schedules', packs: 'Starter packs', shared_prefetch: 'Shared sources in the background', search_indexing: 'Search indexing', edition_mail: 'Editions by email' };
const BILLING_ERROR_IDS: Record<keyof BillingSettings, string> = {
  paidPlan: 'billing-paid-plan',
  graceDays: 'billing-grace-days',
  pausedDays: 'billing-paused-days',
  deletionWarningDays: 'billing-warning-days',
  freeUntil: 'billing-free-until',
  trialDays: 'billing-trial-days',
};
const MAIL_ERROR_IDS: Record<MailField, string> = {
  host: 'mail-host', port: 'mail-port', security: 'mail-security', username: 'mail-username',
  password: 'mail-password', fromAddress: 'mail-from-address', fromName: 'mail-from-name',
  replyTo: 'mail-reply-to', allowSelfSigned: 'mail-allowSelfSigned',
  globalHourlyLimit: 'mail-globalHourlyLimit', editionHourlyLimit: 'mail-editionHourlyLimit',
  editionMaxAgeHours: 'mail-editionMaxAgeHours',
};
const LEGAL_ERROR_IDS: Record<LegalField, string> = {
  termsVersion: 'legal-terms-version',
  termsUrl: 'legal-terms-url',
  privacyVersion: 'legal-privacy-version',
  privacyUrl: 'legal-privacy-url',
};
const outcomeLabels: Record<string, string> = {
  done: 'Finished a batch.', idle: 'Nothing was waiting.', deferred: 'Waiting for model capacity or budget.',
  'models-unset': 'Waiting for model settings.', error: 'Stopped early; it will retry.', stopped: 'Stopped with the core.',
};

export function instanceRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/instance', async c => {
    const session = c.get('session');
    const view = await ctx.actions.instanceFeatures(session);
    const fetching = await ctx.actions.instanceFetchPolicy(session);
    const prefetch = await ctx.actions.instancePrefetch(session);
    const mail = await ctx.actions.mailView(session);
    const signupSettings = await ctx.actions.signupSettings(session);
    const billing = await ctx.actions.instanceBilling(session);
    const flash = await ctx.auth.takeFlash(session);
    const mailErrors = flash.errors ?? {};
    const mailValues = flash.values ?? {};
    const mailValue = (field: MailField, current: string) => mailValues[`mail-${field}`] ?? current;
    const envNote = (field: MailField) => mail.environment.includes(field)
      ? html`<p>Set by the environment (${MAIL_ENV[field]}).</p>` : html``;
    const disabledField = (field: MailField) => mail.environment.includes(field) ? html`disabled` : html``;
    const passwordStatus = mail.password.set
      ? html`Set (${mail.password.source === 'saved' ? html`saved here` : html`from <code>${MAIL_ENV.password}</code>`}).`
      : html`Not set.`;
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    const usage = await ctx.actions.usageView(session);
    const demo = await ctx.actions.demoSettings(session);
    return c.html(page('Instance', html`${settingsSubnav(session, 'instance', { readerSchedules, usage: !!usage })}${notices(flash)}
      <p>These settings apply to the whole instance. Signup defaults to closed, and needs mail to be opened; billing is off unless configured with Stripe keys in the environment and turned on here.</p>
      <form class="manage-form" id="instance-settings" method="post">${hiddenCsrf(session)}
      ${join(FEATURE_KEYS.map(key => {
        const overridden = view.environment.includes(key);
        const value = key === 'signup' || key === 'search_indexing' ? view.values[key] : view.values[key] ? 'on' : 'off';
        const options: Array<[string, string]> = key === 'signup'
          ? [['closed', 'Closed'], ['waitlist', 'Waitlist'], ['open', 'Open']]
          : key === 'search_indexing'
            ? [['off', 'Off'], ['demo', 'Only the public demo edition'], ['all', 'Everything']]
            : [['off', 'Off'], ['on', 'On']];
        const hintIds = [
          ...(key === 'signup' ? ['signup-terms-hint'] : key === 'search_indexing' ? ['search_indexing-hint'] : []),
          ...(key === 'signup' && !signupSettings.mailConfigured ? ['signup-mail-note'] : []),
          ...(overridden ? [`${key}-env-hint`] : []),
        ];
        return html`<div class="field"><label for="${key}">${labels[key]}</label><select id="${key}" name="${key}" ${invalid(key, flash.errors, hintIds)} ${overridden ? html`disabled` : html``}>
          ${join(options.map(([option, text]) => html`<option value="${option}" ${value === option ? html`selected` : html``}>${text}</option>`))}</select>
          ${fieldError(key, flash.errors)}
          ${key === 'search_indexing' ? html`<p class="hint" id="search_indexing-hint">Off exposes nothing to search engines: a deny-all <code>/robots.txt</code>, <code>X-Robots-Tag: noindex, nofollow</code> on every response and a robots meta tag. Only the public demo edition lets search engines index the clean <code>/demo</code> pages and nothing else: sign-in, Settings, the API, feedback links and <code>/demo</code> URLs with a query string stay out of the index. Everything lets search engines index every public page on this instance.</p>` : html``}
          ${key === 'signup' && !signupSettings.mailConfigured ? html`<p class="hint" id="signup-mail-note">Mail is not set up, so signup and the waitlist can't be opened. Set up mail below first.</p>` : html``}
          ${key === 'signup' ? html`<p class="hint" id="signup-terms-hint">Terms and privacy links come from the Legal section below; leave all four fields blank to hide the checkbox and record nothing.</p>` : html``}
          ${overridden ? html`<p class="hint" id="${key}-env-hint">Set by the environment (${FEATURE_ENV[key]}). Change it there and restart the core.</p>` : html``}</div>`;
      }))}
      <div class="field"><label for="signup-global-limit">Signups allowed per hour (all addresses)</label>
      <input id="signup-global-limit" name="signupGlobalHourlyLimit" type="number" min="0" max="${MAX_SIGNUP_GLOBAL_HOURLY_LIMIT}" value="${signupSettings.globalLimit.value}" ${invalid('signup-global-limit', flash.errors, 'signup-global-limit-hint')} ${signupSettings.globalLimit.environment ? html`disabled` : html``}>
      ${fieldError('signup-global-limit', flash.errors)}
      <p class="hint" id="signup-global-limit-hint">${signupSettings.globalLimit.environment ? html`Set by the environment (${SIGNUP_GLOBAL_LIMIT_ENV}).` : html`A brake for a signup flood; 0 pauses new signups. Self-serve accounts only.`}</p></div>
      <div class="actions"><button class="btn btn--primary">Save</button></div></form>
      <p>Search indexing is off by default: the core serves a deny-all <code>/robots.txt</code>, sends <code>X-Robots-Tag: noindex, nofollow</code> on every response and adds a robots meta tag to pages. Under <strong>Only the public demo edition</strong>, only the demo’s clean <code>/demo</code> pages are indexable, and only while the demo is on; <strong>Everything</strong> removes the restriction for the whole instance.</p>
      <section class="section"><h2>Fetching</h2>
        <form method="post" action="/settings/instance/fetching">${hiddenCsrf(session)}
          <div class="field"><label for="fetch-info">Information URL for site owners</label>
          <input id="fetch-info" name="infoUrl" type="url" maxlength="512" value="${fetching.infoUrl}" ${invalid('fetch-info', flash.errors)} ${fetching.environment ? html`disabled` : html`required`}>
          ${fieldError('fetch-info', flash.errors)}${fetching.environment ? html`<p>Set by LF_FETCH_INFO_URL.</p>` : html``}</div>
          <div class="field"><label for="fetch-opt-out">Hosts that opted out (one per line)</label>
          <textarea id="fetch-opt-out" name="optOut" rows="6" ${invalid('fetch-opt-out', flash.errors, 'fetch-opt-out-hint')}>${fetching.optOut.join('\n')}</textarea>
          ${fieldError('fetch-opt-out', flash.errors)}<p class="hint" id="fetch-opt-out-hint">Each entry includes its subdomains. Guarded feed, article, social and manual requests skip those hosts.</p></div>
          <button>Save fetching settings</button>
        </form>
      </section>
      <section class="section" id="demo"><h2>Demo edition</h2>
        <p>The public demo shows one demo workspace’s latest edition and the last seven days at <code>/demo</code>, read-only and without an account, cookies or tracking. It is off by default and answers 404 while off. The demo workspace is built from shared sources only and is exempt from billing, quotas, console reader counts and the signup cap.</p>
        <form method="post" action="/settings/instance/demo">${hiddenCsrf(session)}
          <div class="field"><label for="demo-workspace">Demo workspace</label>
            <select id="demo-workspace" name="demoWorkspace" ${invalid('demo-workspace', flash.errors, 'demo-workspace-hint')}>
              <option value="" ${demo.selected === '' ? html`selected` : html``}>Off</option>
              ${join(demo.workspaces.map(workspace => html`<option value="${workspace.id}" ${demo.selected === workspace.id ? html`selected` : html``}>${workspace.name} (${workspace.slug})</option>`))}
            </select>
            ${fieldError('demo-workspace', flash.errors)}
            <p class="hint" id="demo-workspace-hint">${demo.workspaces.length ? 'Choose Off to turn /demo off at once.' : html`No demo workspace exists yet. Create one with <code>pnpm lf demo init</code>.`}</p></div>
          <div class="actions"><button class="btn btn--primary">Save demo edition</button></div>
        </form>
        <p>One demo workspace at most. Its daily edition is built from Hacker News and one starter pack; the public pages follow the Search indexing setting above.</p>
      </section>
      <section class="section" id="shared-prefetch"><h2>Shared sources in the background</h2>
        <p>When on, a background job polls shared feeds on their own schedule and enriches shared items as they arrive, using model slots and request budgets below. Personal sources and items are never handled here.</p>
        <p><strong>${prefetch.enabled ? 'On' : 'Off'}</strong>${prefetch.enabled ? '' : ' (turn it on under the feature setting above)'}</p>
        <ul>
          <li>Last ran: ${localTimeShort(prefetch.state?.lastRunAt ?? null, 'UTC')}${prefetch.state ? ` — ${outcomeLabels[prefetch.state.lastOutcome] ?? prefetch.state.lastOutcome}` : ''}</li>
          <li>Shared items waiting: ${prefetch.waiting}</li>
          <li>Recent model requests (last minute): chat ${prefetch.rate.chat} (budget ${prefetch.values.chatRpm}/min), embedding ${prefetch.rate.embedding} (budget ${prefetch.values.embeddingRpm}/min)</li>
        </ul>
        <form method="post" action="/settings/instance/prefetch">${hiddenCsrf(session)}
          <div class="field"><label for="prefetch-share">Share of model slots (percent)</label>
          <input id="prefetch-share" name="modelSharePercent" type="number" min="0" max="${PREFETCH_LIMITS.modelSharePercent}" value="${prefetch.values.modelSharePercent}" ${invalid('prefetch-share', flash.errors)} ${prefetch.environment.includes('modelSharePercent') ? html`disabled` : html`required`}>
          ${fieldError('prefetch-share', flash.errors)}${prefetch.environment.includes('modelSharePercent') ? html`<p>Set by ${PREFETCH_ENV.modelSharePercent}.</p>` : html``}</div>
          <div class="field"><label for="prefetch-chat-rpm">Chat requests per minute</label>
          <input id="prefetch-chat-rpm" name="chatRpm" type="number" min="0" max="${PREFETCH_LIMITS.chatRpm}" value="${prefetch.values.chatRpm}" ${invalid('prefetch-chat-rpm', flash.errors)} ${prefetch.environment.includes('chatRpm') ? html`disabled` : html`required`}>
          ${fieldError('prefetch-chat-rpm', flash.errors)}${prefetch.environment.includes('chatRpm') ? html`<p>Set by ${PREFETCH_ENV.chatRpm}.</p>` : html``}</div>
          <div class="field"><label for="prefetch-embedding-rpm">Embedding requests per minute</label>
          <input id="prefetch-embedding-rpm" name="embeddingRpm" type="number" min="0" max="${PREFETCH_LIMITS.embeddingRpm}" value="${prefetch.values.embeddingRpm}" ${invalid('prefetch-embedding-rpm', flash.errors)} ${prefetch.environment.includes('embeddingRpm') ? html`disabled` : html`required`}>
          ${fieldError('prefetch-embedding-rpm', flash.errors)}${prefetch.environment.includes('embeddingRpm') ? html`<p>Set by ${PREFETCH_ENV.embeddingRpm}.</p>` : html``}</div>
          <button>Save background settings</button>
        </form>
      </section>
      <section class="section" id="billing-settings"><h2>Billing</h2>
        <p>Stripe billing is <strong>${billing.config.configured ? 'on' : 'off'}</strong>${billing.config.configured ? '' : html` — the Billing feature must be on, and LF_STRIPE_SECRET_KEY and LF_STRIPE_WEBHOOK_SECRET must be set in the environment.`}. Keys, price ids and the webhook secret are read from the environment only and never stored or shown here.</p>
        <form method="post" action="/settings/instance/billing">${hiddenCsrf(session)}
          <div class="field"><label for="billing-paid-plan">Paid plan</label>
            <select id="billing-paid-plan" name="paidPlan" ${invalid('billing-paid-plan', mailErrors, 'billing-paid-plan-hint')}>${join(billing.plans.map(plan => html`<option value="${plan.name}" ${plan.name === billing.settings.paidPlan ? html`selected` : html``}>${plan.name}</option>`))}</select>
            ${fieldError('billing-paid-plan', mailErrors)}<p class="hint" id="billing-paid-plan-hint">Workspaces with an active subscription, comp or free period are mapped to this quota plan.</p></div>
          <div class="field"><label for="billing-grace-days">Grace period (days)</label>
            <input id="billing-grace-days" name="graceDays" type="number" min="0" max="${MAX_BILLING_PERIOD_DAYS}" value="${flash.values?.['billing-graceDays'] ?? billing.settings.graceDays}" ${invalid('billing-grace-days', mailErrors, 'billing-grace-days-hint')} required>
            ${fieldError('billing-grace-days', mailErrors)}<p class="hint" id="billing-grace-days-hint">Editions are still made during grace. Default 14.</p></div>
          <div class="field"><label for="billing-paused-days">Paused period (days)</label>
            <input id="billing-paused-days" name="pausedDays" type="number" min="0" max="${MAX_BILLING_PERIOD_DAYS}" value="${flash.values?.['billing-pausedDays'] ?? billing.settings.pausedDays}" ${invalid('billing-paused-days', mailErrors, 'billing-paused-days-hint')} required>
            ${fieldError('billing-paused-days', mailErrors)}<p class="hint" id="billing-paused-days-hint">No new runs start while paused. Default 60.</p></div>
          <div class="field"><label for="billing-warning-days">Deletion warning (days before deletion)</label>
            <input id="billing-warning-days" name="deletionWarningDays" type="number" min="0" max="${MAX_BILLING_PERIOD_DAYS}" value="${flash.values?.['billing-deletionWarningDays'] ?? billing.settings.deletionWarningDays}" ${invalid('billing-warning-days', mailErrors, 'billing-warning-days-hint')} required>
            ${fieldError('billing-warning-days', mailErrors)}<p class="hint" id="billing-warning-days-hint">Default 7.</p></div>
          <div class="field"><label for="billing-free-until">Free beta until (date, blank for off)</label>
            <input id="billing-free-until" name="freeUntil" type="date" value="${flash.values?.['billing-freeUntil'] ?? billing.settings.freeUntil ?? ''}" ${invalid('billing-free-until', mailErrors, 'billing-free-until-hint')}>
            ${fieldError('billing-free-until', mailErrors)}<p class="hint" id="billing-free-until-hint">Everyone is free until the start of this UTC date. ${billing.freeEnd ? `Currently ends ${formatBillingDate(billing.freeEnd)}.` : ''} Leave blank if using a trial instead.</p></div>
          <div class="field"><label for="billing-trial-days">Trial days for new workspaces (0 for off)</label>
            <input id="billing-trial-days" name="trialDays" type="number" min="0" max="${MAX_TRIAL_DAYS}" value="${flash.values?.['billing-trialDays'] ?? billing.settings.trialDays}" ${invalid('billing-trial-days', mailErrors, 'billing-trial-days-hint')} required>
            ${fieldError('billing-trial-days', mailErrors)}<p class="hint" id="billing-trial-days-hint">New workspaces created after this is saved get a trial of this many days. Choose either a free beta date or trial days, not both.</p></div>
          <div class="actions"><button class="btn btn--primary">Save billing settings</button></div>
        </form>
      </section>
      <section class="section" id="legal"><h2>Legal</h2>
        <p>Versions and links for the hosted service’s terms of use and privacy policy. When both versions and both URLs are set, new accounts must accept them and readers see a notice after a version changes. Leave all four blank to turn this off; self-hosted installs stay as they are.</p>
        <form method="post" action="/settings/instance/legal">${hiddenCsrf(session)}
          <div class="field"><label for="legal-terms-version">Terms of use version</label>
            <input id="legal-terms-version" name="termsVersion" maxlength="100" autocomplete="off" spellcheck="false" value="${flash.values?.['legal-terms-version'] ?? signupSettings.legal.terms.version}" ${invalid('legal-terms-version', flash.errors, 'legal-terms-version-hint')}>
            ${fieldError('legal-terms-version', flash.errors)}
            <p class="hint" id="legal-terms-version-hint">Free text, such as a release label or date. Changing it asks readers who accepted an older version to accept again.</p></div>
          <div class="field"><label for="legal-terms-url">Terms of use URL</label>
            <input id="legal-terms-url" name="termsUrl" type="url" maxlength="2000" autocomplete="off" spellcheck="false" value="${flash.values?.['legal-terms-url'] ?? signupSettings.legal.terms.url}" ${invalid('legal-terms-url', flash.errors)}>
            ${fieldError('legal-terms-url', flash.errors)}</div>
          <div class="field"><label for="legal-privacy-version">Privacy policy version</label>
            <input id="legal-privacy-version" name="privacyVersion" maxlength="100" autocomplete="off" spellcheck="false" value="${flash.values?.['legal-privacy-version'] ?? signupSettings.legal.privacy.version}" ${invalid('legal-privacy-version', flash.errors)}>
            ${fieldError('legal-privacy-version', flash.errors)}</div>
          <div class="field"><label for="legal-privacy-url">Privacy policy URL</label>
            <input id="legal-privacy-url" name="privacyUrl" type="url" maxlength="2000" autocomplete="off" spellcheck="false" value="${flash.values?.['legal-privacy-url'] ?? signupSettings.legal.privacy.url}" ${invalid('legal-privacy-url', flash.errors)}>
            ${fieldError('legal-privacy-url', flash.errors)}</div>
          <div class="actions"><button class="btn btn--primary">Save legal settings</button></div>
        </form>
      </section>
      <section class="section" id="mail"><h2>Mail</h2>
        <p>Outbound email for sign-up verification, password resets, notices and emailed editions. Mail is sent only over SMTP; open and click tracking are never added, and links are plain links to this instance.
          Mail is <strong>${mail.configured ? 'set up' : 'not set up'}</strong>${mail.reason ? html` — ${mail.reason}` : ''}.</p>
        <form method="post" action="/settings/instance/mail">${hiddenCsrf(session)}
          <div class="field"><label for="mail-host">SMTP host</label>
          <input id="mail-host" name="host" maxlength="253" autocomplete="off" spellcheck="false" value="${mailValue('host', mail.host.value)}" ${invalid('mail-host', mailErrors)} ${disabledField('host')}>
          ${fieldError('mail-host', mailErrors)}${envNote('host')}</div>
          <div class="field"><label for="mail-port">Port</label>
          <input id="mail-port" name="port" type="number" min="1" max="65535" value="${mailValue('port', mail.port.value || '587')}" ${invalid('mail-port', mailErrors)} ${disabledField('port')}>
          ${fieldError('mail-port', mailErrors)}${envNote('port')}</div>
          <div class="field"><label for="mail-security">Security</label>
          <select id="mail-security" name="security" ${invalid('mail-security', mailErrors, 'mail-security-hint')} ${disabledField('security')}>
            ${join(([['tls', 'Implicit TLS'], ['starttls', 'STARTTLS required'], ['none', 'None (loopback host only)']] as const).map(([value, label]) => html`<option value="${value}" ${(mailValue('security', mail.security.value || 'starttls') === value) ? html`selected` : html``}>${label}</option>`))}
          </select>
          ${fieldError('mail-security', mailErrors)}${envNote('security')}
          <p class="hint" id="mail-security-hint">“None” is allowed only for a loopback host. Certificates are verified, and TLS is required for every other host.</p></div>
          <div class="field"><label for="mail-username">Username</label>
          <input id="mail-username" name="username" maxlength="200" autocomplete="off" spellcheck="false" value="${mailValue('username', mail.username.value)}" ${invalid('mail-username', mailErrors)} ${disabledField('username')}>
          ${fieldError('mail-username', mailErrors)}${envNote('username')}</div>
          <p id="mail-password-status">Password: ${passwordStatus}${mail.password.unreadable ? html` <strong>The saved password can't be unlocked: LF_SECRETS_KEY changed. Replace it.</strong>` : html``}</p>
          <div class="field"><label for="mail-password">${mail.password.set ? 'Replace the password' : 'Password'}</label>
          <input id="mail-password" name="password" type="password" autocomplete="off" spellcheck="false" maxlength="1000" value="" ${invalid('mail-password', mailErrors, 'mail-password-hint')} ${disabledField('password')}>
          ${fieldError('mail-password', mailErrors)}${envNote('password')}
          <p class="hint" id="mail-password-hint">Leave blank to keep the current password. A saved password is stored encrypted and never shown again.</p></div>
          ${mail.password.source === 'saved' ? html`<label class="choice"><input type="checkbox" name="clearPassword" value="1"><span class="choice__title">Remove the saved password</span></label>` : html``}
          <div class="field"><label for="mail-from-address">From address</label>
          <input id="mail-from-address" name="fromAddress" type="email" maxlength="320" autocomplete="off" spellcheck="false" value="${mailValue('fromAddress', mail.fromAddress.value)}" ${invalid('mail-from-address', mailErrors)} ${disabledField('fromAddress')}>
          ${fieldError('mail-from-address', mailErrors)}${envNote('fromAddress')}</div>
          <div class="field"><label for="mail-from-name">From name (optional)</label>
          <input id="mail-from-name" name="fromName" maxlength="100" autocomplete="off" value="${mailValue('fromName', mail.fromName.value)}" ${invalid('mail-from-name', mailErrors)} ${disabledField('fromName')}>
          ${fieldError('mail-from-name', mailErrors)}${envNote('fromName')}</div>
          <div class="field"><label for="mail-reply-to">Reply-to (optional)</label>
          <input id="mail-reply-to" name="replyTo" type="email" maxlength="320" autocomplete="off" spellcheck="false" value="${mailValue('replyTo', mail.replyTo.value)}" ${invalid('mail-reply-to', mailErrors)} ${disabledField('replyTo')}>
          ${fieldError('mail-reply-to', mailErrors)}${envNote('replyTo')}</div>
          <div class="field"><label for="mail-globalHourlyLimit">Hourly message cap per kind (all addresses)</label>
          <input id="mail-globalHourlyLimit" name="globalHourlyLimit" type="number" min="1" max="1000000" value="${mailValue('globalHourlyLimit', mail.globalHourlyLimit.value || '100')}" ${invalid('mail-globalHourlyLimit', mailErrors, 'mail-globalHourlyLimit-hint')} ${disabledField('globalHourlyLimit')}>
          ${fieldError('mail-globalHourlyLimit', mailErrors)}${envNote('globalHourlyLimit')}
          <p class="hint" id="mail-globalHourlyLimit-hint">At most five messages of one kind to one address are allowed per hour regardless; this caps all addresses together for one kind.</p></div>
          <div class="field"><label for="mail-editionHourlyLimit">Hourly edition mail cap (all addresses)</label>
          <input id="mail-editionHourlyLimit" name="editionHourlyLimit" type="number" min="1" max="1000000" value="${mailValue('editionHourlyLimit', mail.editionHourlyLimit.value || '1000')}" ${invalid('mail-editionHourlyLimit', mailErrors, 'mail-editionHourlyLimit-hint')} ${disabledField('editionHourlyLimit')}>
          ${fieldError('mail-editionHourlyLimit', mailErrors)}${envNote('editionHourlyLimit')}
          <p class="hint" id="mail-editionHourlyLimit-hint">Edition mail has its own hourly cap, sized for the whole user base sending once a day. Readers over the cap are deferred to the next hourly window until they are sent or the retry window below expires. The per-recipient limit above still applies.</p></div>
          <div class="field"><label for="mail-editionMaxAgeHours">Edition mail retry window (hours)</label>
          <input id="mail-editionMaxAgeHours" name="editionMaxAgeHours" type="number" min="1" max="${MAX_EDITION_MAIL_MAX_AGE_HOURS}" value="${mailValue('editionMaxAgeHours', mail.editionMaxAgeHours.value || '12')}" ${invalid('mail-editionMaxAgeHours', mailErrors, 'mail-editionMaxAgeHours-hint')} ${disabledField('editionMaxAgeHours')}>
          ${fieldError('mail-editionMaxAgeHours', mailErrors)}${envNote('editionMaxAgeHours')}
          <p class="hint" id="mail-editionMaxAgeHours-hint">Deferred edition sends give up after this many hours and are recorded as skipped.</p></div>
          <label class="choice"><input id="mail-allowSelfSigned" type="checkbox" name="allowSelfSigned" value="1" ${mailValue('allowSelfSigned', mail.allowSelfSigned.value) === 'true' ? html`checked` : html``} ${invalid('mail-allowSelfSigned', mailErrors)} ${disabledField('allowSelfSigned')}><span class="choice__title">Allow a self-signed certificate (loopback hosts only)</span></label>
          ${fieldError('mail-allowSelfSigned', mailErrors)}${envNote('allowSelfSigned')}
          <button>Save mail settings</button>
        </form>
        <form method="post" action="/settings/instance/mail/test">${hiddenCsrf(session)}
          <button>Test</button>
          <small>Sends a short test message to your own address.</small>
        </form>
      </section>
      <section class="section" id="mail-sends"><h2>Recent mail sends</h2>
        <p>Counts by kind and status for the last 30 days. No addresses or message content are shown.</p>
        <p><strong>queued</strong> is waiting to send; <strong>sending</strong> has started or was interrupted; <strong>sent</strong> was accepted by the mail server; <strong>failed</strong> was refused; <strong>unknown</strong> means the server did not confirm whether the message arrived, so it may or may not have been delivered and is not retried.</p>
        ${mail.counts.length ? html`<table class="table"><caption>Mail sends in the last 30 days</caption>
          <thead><tr><th scope="col">Kind</th><th scope="col">Status</th><th scope="col">Count</th></tr></thead>
          <tbody>${join(mail.counts.map(row => html`<tr><th scope="row">${row.kind}</th><td data-label="Status">${row.status}</td><td class="num" data-label="Count">${row.count}</td></tr>`))}</tbody></table>`
          : html`<div class="notice"><p>No mail has been sent yet. Set up mail below, then test it.</p><p class="actions"><a class="btn btn--text btn--sm" href="#mail">Set up mail</a></p></div>`}
      </section>
      <section class="section"><h2>Recent changes</h2>${view.history.length ? html`<ul class="manage-list">${join(view.history.map(change => html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${change.key}</span></div><div class="manage-row__value"><span>${localTimeShort(change.created_at, 'UTC')}</span><span>${change.key === 'mail.smtp.username' ? html`changed` : html`${JSON.stringify(change.old_value)} → ${JSON.stringify(change.new_value)}`}</span></div></div></li>`))}</ul>` : html`<div class="notice"><p>No instance settings have changed yet.</p><p class="actions"><a class="btn btn--text btn--sm" href="#instance-settings">Change a setting</a></p></div>`}</section>
      ${view.values.quotas ? html`<section class="section" id="plans"><h2>Quota plans</h2>
        <p>Read-only. Manage plans and assignments with <code>pnpm lf plans</code>; each workspace counts only, with no reader content here.</p>
        ${view.plans.length ? html`<table class="table"><caption>Plans and workspaces using them</caption>
        <thead><tr><th scope="col">Plan</th><th scope="col">Workspaces</th>${join(LIMIT_KEYS.map(key => html`<th scope="col">${LIMIT_LABELS[key]}</th>`))}</tr></thead>
        <tbody>${join(view.plans.map(plan => html`<tr><th scope="row">${plan.name}</th><td class="num" data-label="Workspaces">${plan.workspaces}</td>
          ${join(LIMIT_KEYS.map(key => html`<td class="num" data-label="${LIMIT_LABELS[key]}">${plan.limits[key] ?? 'Unlimited'}</td>`))}</tr>`))}</tbody></table>` : html`<div class="notice"><p>No quota plans yet. Create one with <code>pnpm lf plans</code>.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin">Open the operator console</a></p></div>`}</section>` : html``}
      <section class="section" id="import"><h2>Import an export</h2>
        <p>Restore a Lightcone Forest export (version 1 zip) into your own workspace: filter file, subscriptions, votes and editions.
          Credentials, passwords and other workspaces are never imported. Files must be at most ${Math.floor(MAX_IMPORT_ZIP_BYTES / (1024 * 1024))} MB.</p>
        <form method="post" action="/settings/instance/import" enctype="multipart/form-data">${hiddenCsrf(session)}
          <div class="field"><label for="export">Export archive (.zip)</label><input type="file" id="export" name="export" accept=".zip,application/zip" required ${invalid('export', flash.errors)}>${fieldError('export', flash.errors)}</div>
          <button>Import export</button></form>
      </section>`, session));
  });
  app.post('/settings/instance/demo', async c => {
    const session = c.get('session');
    const form = c.get('form');
    try {
      const selected = await ctx.actions.saveDemoSettings(session, formText(form, 'demoWorkspace'));
      await ctx.auth.flash(session, { message: selected ? 'Demo edition is on at /demo.' : 'Demo edition is off.' });
    } catch (error) {
      if (!(error instanceof Error) || !/not a demo workspace|pnpm lf demo init/.test(error.message)) throw error;
      await ctx.auth.flash(session, { errors: { 'demo-workspace': error.message } });
    }
    return c.redirect('/settings/instance#demo', 303);
  });
  app.post('/settings/instance/billing', async c => {
    const session = c.get('session');
    const form = c.get('form');
    const input: Partial<Record<keyof BillingSettings, unknown>> = {
      paidPlan: formText(form, 'paidPlan'),
      graceDays: formText(form, 'graceDays').trim() === '' ? NaN : Number(formText(form, 'graceDays')),
      pausedDays: formText(form, 'pausedDays').trim() === '' ? NaN : Number(formText(form, 'pausedDays')),
      deletionWarningDays: formText(form, 'deletionWarningDays').trim() === '' ? NaN : Number(formText(form, 'deletionWarningDays')),
      freeUntil: formText(form, 'freeUntil').trim() || null,
      trialDays: formText(form, 'trialDays').trim() === '' ? NaN : Number(formText(form, 'trialDays')),
    };
    const submitted: Record<string, string> = {
      'billing-paidPlan': String(input.paidPlan ?? ''),
      'billing-graceDays': String(formText(form, 'graceDays')),
      'billing-pausedDays': String(formText(form, 'pausedDays')),
      'billing-deletionWarningDays': String(formText(form, 'deletionWarningDays')),
      'billing-freeUntil': formText(form, 'freeUntil'),
      'billing-trialDays': String(formText(form, 'trialDays')),
    };
    try {
      await ctx.actions.saveInstanceBilling(session, input);
      await ctx.auth.flash(session, { message: 'Billing settings saved.' });
    } catch (error) {
      if (!(error instanceof BillingSettingsError)) throw error;
      await ctx.auth.flash(session, { errors: { [BILLING_ERROR_IDS[error.field]]: error.message }, values: submitted });
    }
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance/legal', async c => {
    const session = c.get('session');
    const form = c.get('form');
    const input = {
      termsVersion: formText(form, 'termsVersion'),
      termsUrl: formText(form, 'termsUrl'),
      privacyVersion: formText(form, 'privacyVersion'),
      privacyUrl: formText(form, 'privacyUrl'),
    };
    const submitted: Record<string, string> = {
      'legal-terms-version': input.termsVersion,
      'legal-terms-url': input.termsUrl,
      'legal-privacy-version': input.privacyVersion,
      'legal-privacy-url': input.privacyUrl,
    };
    try {
      await ctx.actions.saveInstanceLegal(session, input);
      await ctx.auth.flash(session, { message: 'Legal settings saved.' });
    } catch (error) {
      if (!(error instanceof LegalSettingsError)) throw error;
      await ctx.auth.flash(session, {
        errors: Object.fromEntries(Object.entries(error.errors).map(([field, message]) => [LEGAL_ERROR_IDS[field as LegalField], message])),
        values: submitted,
      });
    }
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance/mail', async c => {
    const session = c.get('session');
    const form = c.get('form');
    await ctx.actions.mailView(session);
    const input = {
      host: formText(form, 'host'),
      port: formText(form, 'port'),
      security: formText(form, 'security'),
      username: formText(form, 'username'),
      password: formText(form, 'password'),
      fromAddress: formText(form, 'fromAddress'),
      fromName: formText(form, 'fromName'),
      replyTo: formText(form, 'replyTo'),
      allowSelfSigned: ['1', 'on', 'true'].includes(formText(form, 'allowSelfSigned')),
      globalHourlyLimit: formText(form, 'globalHourlyLimit'),
      editionHourlyLimit: formText(form, 'editionHourlyLimit'),
      editionMaxAgeHours: formText(form, 'editionMaxAgeHours'),
      clearPassword: ['1', 'on', 'true'].includes(formText(form, 'clearPassword')),
    };
    const submitted: Record<string, string> = Object.fromEntries(
      Object.entries(input).filter(([key]) => key !== 'password' && key !== 'clearPassword').map(([key, value]) => [`mail-${key}`, String(value)]),
    );
    try {
      await ctx.actions.saveMailSettings(session, input);
      await ctx.auth.flash(session, { message: 'Mail settings saved.' });
    } catch (error) {
      if (!(error instanceof MailSettingsError)) throw error;
      await ctx.auth.flash(session, { errors: { [MAIL_ERROR_IDS[error.field]]: error.message }, values: submitted });
    }
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance/mail/test', async c => {
    const session = c.get('session');
    const result = await ctx.actions.testMail(session);
    await ctx.auth.flash(session, result.ok
      ? { message: 'Test message sent.' }
      : { message: `Test message not sent: ${result.message}` });
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance/fetching', async c => {
    const session = c.get('session');
    const current = await ctx.actions.instanceFetchPolicy(session);
    const form = c.get('form');
    try {
      await ctx.actions.saveInstanceFetchPolicy(session, {
        infoUrl: current.environment ? current.infoUrl : formText(form, 'infoUrl'),
        optOut: formText(form, 'optOut').split(/\r?\n/).map(v => v.trim()).filter(Boolean),
      });
      await ctx.auth.flash(session, { message: 'Fetching settings saved.' });
    } catch {
      await ctx.auth.flash(session, { errors: { 'fetch-opt-out': 'Check the information URL and enter valid hostnames, one per line.' } });
    }
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance/prefetch', async c => {
    const session = c.get('session');
    const current = await ctx.actions.instancePrefetch(session);
    const form = c.get('form');
    const field = (name: keyof PrefetchSettings, input: string): number => {
      if (current.environment.includes(name)) return current.values[name];
      const raw = formText(form, input).trim();
      return /^\d+$/.test(raw) ? Number(raw) : NaN;
    };
    const input: PrefetchSettings = {
      modelSharePercent: field('modelSharePercent', 'modelSharePercent'),
      chatRpm: field('chatRpm', 'chatRpm'),
      embeddingRpm: field('embeddingRpm', 'embeddingRpm'),
    };
    const checked = validatePrefetchSettings(input);
    if (!checked.ok) {
      const id = checked.field === 'modelSharePercent' ? 'prefetch-share'
        : checked.field === 'chatRpm' ? 'prefetch-chat-rpm' : 'prefetch-embedding-rpm';
      await ctx.auth.flash(session, { errors: { [id]: checked.error } });
    } else {
      await ctx.actions.saveInstancePrefetch(session, checked.value);
      await ctx.auth.flash(session, { message: 'Background settings saved.' });
    }
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance/import', async c => {
    const session = c.get('session');
    if (!(await ctx.actions.isAdmin(session))) throw new UiForbidden();
    const upload = c.get('form').export;
    if (!(upload instanceof File) || upload.size === 0) {
      await ctx.auth.flash(session, { errors: { export: 'Choose an export archive (.zip) to import.' } });
      return c.redirect('/settings/instance', 303);
    }
    if (upload.size > MAX_IMPORT_ZIP_BYTES) {
      await ctx.auth.flash(session, { errors: { export: `Export archives must be no larger than ${Math.floor(MAX_IMPORT_ZIP_BYTES / (1024 * 1024))} MB.` } });
      return c.redirect('/settings/instance', 303);
    }
    try {
      const summary = await ctx.actions.importAccountData(session, Buffer.from(await upload.arrayBuffer()));
      await ctx.auth.flash(session, { message: `Import complete: ${summary.restored.filterInterests} interests and ${summary.restored.filterMutes} mutes, ` +
        `${summary.restored.feeds} feeds, ${summary.restored.votes} votes, ${summary.restored.editions} editions, ${summary.restored.settings} settings restored` +
        `${summary.ignored.length ? `; ignored ${summary.ignored.slice(0, 3).join(', ')}${summary.ignored.length > 3 ? ' …' : ''}` : ''}.` });
    } catch (error) {
      if (!(error instanceof ExportImportError)) throw error;
      await ctx.auth.flash(session, { errors: { export: error.message } });
    }
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance', async c => {
    const session = c.get('session');
    const view = await ctx.actions.instanceFeatures(session);
    const form = c.get('form');
    const signup = view.environment.includes('signup') ? view.values.signup : formText(form, 'signup');
    const flag = (key: 'billing' | 'quotas' | 'reader_schedules' | 'packs' | 'shared_prefetch' | 'edition_mail'): boolean | null => {
      if (view.environment.includes(key)) return view.values[key];
      const value = formText(form, key);
      if ((key === 'shared_prefetch' || key === 'edition_mail') && value === '') return view.values[key];
      return value === 'on' ? true : value === 'off' ? false : null;
    };
    const billing = flag('billing'), quotas = flag('quotas'), reader_schedules = flag('reader_schedules'), packs = flag('packs');
    const shared_prefetch = flag('shared_prefetch'), edition_mail = flag('edition_mail');
    const searchIndexingRaw = view.environment.includes('search_indexing') ? view.values.search_indexing : formText(form, 'search_indexing');
    const search_indexing = searchIndexingRaw === 'demo' || searchIndexingRaw === 'demo-only'
      ? 'demo' as const
      : searchIndexingRaw === 'all' || searchIndexingRaw === 'on' || searchIndexingRaw === 'true' || searchIndexingRaw === 'everything'
        ? 'all' as const
        : searchIndexingRaw === 'off' || searchIndexingRaw === 'false' ? 'off' as const : null;
    if (!['closed', 'waitlist', 'open'].includes(signup) || billing === null || quotas === null || reader_schedules === null || packs === null || shared_prefetch === null || search_indexing === null || edition_mail === null) {
      await ctx.auth.flash(session, { message: 'Choose a valid setting.' });
    } else {
      try {
        await ctx.actions.saveInstanceFeatures(session, { signup, billing, quotas, reader_schedules, packs, shared_prefetch, search_indexing, edition_mail } as Features);
        const current = await ctx.actions.signupSettings(session);
        const rawLimit = formText(form, 'signupGlobalHourlyLimit');
        if (!current.globalLimit.environment && rawLimit.trim() !== '') {
          await ctx.actions.saveSignupGlobalLimit(session, rawLimit);
        }
        await ctx.auth.flash(session, { message: 'Instance settings saved.' });
      } catch (error) {
        if (error instanceof Error && /^Set up (mail|the first instance admin)/.test(error.message)) {
          await ctx.auth.flash(session, { errors: { signup: error.message } });
        } else if (error instanceof Error && /^Signups per hour/.test(error.message)) {
          await ctx.auth.flash(session, { errors: { 'signup-global-limit': error.message } });
        } else throw error;
      }
    }
    return c.redirect('/settings/instance', 303);
  });
}
