import { nextEditionText } from './schedule.ts';
import { localTime } from './time.ts';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import { withUserScope } from '../../db/scope.ts';
import { loadEditionSettings } from '../../edition/settings.ts';
import { validateDay } from '../../edition/window.ts';
import { STEPS, ACTIVE_STATUSES, type StepName, type Run, type Step } from '../../pipeline/runs.ts';
import { yesterdayInZone, labels as settingLabels } from './settings.ts';
import { UiNotFound } from './system-actions.ts';
import { html, join, page, notices, callout, statusBadge, type Html } from './html.ts';
import { hiddenCsrf, formText, type UiContext, type UiEnv } from './context.ts';
import type { Session } from '../../login-auth.ts';
import { nearLimits, QuotaError } from '../../quotas.ts';
import { EmailNotVerifiedError } from '../../signup/verification.ts';
import { BillingRunError } from '../../billing/state.ts';
import { formatBillingDate } from '../../billing/settings.ts';

const labels: Record<StepName,string> = {hn:'Fetch Hacker News',feeds:'Poll feeds',social:'Fetch Bluesky and Mastodon',
  newsletters:'Fetch newsletters',enrich:'Enrich the day',signals:'Social signals',build:'Build the edition'};
const countWords: Record<string,string> = {fetched:'fetched',new:'new',stored:'stored',failed:'failed',enriched:'enriched',
  total:'total',duplicates:'already seen',stories:'stories',posts:'posts',matched:'matched to stories',topics:'topics',overLimit:'over limit'};
/** Plain words for why runs can't start in this process. */
export function jobsMessage(reason: string | undefined): Html {
  if (reason === 'LF_JOBS') return html`Jobs are off: <code>LF_JOBS=off</code>. Remove it and restart <code>pnpm core</code> to make editions.`;
  if (reason === 'migrations') return html`Run <code>pnpm lf migrate</code> first, then restart <code>pnpm core</code>. Jobs did not start because the database needed an update.`;
  return html`The job runner is not running, so editions can't be made from here. Restart <code>pnpm core</code>.`;
}
const text = (value: Html) => value.value.replace(/<[^>]+>/g, '');
const validDay = (day: string | undefined) => { try { validateDay(day ?? ''); return true; } catch { return false; } };

type Db = Parameters<Parameters<typeof withUserScope>[3]>[0];
interface RunEdition { id: string; title: string }
/** The edition for the run's day, once the run has ended. */
async function runEdition(db: Db, workspaceId: string, run: Run): Promise<RunEdition | undefined> {
  if (ACTIVE_STATUSES.includes(run.status)) return undefined;
  return (await sql<RunEdition>`select id,title from edition where workspace_id=${workspaceId} and period=${run.day}
    order by updated_at desc limit 1`.execute(db)).rows[0];
}
const stepCounts = (step: Step) => Object.entries(step.counts).map(([name, value]) => `${value} ${countWords[name] ?? name}`).join(' · ');

/**
 * The run's progress. While the run is active it names its own progress URL in data-poll; the script
 * re-fetches it every 2 s and swaps it in. Without JavaScript, a noscript refresh reloads the page.
 */
export function runSection(session: Session, run: Run, steps: Step[], edition: RunEdition | undefined, zone: string): Html {
  const active = ACTIVE_STATUSES.includes(run.status);
  const when = (date: Date | null) => localTime(date, zone);
  return html`<section id="run-progress" tabindex="-1" aria-labelledby="run" ${active ? html`data-poll="/runs/${run.id}/progress"` : html``}>
    <h2 id="run">${active ? 'This run' : 'Last run'}: ${run.day}</h2>
    <p data-result>${statusBadge(run.status)}<span class="sr">.</span>
    ${run.started_at ? html` Started ${when(run.started_at)}.` : html` Waiting to start.`}
    ${run.finished_at ? html` Finished ${when(run.finished_at)}.` : html``}
    ${edition ? html` <a href="/editions/${edition.id}">Read the edition: ${edition.title}</a>` : html``}</p>
    ${active ? html`<p class="hint">This page updates until the run ends.</p>
      ${run.status === 'cancelling' ? html`` : html`<form data-swap="#main" method="post" action="/runs/${run.id}/stop">${hiddenCsrf(session)}<button class="btn btn--danger" id="stop-run">Stop</button></form>`}` : html``}
    <ol class="steps">${join(steps.map(step => html`<li class="step step--${step.status}"><p class="step__name"><span>${labels[step.name] ?? step.name}<span class="sr">:</span></span> ${statusBadge(step.status)}</p>
      <p class="step__note">${step.message}</p>${Object.keys(step.counts).length ? html`<p class="step__stats">${stepCounts(step)}</p>` : html``}</li>`))}</ol></section>`;
}

