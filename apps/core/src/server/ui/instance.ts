import type { Hono } from 'hono';
import { FEATURE_ENV, FEATURE_KEYS, type Features } from '../../instance/features.ts';
import { PREFETCH_ENV, PREFETCH_LIMITS, validatePrefetchSettings, type PrefetchSettings } from '../../prefetch/settings.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { fieldError, html, invalid, join, notices, page } from './html.ts';
import { localTime } from './time.ts';
import { ExportImportError, MAX_IMPORT_ZIP_BYTES } from '../../account/import.ts';
import { UiForbidden } from './system-actions.ts';
import { LIMIT_KEYS, LIMIT_LABELS } from '../../quotas.ts';

const labels = { signup: 'Signup', billing: 'Billing', quotas: 'Quotas', reader_schedules: 'Reader schedules', packs: 'Starter packs', shared_prefetch: 'Shared sources in the background', search_indexing: 'Search indexing' };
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
    const flash = await ctx.auth.takeFlash(session);
    return c.html(page('Instance', html`${notices(flash)}
      <p><a href="/admin">Operator console</a> · Accounts, plan usage and instance health.</p>
      <p>These settings apply to the whole instance. Signup and billing are reserved for future features.</p>
      <form method="post">${hiddenCsrf(session)}
      ${join(FEATURE_KEYS.map(key => {
        const overridden = view.environment.includes(key);
        const value = key === 'signup' ? view.values[key] : view.values[key] ? 'on' : 'off';
        const options = key === 'signup' ? ['closed', 'waitlist', 'open'] : ['off', 'on'];
        return html`<label for="${key}">${labels[key]}</label><select id="${key}" name="${key}" ${overridden ? html`disabled` : html``}>
          ${join(options.map(option => html`<option value="${option}" ${value === option ? html`selected` : html``}>${option}</option>`))}</select>
          ${overridden ? html`<p>Set by the environment (${FEATURE_ENV[key]}).</p>` : html``}`;
      }))}<button>Save</button></form>
      <p>Search indexing is off by default: the core serves a deny-all <code>/robots.txt</code>, sends <code>X-Robots-Tag: noindex, nofollow</code> on every response and adds a robots meta tag to pages. Turn it on only if you want search engines to index this instance.</p>
      <section><h2>Fetching</h2>
        <form method="post" action="/settings/instance/fetching">${hiddenCsrf(session)}
          <label for="fetch-info">Information URL for site owners</label>
          <input id="fetch-info" name="infoUrl" type="url" maxlength="512" value="${fetching.infoUrl}" ${fetching.environment ? html`disabled` : html`required`}>
          ${fetching.environment ? html`<p>Set by LF_FETCH_INFO_URL.</p>` : html``}
          <label for="fetch-opt-out">Hosts that opted out (one per line)</label>
          <textarea id="fetch-opt-out" name="optOut" rows="6">${fetching.optOut.join('\n')}</textarea>
          <p>Each entry includes its subdomains. Guarded feed, article, social and manual requests skip those hosts.</p>
          <button>Save fetching settings</button>
        </form>
      </section>
      <section id="shared-prefetch"><h2>Shared sources in the background</h2>
        <p>When on, a background job polls shared feeds on their own schedule and enriches shared items as they arrive, using model slots and request budgets below. Personal sources and items are never handled here.</p>
        <p><strong>${prefetch.enabled ? 'On' : 'Off'}</strong>${prefetch.enabled ? '' : ' (turn it on under the feature setting above)'}</p>
        <ul>
          <li>Last ran: ${localTime(prefetch.state?.lastRunAt ?? null, 'UTC')}${prefetch.state ? ` — ${outcomeLabels[prefetch.state.lastOutcome] ?? prefetch.state.lastOutcome}` : ''}</li>
          <li>Shared items waiting: ${prefetch.waiting}</li>
          <li>Recent model requests (last minute): chat ${prefetch.rate.chat} (budget ${prefetch.values.chatRpm}/min), embedding ${prefetch.rate.embedding} (budget ${prefetch.values.embeddingRpm}/min)</li>
        </ul>
        <form method="post" action="/settings/instance/prefetch">${hiddenCsrf(session)}
          <label for="prefetch-share">Share of model slots (percent)</label>
          <input id="prefetch-share" name="modelSharePercent" type="number" min="0" max="${PREFETCH_LIMITS.modelSharePercent}" value="${prefetch.values.modelSharePercent}" ${invalid('prefetch-share', flash.errors)} ${prefetch.environment.includes('modelSharePercent') ? html`disabled` : html`required`}>
          ${fieldError('prefetch-share', flash.errors)}${prefetch.environment.includes('modelSharePercent') ? html`<p>Set by ${PREFETCH_ENV.modelSharePercent}.</p>` : html``}
          <label for="prefetch-chat-rpm">Chat requests per minute</label>
          <input id="prefetch-chat-rpm" name="chatRpm" type="number" min="0" max="${PREFETCH_LIMITS.chatRpm}" value="${prefetch.values.chatRpm}" ${invalid('prefetch-chat-rpm', flash.errors)} ${prefetch.environment.includes('chatRpm') ? html`disabled` : html`required`}>
          ${fieldError('prefetch-chat-rpm', flash.errors)}${prefetch.environment.includes('chatRpm') ? html`<p>Set by ${PREFETCH_ENV.chatRpm}.</p>` : html``}
          <label for="prefetch-embedding-rpm">Embedding requests per minute</label>
          <input id="prefetch-embedding-rpm" name="embeddingRpm" type="number" min="0" max="${PREFETCH_LIMITS.embeddingRpm}" value="${prefetch.values.embeddingRpm}" ${invalid('prefetch-embedding-rpm', flash.errors)} ${prefetch.environment.includes('embeddingRpm') ? html`disabled` : html`required`}>
          ${fieldError('prefetch-embedding-rpm', flash.errors)}${prefetch.environment.includes('embeddingRpm') ? html`<p>Set by ${PREFETCH_ENV.embeddingRpm}.</p>` : html``}
          <button>Save background settings</button>
        </form>
      </section>
      <section><h2>Recent changes</h2><ul>${join(view.history.map(change => html`<li>${localTime(change.created_at, 'UTC')} (UTC): ${change.key} ${JSON.stringify(change.old_value)} → ${JSON.stringify(change.new_value)}</li>`))}</ul></section>
      ${view.values.quotas ? html`<section id="plans"><h2>Quota plans</h2>
        <p>Read-only. Manage plans and assignments with <code>pnpm lf plans</code>; each workspace counts only, with no reader content here.</p>
        <div class="table-wrap"><table><caption>Plans and workspaces using them</caption>
        <thead><tr><th scope="col">Plan</th><th scope="col">Workspaces</th>${join(LIMIT_KEYS.map(key => html`<th scope="col">${LIMIT_LABELS[key]}</th>`))}</tr></thead>
        <tbody>${join(view.plans.map(plan => html`<tr><th scope="row">${plan.name}</th><td>${plan.workspaces}</td>
          ${join(LIMIT_KEYS.map(key => html`<td>${plan.limits[key] ?? 'Unlimited'}</td>`))}</tr>`))}</tbody></table></div></section>` : html``}
      <section id="import"><h2>Import an export</h2>
        <p>Restore a Lightcone Forest export (version 1 zip) into your own workspace: filter file, subscriptions, votes and editions.
          Credentials, passwords and other workspaces are never imported. Files must be at most ${Math.floor(MAX_IMPORT_ZIP_BYTES / (1024 * 1024))} MB.</p>
        <form method="post" action="/settings/instance/import" enctype="multipart/form-data">${hiddenCsrf(session)}
          <label for="export">Export archive (.zip)</label><input type="file" id="export" name="export" accept=".zip,application/zip" required>
          <button>Import export</button></form>
      </section>`, session));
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
      await ctx.auth.flash(session, { errors: { fetching: 'Check the information URL and enter valid hostnames, one per line.' } });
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
      await ctx.auth.flash(session, { errors: { import: 'Choose an export archive (.zip) to import.' } });
      return c.redirect('/settings/instance', 303);
    }
    if (upload.size > MAX_IMPORT_ZIP_BYTES) {
      await ctx.auth.flash(session, { errors: { import: `Export archives must be no larger than ${Math.floor(MAX_IMPORT_ZIP_BYTES / (1024 * 1024))} MB.` } });
      return c.redirect('/settings/instance', 303);
    }
    try {
      const summary = await ctx.actions.importAccountData(session, Buffer.from(await upload.arrayBuffer()));
      await ctx.auth.flash(session, { message: `Import complete: ${summary.restored.filterInterests} interests and ${summary.restored.filterMutes} mutes, ` +
        `${summary.restored.feeds} feeds, ${summary.restored.votes} votes, ${summary.restored.editions} editions, ${summary.restored.settings} settings restored` +
        `${summary.ignored.length ? `; ignored ${summary.ignored.slice(0, 3).join(', ')}${summary.ignored.length > 3 ? ' …' : ''}` : ''}.` });
    } catch (error) {
      if (!(error instanceof ExportImportError)) throw error;
      await ctx.auth.flash(session, { errors: { import: error.message } });
    }
    return c.redirect('/settings/instance', 303);
  });
  app.post('/settings/instance', async c => {
    const session = c.get('session');
    const view = await ctx.actions.instanceFeatures(session);
    const form = c.get('form');
    const signup = view.environment.includes('signup') ? view.values.signup : formText(form, 'signup');
    const flag = (key: 'billing' | 'quotas' | 'reader_schedules' | 'packs' | 'shared_prefetch' | 'search_indexing'): boolean | null => {
      if (view.environment.includes(key)) return view.values[key];
      const value = formText(form, key);
      if (key === 'shared_prefetch' && value === '') return view.values[key];
      return value === 'on' ? true : value === 'off' ? false : null;
    };
    const billing = flag('billing'), quotas = flag('quotas'), reader_schedules = flag('reader_schedules'), packs = flag('packs');
    const shared_prefetch = flag('shared_prefetch'), search_indexing = flag('search_indexing');
    if (!['closed', 'waitlist', 'open'].includes(signup) || billing === null || quotas === null || reader_schedules === null || packs === null || shared_prefetch === null || search_indexing === null) {
      await ctx.auth.flash(session, { message: 'Choose a valid setting.' });
    } else {
      await ctx.actions.saveInstanceFeatures(session, { signup, billing, quotas, reader_schedules, packs, shared_prefetch, search_indexing } as Features);
      await ctx.auth.flash(session, { message: 'Instance settings saved.' });
    }
    return c.redirect('/settings/instance', 303);
  });
}
