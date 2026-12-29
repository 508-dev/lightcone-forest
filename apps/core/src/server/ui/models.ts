import type { Hono } from 'hono';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, page, notices, invalid, fieldError, settingsSubnav, defaultSubmit, type Html } from './html.ts';
import { localTime, localTimeShort } from './time.ts';
import { envNames, ModelSettingsError, PRESETS, type Endpoint, type FieldView, type ValueSource } from '../../models/settings.ts';
import { REEMBED_DAYS } from '../../models/reembed.ts';
import { labels } from './settings.ts';

/**
 * Settings → Models (instance-wide, admin only): the chat and embedding endpoints, where each value comes
 * from, encrypted keys that are never shown again, "Test" buttons, the embedding query template, and
 * "Re-embed recent items".
 */
const ENDPOINT_LABEL: Record<Endpoint, string> = { chat: 'Language model', embedding: 'Embedding model' };

function sourceText(source: ValueSource, envName: string): Html {
  return source === 'saved' ? html`Saved here.` : source === 'environment' ? html`From the environment (<code>${envName}</code>).` : html`Not set.`;
}

function presetFor(value: string): string {
  return PRESETS.find((p) => p.baseUrl && p.baseUrl === value)?.id ?? '';
}

export function modelsRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/models', async (c) => {
    const session = c.get('session');
    const flash = await ctx.auth.takeFlash(session);
    const view = await ctx.actions.modelsView(session);
    const errors = flash.errors ?? {};
    const values = flash.values ?? {};
    const tz = 'UTC';

    const endpointForm = (endpoint: Endpoint): Html => {
      const v = endpoint === 'chat' ? view.chat : view.embedding;
      const names = envNames(endpoint);
      const id = (name: string) => `${endpoint}-${name}`;
      const formValue = (name: string, field: FieldView) => values[id(name)] ?? field.value;
      const key = v.apiKey;
      const keyStatus = key.set
        ? html`Set (${key.source === 'saved' ? html`saved here` : html`from <code>${names.apiKey}</code>`}).`
        : html`Not set. Local servers usually need none.`;
      const template = endpoint === 'embedding' ? view.embedding : null;
      const templateValue = template ? values['embedding-query_template'] ?? template.queryTemplate.value : '';
      const templateMode = values['embedding-template_mode'] ?? (templateValue ? 'template' : 'none');
      return html`<form class="manage-form" method="post" action="/settings/models" id="${endpoint}">${defaultSubmit('action', 'save')}${hiddenCsrf(session)}
        <input type="hidden" name="endpoint" value="${endpoint}">${notices(flash, endpoint)}
        <fieldset><legend>${ENDPOINT_LABEL[endpoint]}</legend>
        <p>${endpoint === 'chat'
          ? 'Writes the summaries and answers yes/no questions. Any server with an OpenAI-compatible chat completions API.'
          : 'Turns text into vectors for preferences, grouping, and social signals. Any server with an OpenAI-compatible embeddings API.'}</p>
        <div class="field"><label for="${id('preset')}">Preset</label>
        <select id="${id('preset')}" name="preset" data-preset-for="${id('base_url')}" ${invalid(id('preset'), {}, id('preset-hint'))}>
          <option value="">Choose a preset…</option>
          ${join(PRESETS.map((p) => html`<option value="${p.id}" ${p.baseUrl ? html`data-url="${p.baseUrl}"` : html``} ${presetFor(formValue('base_url', v.baseUrl)) === p.id ? html`selected` : html``}>${p.label}</option>`))}
        </select>
        <p class="hint" id="${id('preset-hint')}">A preset fills in the base URL only. Choosing one replaces the base URL when you save or test.</p></div>
        <div class="field"><label for="${id('base_url')}">Base URL</label>
        <input id="${id('base_url')}" name="base_url" type="url" inputmode="url" autocomplete="off" spellcheck="false" maxlength="500"
          value="${formValue('base_url', v.baseUrl)}" placeholder="https://…/v1" ${invalid(id('base_url'), errors, id('base_url-hint'))}>
        ${fieldError(id('base_url'), errors)}<p class="hint" id="${id('base_url-hint')}">${sourceText(v.baseUrl.source, names.baseUrl)} It usually ends in <code>/v1</code>. From inside Docker, a server on the host is at <code>host.docker.internal</code>.</p></div>
        <div class="field"><label for="${id('model')}">Model</label>
        <input id="${id('model')}" name="model" autocomplete="off" spellcheck="false" maxlength="200"
          value="${formValue('model', v.model)}" ${invalid(id('model'), errors, id('model-hint'))}>
        ${fieldError(id('model'), errors)}<p class="hint" id="${id('model-hint')}">${sourceText(v.model.source, names.model)}</p></div>
        <p id="${id('key-status')}">API key: ${keyStatus}${key.unreadable ? html` <strong>The saved key can't be unlocked: LF_SECRETS_KEY changed. Replace it.</strong>` : html``}</p>
        <div class="field"><label for="${id('api_key')}">${key.set ? 'Replace the key' : 'API key'}</label>
        <input id="${id('api_key')}" name="api_key" type="password" autocomplete="off" spellcheck="false" maxlength="1000"
          aria-describedby="${id('key-status')} ${id('key-help')}${errors[id('api_key')] ? ` ${id('api_key')}-error` : ''}" ${errors[id('api_key')] ? html`aria-invalid="true"` : html``}>
        ${fieldError(id('api_key'), errors)}<p class="hint" id="${id('key-help')}">${view.secrets
          ? 'Leave blank to keep the current key. A saved key is stored encrypted and never shown again.'
          : html`Saving a key here needs <code>LF_SECRETS_KEY</code>. You can set <code>${names.apiKey}</code> in the environment instead.`}</p></div>
        ${key.source === 'saved' ? html`<label class="choice"><input type="checkbox" name="clear_key" value="1"><span class="choice__title">Forget the saved key</span></label>` : html``}
        <div class="field"><label for="${id('input_price')}">Input price (USD per million tokens)</label>
        <input id="${id('input_price')}" name="input_price" type="number" min="0" max="1000000" step="any" value="${values[id('input_price')] ?? v.inputPrice}" ${invalid(id('input_price'), errors, id('input_price-hint'))}>
        ${fieldError(id('input_price'), errors)}<p class="hint" id="${id('input_price-hint')}">Leave blank if the price is unknown. When changing models, unchanged prices are cleared unless confirmed below.</p></div>
        ${endpoint === 'chat' ? html`<div class="field"><label for="${id('output_price')}">Output price (USD per million tokens)</label>
        <input id="${id('output_price')}" name="output_price" type="number" min="0" max="1000000" step="any" value="${values[id('output_price')] ?? v.outputPrice}" ${invalid(id('output_price'), errors)}>
        ${fieldError(id('output_price'), errors)}</div>` : html``}
        <label class="choice"><input type="checkbox" name="confirm_prices" value="1"><span class="choice__title">Apply unchanged prices to a different model</span></label>
        ${template ? html`<fieldset><legend>Query prefix</legend>
          <p>Your likes, interests, and mutes are compared with stories as queries. Some embedding models expect an instruction before
            each query; most need none. Changing this re-embeds those texts as they are next used.</p>
          <div class="choices"><label class="choice" for="embedding-template-none"><input type="radio" id="embedding-template-none" name="template_mode" value="none" ${templateMode === 'none' ? html`checked` : html``}>
            <span class="choice__title">No prefix (the default)</span></label>
          <label class="choice" for="embedding-template-on"><input type="radio" id="embedding-template-on" name="template_mode" value="template" ${templateMode === 'template' ? html`checked` : html``}>
            <span class="choice__title">An instruction template</span></label></div>
          <div class="field"><label for="embedding-query_template">Template</label>
          <textarea id="embedding-query_template" name="query_template" rows="3" maxlength="1000" spellcheck="false" ${invalid('embedding-query_template', errors, 'embedding-query_template-hint')}>${templateValue}</textarea>
          ${fieldError('embedding-query_template', errors)}<p class="hint" id="embedding-query_template-hint">${sourceText(template.queryTemplate.source, 'LF_EMBEDDING_QUERY_TEMPLATE')} Put <code>{text}</code> where the text goes.</p></div>
          ${template.suggestedTemplate && templateValue !== template.suggestedTemplate ? html`<div class="notice" role="note">
            <p>${v.model.value} looks like a Qwen3-Embedding model. These models expect an instruction on the query side. Suggested template:</p>
            <pre><code>${template.suggestedTemplate}</code></pre>
            <button name="action" value="use-suggested">Use the suggested template</button></div>` : html``}
          </fieldset>` : html``}
        <div class="actions"><button class="${endpoint === 'chat' ? 'btn btn--primary' : 'btn'}" name="action" value="save" aria-label="Save ${ENDPOINT_LABEL[endpoint]}">Save</button>
          <button class="btn" name="action" value="test" formnovalidate>Test</button>
          ${v.baseUrl.source === 'saved' || v.model.source === 'saved' || key.source === 'saved' || template?.queryTemplate.source === 'saved' || v.inputPrice !== '' || v.outputPrice !== ''
            ? html`<button class="btn btn--text btn--sm" name="action" value="reset" formnovalidate>Use the environment's values</button>` : html``}</div>
        </fieldset></form>`;
    };

    const job = view.job;
    const active = job && (job.status === 'queued' || job.status === 'running');
    const counts = job?.counts ?? {};
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    const usage = await ctx.actions.usageView(session);
    return c.html(page('Models', html`${settingsSubnav(session, 'models', { readerSchedules, usage: !!usage })}${notices(flash)}
      <p>These settings apply to the whole server, for every workspace. Environment variables are the defaults; values saved here
        override them. <code>docs/models.md</code> in the repository covers hosted and local set-ups.</p>
      ${view.notice ? html`<section class="notice" aria-labelledby="model-notice"><h2 id="model-notice">The embedding model changed</h2>
        <p>On ${localTime(new Date(view.notice.at), tz)}, from <code>${view.notice.from}</code> to <code>${view.notice.to}</code>.
          ${view.notice.reset.length ? html`Similarity thresholds that had been changed went back to their defaults in ${view.notice.reset.length} workspace${view.notice.reset.length === 1 ? '' : 's'}: ${join([...new Set(view.notice.reset.flatMap((r) => r.keys))].map((k, i) => html`${i ? ', ' : ''}${labels[k] ?? k}`))}.` : html`No threshold had been changed, so none was reset.`}</p>
        <form method="post" action="/settings/models/dismiss">${hiddenCsrf(session)}<button class="btn btn--text btn--sm">Dismiss</button></form></section>` : html``}
      ${endpointForm('chat')}
      ${endpointForm('embedding')}
      <section class="section" aria-labelledby="usage"><h2 id="usage">Model usage</h2>
        <p>Last 7 and 30 days. A group with any unpriced calls says no price set.</p>
        ${join([7,30].map(days => {
          const rows = view.usage.filter(row => row.days === days);
          return html`<h3>Last ${days} days</h3>${rows.length ? html`<table class="table"><thead><tr><th scope="col">Workspace</th><th scope="col">Feature</th><th scope="col">Model</th><th scope="col">Calls</th><th scope="col">Input tokens</th><th scope="col">Output tokens</th><th scope="col">Cost</th></tr></thead>
          <tbody>${join(rows.map(row => {
            const estimated = row.estimated ? ' (estimated)' : '';
            const cost = row.cost === null ? 'no price set' : /^0(?:\.0+)?$/.test(row.cost) ? '$0' : `$${row.cost}`;
            return html`<tr><td data-label="Workspace">${row.workspace}</td><td data-label="Feature">${row.feature}</td><td data-label="Model"><code>${row.model}</code></td><td class="num" data-label="Calls">${row.calls}</td><td class="num" data-label="Input tokens">${row.input_tokens}${estimated}</td><td class="num" data-label="Output tokens">${row.output_tokens}${estimated}</td><td class="num" data-label="Cost">${cost}${row.cost === null ? '' : estimated}</td></tr>`;
          }))}</tbody></table>` : html`<div class="notice"><p>No model calls in the last ${days} days. Choose a model and make an edition to see calls here.</p><p class="actions"><a class="btn btn--text btn--sm" href="#chat">Set up a model</a></p></div>`}`;
        }))}
      </section>
      <section class="section"><h2>Recent price changes</h2>${view.priceHistory.length ? html`<ul class="manage-list">${join(view.priceHistory.map(change => html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${change.key}</span></div><div class="manage-row__value"><span>${localTimeShort(new Date(change.created_at), tz)}</span><span>${JSON.stringify(change.old_value)} → ${JSON.stringify(change.new_value)}</span></div></div></li>`))}</ul>` : html`<div class="notice"><p>No price changes yet. Set a price for a model to record its cost per million tokens.</p><p class="actions"><a class="btn btn--text btn--sm" href="#chat">Set a price</a></p></div>`}</section>
      <section class="section" aria-labelledby="reembed" id="reembed-section" tabindex="-1" ${active ? html`data-poll="/settings/models"` : html``}>
        <h2 id="reembed">Re-embed recent items</h2>${notices(flash, 'reembed')}
        <p>Vectors from different embedding models are never compared. After a model change, stories and posts embedded with the old
          model lack the meaning signals (preferences, grouping, and social matching) until they are re-embedded. This job re-embeds the last
          ${REEMBED_DAYS} days, plus your likes, interests, and mutes, with the current model. It runs only when you start it.</p>
        <p>${view.stale ? `${view.stale} stories and posts from the last ${REEMBED_DAYS} days have vectors from another model.` : `Every story and post from the last ${REEMBED_DAYS} days has a vector from the current model, or none yet.`}</p>
        ${job ? html`<p data-result><strong>${job.status === 'done' ? 'Done' : job.status === 'failed' ? 'Stopped' : job.status === 'running' ? 'Running' : 'Waiting to start'}.</strong>
          ${job.message} ${counts.items ? html`(${(counts.done ?? 0) + (counts.failed ?? 0)} of ${counts.items})` : html``}</p>` : html``}
        <form method="post" action="/settings/models/reembed">${hiddenCsrf(session)}<button class="btn" ${active ? html`disabled` : html``}>Re-embed recent items</button></form>
      </section>`, session, !!active));
  });

  app.post('/settings/models', async (c) => {
    const session = c.get('session');
    const form = c.get('form');
    const endpoint = formText(form, 'endpoint') === 'embedding' ? 'embedding' : 'chat';
    const action = formText(form, 'action') || 'save';
    const preset = PRESETS.find((p) => p.id === formText(form, 'preset') && p.baseUrl);
    const baseUrl = preset ? preset.baseUrl : formText(form, 'base_url');
    const model = formText(form, 'model');
    const apiKey = formText(form, 'api_key');
    const inputPrice = formText(form, 'input_price');
    const outputPrice = formText(form, 'output_price');
    const values: Record<string, string> = { [`${endpoint}-base_url`]: baseUrl, [`${endpoint}-model`]: model };
    values[`${endpoint}-input_price`] = inputPrice;
    values[`${endpoint}-output_price`] = outputPrice;
    let template: string | undefined;
    if (endpoint === 'embedding') {
      template = action === 'use-suggested'
        ? (await ctx.actions.modelsView(session)).embedding.suggestedTemplate ?? ''
        : formText(form, 'template_mode') === 'template' ? formText(form, 'query_template') : '';
      values['embedding-query_template'] = formText(form, 'query_template');
      values['embedding-template_mode'] = formText(form, 'template_mode') || 'none';
    }
    const back = c.redirect(`/settings/models#${endpoint}`, 303);
    if (action === 'test') {
      const result = await ctx.actions.checkModel(session, endpoint, { baseUrl, model, apiKey });
      await ctx.auth.flash(session, result.ok ? { message: `${ENDPOINT_LABEL[endpoint]}: ${result.message}`, values, section: endpoint }
        : { message: `${ENDPOINT_LABEL[endpoint]}: ${result.message}`, errors: { [`${endpoint}-${result.kind === 'model' ? 'model' : result.kind === 'unauthorized' ? 'api_key' : 'base_url'}`]: result.message }, values, section: endpoint });
      return back;
    }
    if (action === 'reset') {
      const result = await ctx.actions.resetModels(session, endpoint);
      await ctx.auth.flash(session, { message: `${ENDPOINT_LABEL[endpoint]}: the environment's values apply again.${changedText(result.embeddingModelChanged)}`, section: endpoint });
      return back;
    }
    try {
      const result = await ctx.actions.saveModels(session, endpoint, { baseUrl, model, apiKey, clearKey: formText(form, 'clear_key') === '1', queryTemplate: template, inputPrice, outputPrice, confirmPrices: formText(form, 'confirm_prices') === '1' });
      await ctx.auth.flash(session, { message: `${ENDPOINT_LABEL[endpoint]} saved.${changedText(result.embeddingModelChanged)}`, section: endpoint });
    } catch (error) {
      if (!(error instanceof ModelSettingsError)) throw error;
      const field = error.field === 'baseUrl' ? 'base_url' : error.field === 'apiKey' ? 'api_key' : error.field === 'queryTemplate' ? 'query_template' : error.field === 'input_price' || error.field === 'output_price' ? error.field : 'model';
      await ctx.auth.flash(session, { errors: { [`${endpoint}-${field}`]: error.message }, values });
    }
    return back;
  });

  app.post('/settings/models/reembed', async (c) => {
    const session = c.get('session');
    try {
      await ctx.actions.reembed(session);
      await ctx.auth.flash(session, { message: 'Re-embedding started. This page shows its progress.', section: 'reembed' });
    } catch (error) {
      if (error instanceof Error && error.message === 'No embedding model') await ctx.auth.flash(session, { message: 'Set an embedding model first.', section: 'reembed' });
      else if (error instanceof Error && error.message === 'Jobs unavailable') await ctx.auth.flash(session, { message: 'Jobs are off on this server, so nothing can run. See Today.', section: 'reembed' });
      else throw error;
    }
    return c.redirect('/settings/models#reembed', 303);
  });

  app.post('/settings/models/dismiss', async (c) => {
    await ctx.actions.dismissModelNotice(c.get('session'));
    return c.redirect('/settings/models', 303);
  });
}

function changedText(change: { from: string; to: string; reset: number } | undefined): string {
  if (!change) return '';
  return ` The embedding model changed from ${change.from} to ${change.to}: ${change.reset ? `${change.reset} changed similarity threshold${change.reset === 1 ? ' went' : 's went'} back to the default` : 'no threshold needed resetting'}. Re-embed recent items below so recent stories get the meaning signals again.`;
}