const mark = (done: boolean) => html`<span class="mark" aria-hidden="true">${done ? '✓' : '○'}</span>`;
function modelLine(name: string, model: string, url: string, answering: boolean): Html {
  return model && url ? html`<li>${mark(answering)} ${name} <code>${model}</code> at <code>${url}</code>: ${answering ? 'answering.' : 'not answering.'}</li>`
    : html`<li>${mark(false)} ${name}: not set.</li>`;
}
export function todayRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/runs/:id/progress', async c => {
    const session = c.get('session');
    const data = await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
      const run = (await sql<Run>`select * from pipeline_run where workspace_id=${session.workspaceId}
        and id::text=${c.req.param('id')}`.execute(db)).rows[0];
      if (!run) throw new UiNotFound();
      return {run, settings: await loadEditionSettings(db, session.workspaceId),
        steps: (await sql<Step>`select * from pipeline_step where run_id=${run.id} order by position`.execute(db)).rows,
        edition: await runEdition(db, session.workspaceId, run)};
    });
    c.header('Cache-Control', 'no-store');
    return c.html(page('Run progress', html`${runSection(session, data.run, data.steps, data.edition, data.settings.timezone)}
      <p><a href="/today?run=${data.run.id}">Back to Today</a></p>`, session));
  });

  app.get('/today', async c => {
    const session = c.get('session');
    const flash = await ctx.auth.takeFlash(session);
    if (await ctx.actions.migrationsPending(session)) return c.html(page('Today', html`
      <section><h2>Getting started</h2><p>The database needs an update. Stop the core, run this command, then start the core again:</p>
      <pre><code>pnpm lf migrate</code></pre><p>Nothing else runs until the update is done.</p></section>`, session), 503);
    const runId = c.req.query('run');
    const data = await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
      const run = (await sql<Run>`select * from pipeline_run where workspace_id=${session.workspaceId}
        and (${runId ?? null}::text is null or id::text=${runId ?? null})
        order by (status in ('queued','running','cancelling')) desc, created_at desc limit 1`.execute(db)).rows[0];
      if (runId && !run) throw new UiNotFound();
      return {
        settings: await loadEditionSettings(db, session.workspaceId), run,
        steps: run ? (await sql<Step>`select * from pipeline_step where run_id=${run.id} order by position`.execute(db)).rows : [],
        runEdition: run ? await runEdition(db, session.workspaceId, run) : undefined,
        latest: (await sql<{id:string;title:string;period:string;updated_at:Date}>`select id,title,period,updated_at from edition
          where workspace_id=${session.workspaceId} order by period desc, updated_at desc limit 1`.execute(db)).rows[0],
        sources: (await sql<{kind:string}>`select s.kind from source s join subscription sub on sub.source_id=s.id
          where sub.workspace_id=${session.workspaceId} and sub.ended_at is null`.execute(db)).rows,
        tokens: (await sql<{scopes:string[];last_used_at:Date|null}>`select scopes,last_used_at from api_token
          where workspace_id=${session.workspaceId} and user_id=${session.userId} and revoked_at is null
          and source_id is null and pipeline_run_id is null`.execute(db)).rows,
      };
    });
    const [social, mailbox, forwarded, health, models, notice, schedule, usage, packs, billing] = await Promise.all([ctx.actions.socialList(session), ctx.actions.mailboxInfo(session), ctx.actions.hasForwarding(session),
      ctx.actions.modelHealth(session), ctx.actions.modelConfig(session), ctx.actions.modelNotice(session), ctx.actions.scheduleFor(session),
      ctx.actions.usageView(session), ctx.actions.listPacks(session), ctx.actions.billingToday(session)]);
    const billingBlocked = billing ? !billing.canRun : false;
    const billingNotice = !billing ? html``
      : billing.state === 'grace' ? callout('warn', html`<p>Payment failed for this workspace. Editions are still being made until ${formatBillingDate(billing.graceEndsAt)}. <a href="/settings/billing">Update payment in Billing</a>.</p>`, 'status')
      : billing.state === 'paused' ? callout('warn', html`<p>This workspace is paused because payment lapsed, so new editions will not start. You can still read old editions and <a href="/settings/export">export your data</a>. <a href="/settings/billing">Update payment in Billing</a>.</p>`, 'status')
      : billing.state === 'deletion_warning' || billing.state === 'deletion_due' ? callout('err', html`<p>This workspace and its data will be deleted on ${formatBillingDate(billing.deletionDueAt)} unless payment resumes. <a href="/settings/export">Export your data</a> or <a href="/settings/billing">update payment in Billing</a>.</p>`, 'status')
      : billing.state === 'free_beta' ? callout('info', html`<p>This workspace is free until ${formatBillingDate(billing.freeUntilEnd)}. <a href="/settings/billing">Billing</a>.</p>`, 'status')
      : billing.state === 'trial' ? callout('info', html`<p>This workspace is on a free trial until ${formatBillingDate(billing.trialEndsAt)}. <a href="/settings/billing">Billing</a>.</p>`, 'status')
      : billing.state === 'not_subscribed' ? callout('info', html`<p>This workspace has no active subscription yet. <a href="/settings/billing">Subscribe in Billing</a> to make new editions.</p>`, 'status')
      : html``;
    const near = usage ? nearLimits(usage.entries) : [];
    const shortLabel = (label: string) => label.replace(/^Connected /, '').replace(/^Active /, '').toLowerCase();
    const reached = near.filter(e => e.limit !== null && e.used >= e.limit);
    const nearText = near.map(e => `${e.used} of ${e.limit} ${shortLabel(e.label)}${e.limit !== null && e.used >= e.limit ? ' (reached)' : ''}`).join('; ');
    const quotaNotice = reached.length
      ? html`${reached.length === near.length ? html`You've reached your plan's limit` : html`You've reached a plan limit and are near others`}: ${nearText}.`
      : html`You're near your plan's limit: ${nearText}.`;
    const zone = data.settings.timezone;
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    const yesterday = yesterdayInZone(zone);
    const day = validDay(c.req.query('day')) ? c.req.query('day')! : yesterday;
    const active = !!data.run && ACTIVE_STATUSES.includes(data.run.status);
    const enabled = ctx.actions.jobsEnabled();
    const secrets = ctx.actions.socialAvailable();
    const when = (date: Date | null) => localTime(date, zone);
    const connected = (network: string) => social.accounts.some(a => a.network === network && !a.disconnected_at);
    const extension = data.tokens.filter(t => t.scopes.includes('ingest'));
    const reader = data.tokens.filter(t => t.scopes.includes('feed'));
    const item = (name: string, done: boolean, href: string, todo: string | Html, ready = 'Ready.') =>
      html`<li class="${done ? 'is-done' : 'is-todo'}">${mark(done)} <a href="${href}">${name}</a>: ${done ? ready : todo}</li>`;
    const unverified = session.emailVerified === false;
    const disabled = enabled && !unverified && !billingBlocked ? html`` : html`disabled`;
    const modelsReady = !!(models.llm && models.embedding && health.llm && health.embedding);
    const packsPointer = !data.sources.some(s => s.kind === 'rss') && packs.length > 0;
    return c.html(page('Today', html`${notices(flash)}
      ${billingNotice}
      ${notice ? callout('warn', html`<p>${notice.text} ${join(notice.keys.map((k, i) => html`${i ? ', ' : ''}${settingLabels[k] ?? k}`))}${notice.keys.length ? '.' : ''}</p>`, 'status') : html``}
      ${near.length ? callout('warn', html`<p>${quotaNotice} <a href="/settings/usage">See your usage</a>.</p>`, 'status') : html``}
      ${packsPointer ? html`<div class="notice" id="starter-packs-empty" role="status"><p>No feeds yet. <a href="/sources#starter-packs">Choose a starter pack</a> to add a set of good feeds and folders in one click.</p></div>` : html``}
      ${enabled ? html`` : callout('warn', html`<p>${jobsMessage(ctx.actions.jobsOff())}</p>`, 'status')}
      ${unverified ? html`<section class="notice notice--warn" id="verify-email" role="status"><h2>Verify your email address</h2>
        <p>Editions can’t be made until your email address is verified. Check your inbox for the link we sent, or ask for another one.</p>
        <form method="post" action="/verify/resend">${hiddenCsrf(session)}<button class="btn">Resend verification email</button></form></section>` : html``}
      <section class="section" aria-labelledby="make"><h2 id="make">Make an edition</h2>
      <form data-swap="#main" method="post" action="/runs">${hiddenCsrf(session)}
      <div class="field"><label for="day">Edition day (${zone})</label><input id="day" name="day" type="date" value="${day}" required aria-describedby="day-hint">
      <p class="hint" id="day-hint">Yesterday is filled in. Pick another day to make that day's edition instead. This fetches every source, enriches the stories and builds the edition.</p></div>
      <div class="actions"><button class="btn btn--primary" ${disabled}>Make yesterday's edition</button></div>
      <p class="hint" id="schedule-status">${nextEditionText(schedule, enabled)}${session.isAdmin ? html` <a href="/settings/schedule">Change the schedule</a>` : readerSchedules ? html` <a href="/settings/my-schedule">Change the schedule</a>` : html``}${usage ? html` · <a href="/settings/usage">Usage</a>` : html``}</p>
      <details class="disclosure"><summary>Advanced</summary><p>Run one step on its own for the day above.</p>
      <label class="choice choice--plain" for="refresh-hn"><input id="refresh-hn" type="checkbox" name="refreshHn" value="1"><span>Fetch Hacker News again even if that day is already complete</span></label>
      <ul class="actions">${join(STEPS.map(name => html`<li><button class="btn btn--sm" name="step" value="${name}" ${disabled}>${labels[name]}</button></li>`))}</ul></details></form></section>
      ${data.run ? runSection(session, data.run, data.steps, data.runEdition, zone) : html``}
      <section class="section" aria-labelledby="latest"><h2 id="latest">Latest edition</h2>${data.latest ? html`<p><a href="/editions/${data.latest.id}">${data.latest.title}</a> · ${data.latest.period} · built ${when(data.latest.updated_at)}</p><p><a href="/editions">All editions</a></p>` : html`<p>No edition yet. Press the button above to make one.</p>`}</section>
      <section class="section" aria-labelledby="start"><h2 id="start">Getting started</h2>
      <p>Connect a model, then the sources you want (you don't need every one), then make an edition.</p><ol class="checklist">
      <li class="${modelsReady ? 'is-done' : 'is-todo'}">${mark(modelsReady)} ${session.isAdmin ? html`<a href="/settings/models">Connect a model</a>` : html`Connect a model`}: ${modelsReady ? 'Both models answer.' :
        session.isAdmin ? 'Set a language model and an embedding model under Settings → Models.' : 'The instance admin sets them under Settings → Models.'}<ul class="checklist">
        ${session.isAdmin ? modelLine('Language model', models.llm, models.llmUrl, health.llm) : html`<li>Language model: ${health.llm ? 'answering.' : 'not answering.'}</li>`}
        ${session.isAdmin ? modelLine('Embedding model', models.embedding, models.embeddingUrl, health.embedding) : html`<li>Embedding model: ${health.embedding ? 'answering.' : 'not answering.'}</li>`}
      </ul><p>Checked at most once a minute. Fetching works without models; enriching and building need both.</p></li>
      <li>Sources<ul class="checklist">
        ${item('Feeds', data.sources.some(s => s.kind === 'rss'), '/sources', packsPointer ? html`<a href="/sources#starter-packs">Choose a starter pack</a> or add a feed.` : 'Add a feed or import OPML.', 'Subscribed.')}
        ${item('Hacker News', data.sources.some(s => s.kind === 'hn'), '/sources#hacker-news', 'Subscribe on Sources & feeds.', 'Subscribed.')}
        ${item('Email newsletters', !!mailbox || forwarded, '/sources#newsletters', secrets ? 'Enter your mailbox details.' : 'Needs LF_SECRETS_KEY (see Secrets below).', 'Connected.')}
        ${item('Bluesky', connected('bluesky'), '/sources#social', secrets ? 'Connect with an app password.' : 'Needs LF_SECRETS_KEY (see Secrets below).', 'Connected.')}
        ${item('Mastodon', connected('mastodon'), '/sources#social', secrets ? 'Connect with an access token.' : 'Needs LF_SECRETS_KEY (see Secrets below).', 'Connected.')}
        ${item('Reddit extension', extension.some(t => t.last_used_at), '/devices', extension.length ? 'A device token exists but the extension has not used it yet.' : 'Add a device and paste its token into the extension.', 'Paired.')}
      </ul></li>
      ${item("Make yesterday's edition", !!data.latest, '#make', 'Not built yet. Use the button at the top of this page.', 'Built.')}
      <li class="${secrets ? 'is-done' : 'is-todo'}">${mark(secrets)} Secrets: ${secrets ? 'LF_SECRETS_KEY is set. Newsletters and social accounts can be connected.' : html`<code>LF_SECRETS_KEY</code> is not set, so newsletters, Bluesky and Mastodon are off. Run <code>pnpm lf secrets generate-key</code>, put the result in <code>LF_SECRETS_KEY</code> and restart the core.`}</li>
      <li class="is-done">${mark(true)} Database: up to date.</li>
      ${item('A feed reader', reader.some(t => t.last_used_at), '/feed-reader', reader.length ? 'A feed link exists but no reader has fetched it yet.' : 'Create a feed link to read editions in your feed reader.', 'Subscribed.')}
      </ol></section>
      <details class="disclosure"><summary>How this works</summary>
      <p>${readerSchedules ? html`Nothing runs on its own unless this workspace's schedule is on` : html`Nothing runs on its own unless the instance admin turns on this workspace's schedule (Settings → Schedule)`}: then the edition for yesterday is made every day at a set time, with the same steps as the button. Otherwise each step runs only when you press a button here.</p>
      <ul>
        <li><strong>${labels.hn}</strong> reads that day's Hacker News front page (a UTC day) with its comments. A day that is already complete is not fetched again.</li>
        <li><strong>${labels.feeds}</strong> checks your subscribed feeds. A feed is fetched at most every five minutes, and failing feeds back off.</li>
        <li><strong>${labels.social}</strong> saves posts from the feeds you enabled for connected accounts. Posts are never listed in the edition on their own; they become signals.</li>
        <li><strong>${labels.newsletters}</strong> reads new mail from the folder you connected and saves the newsletters.</li>
        <li><strong>${labels.enrich}</strong> fetches article text, writes summaries and makes embeddings with your models. On local models this often takes several minutes, and up to an hour on a busy day. Stories that can't be enriched (paywalls, blocked sites) are left out; the rest go ahead.</li>
        <li><strong>${labels.signals}</strong> matches the day's posts to stories, groups the rest into topics, and has your language model write how people you follow reacted, the topics and a short summary. If it fails, the edition is built without them.</li>
        <li><strong>${labels.build}</strong> ranks the day's stories and saves a finished edition you can read here or in a feed reader.</li>
      </ul>
      <p>If a fetch fails, the run says so and carries on. If enriching or building fails, the run stops. Stop ends a run after the current item.</p></details>`, session, active));
  });
  app.post('/runs', async c => {
    const session = c.get('session'), form = c.get('form'), day = formText(form, 'day'), step = formText(form, 'step');
    let run;
    try {
      validateDay(day);
      if (step && !STEPS.includes(step as StepName)) throw new Error('invalid step');
      run = await ctx.actions.requestRun(session, day, step ? [step as StepName] : STEPS, formText(form, 'refreshHn') === '1');
    } catch (error) {
      await ctx.auth.flash(session, {message: error instanceof QuotaError || error instanceof EmailNotVerifiedError || error instanceof BillingRunError ? error.message :
        ctx.actions.jobsEnabled() ? 'Could not start. Check the date and try again.' :
        `Could not start. ${text(jobsMessage(ctx.actions.jobsOff()))}`});
      return c.redirect('/today', 303);
    }
    if (run.existing) await ctx.auth.flash(session, {message: 'A run is already in progress. Here it is. Stop it first to start another.'});
    return c.redirect(`/today?run=${run.id}`, 303);
  });
  app.post('/runs/:id/stop', async c => {
    await ctx.actions.stopRun(c.get('session'), c.req.param('id'));
    await ctx.auth.flash(c.get('session'), {message: 'Stopping. The current item finishes first.'});
    return c.redirect(`/today?run=${encodeURIComponent(c.req.param('id'))}`, 303);
  });
}
