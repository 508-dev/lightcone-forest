import type { Hono } from 'hono';
import { sql } from 'kysely';
import { withUserScope } from '../../db/scope.ts';
import { loadEditionSettings } from '../../edition/settings.ts';
import { ACTIVE_STATUSES } from '../../pipeline/runs.ts';
import { QuotaError } from '../../quotas.ts';
import { DEFAULT_TIME } from '../../schedule.ts';
import type { Session } from '../../login-auth.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { callout, fieldError, html, invalid, join, notices, page, type Html } from './html.ts';
import { flowActions, flowComplete, flowHeader, stepIndex } from './onboarding-components.ts';
import { firstRunSteps } from './first-run-steps.ts';
import { yesterdayInZone } from './settings.ts';
import { UiForbidden } from './system-actions.ts';
import { jobsMessage } from './today.ts';

/**
 * Self-hosted first-run sequence (/start/*).
 * Built on onboarding-components.ts so hosted onboarding (#20) can reuse the same
 * visual parts with a different step list. Reuses existing Settings and Sources
 * actions rather than duplicating their forms.
 *
 * Non-admins (and hosted readers) never see the Models step or any model settings links.
 * No environment variable names or internal URLs appear anywhere in this sequence.
 */

interface StartWorkspaceData {
  zone: string;
  sourceKinds: string[];
  rssCount: number;
  hasHn: boolean;
  hasSocial: boolean;
  hasNewsletters: boolean;
  hasEdition: boolean;
  latestEditionId: string | null;
  hasActiveRun: boolean;
  hasSources: boolean;
  modelsReady: boolean;
  llmReady: boolean;
  llmSet: boolean;
  embeddingReady: boolean;
  embeddingSet: boolean;
  canSchedule: boolean;
  hosted: boolean;
  schedule: Awaited<ReturnType<UiContext['actions']['scheduleFor']>>;
  packs: Awaited<ReturnType<UiContext['actions']['listPacks']>>;
}

async function loadStartData(ctx: UiContext, session: Session): Promise<StartWorkspaceData> {
  const dbData = await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => ({
    settings: await loadEditionSettings(db, session.workspaceId),
    sources: (await sql<{ kind: string }>`select s.kind from source s join subscription sub on sub.source_id = s.id
      where sub.workspace_id = ${session.workspaceId} and sub.ended_at is null`.execute(db)).rows,
    latest: (await sql<{ id: string }>`select id from edition where workspace_id = ${session.workspaceId}
      order by period desc, updated_at desc limit 1`.execute(db)).rows[0],
    activeRun: (await sql<{ id: string }>`select id from pipeline_run where workspace_id = ${session.workspaceId}
      and status = any(${[...ACTIVE_STATUSES]}::text[]) limit 1`.execute(db)).rows[0],
  }));
  const [social, mailbox, forwarded, health, models, schedule, canSchedule, hosted, packs] = await Promise.all([
    ctx.actions.socialList(session),
    ctx.actions.mailboxInfo(session),
    ctx.actions.hasForwarding(session),
    ctx.actions.modelHealth(session),
    ctx.actions.modelConfig(session),
    ctx.actions.scheduleFor(session),
    ctx.actions.readerSchedulesEnabled(session),
    ctx.actions.isHosted(session),
    ctx.actions.listPacks(session),
  ]);
  const sourceKinds = dbData.sources.map(s => s.kind);
  const rssCount = sourceKinds.filter(k => k === 'rss').length;
  const hasHn = sourceKinds.includes('hn');
  const hasSocial = social.accounts.some(a => !a.disconnected_at);
  const hasNewsletters = Boolean(mailbox) || forwarded;
  const hasSources = rssCount > 0 || hasHn || hasSocial || hasNewsletters || sourceKinds.length > 0;
  const llmSet = Boolean(models.llm);
  const embeddingSet = Boolean(models.embedding);
  const llmReady = llmSet && health.llm;
  const embeddingReady = embeddingSet && health.embedding;
  return {
    zone: dbData.settings.timezone,
    sourceKinds,
    rssCount,
    hasHn,
    hasSocial,
    hasNewsletters,
    hasEdition: Boolean(dbData.latest),
    latestEditionId: dbData.latest?.id ?? null,
    hasActiveRun: Boolean(dbData.activeRun),
    hasSources,
    modelsReady: llmReady && embeddingReady,
    llmReady,
    llmSet,
    embeddingReady,
    embeddingSet,
    canSchedule,
    hosted,
    schedule,
    packs,
  };
}

function unverifiedNotice(session: Session): Html {
  if (session.emailVerified !== false) return html``;
  return html`<section class="notice notice--warn" id="verify-email" role="status" aria-labelledby="verify-email-h">
    <h2 id="verify-email-h">Verify your email address</h2>
    <p>Editions start once your email address is verified. Check your inbox for the link we sent, or ask for another one.</p>
    <form method="post" action="/verify/resend">${hiddenCsrf(session)}<button class="btn">Resend verification email</button></form>
  </section>`;
}

function modelStateBadge(set: boolean, ready: boolean): Html {
  if (ready) return html`<span class="badge badge--done">Answering</span>`;
  if (set) return html`<span class="badge badge--warn">Not answering</span>`;
  return html`<span class="badge badge--wait">Not set</span>`;
}

export function startRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/start', async c => {
    const session = c.get('session');
    const isAdmin = await ctx.actions.isAdmin(session);
    const data = await loadStartData(ctx, session);
    if (isAdmin && !data.modelsReady) return c.redirect('/start/models', 303);
    if (!data.hasSources) return c.redirect('/start/sources', 303);
    return c.redirect('/start/first-edition', 303);
  });

  app.get('/start/models', async c => {
    const session = c.get('session');
    if (!await ctx.actions.isAdmin(session)) throw new UiForbidden();
    const flash = await ctx.auth.takeFlash(session);
    const data = await loadStartData(ctx, session);
    const steps = firstRunSteps({
      isAdmin: true,
      canSchedule: data.canSchedule,
      modelsReady: data.modelsReady,
      hasSources: data.hasSources,
      scheduleSet: Boolean(data.schedule?.enabled),
      hasEdition: data.hasEdition,
    });
    const idx = stepIndex(steps, 'models');
    return c.html(page('Connect your models', html`
      <div class="flow">
        ${unverifiedNotice(session)}
        ${notices(flash)}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          lede: 'Lightcone Forest uses two models to build editions: a language model to summarize stories, and an embedding model to group related stories and learn your interests.',
        })}
        ${data.modelsReady
          ? flowComplete({
              heading: 'Both models are ready',
              body: 'Your language model and embedding model are configured and answering.',
            })
          : callout('info', html`<p>You can connect any OpenAI-compatible server, local or hosted, on the Models page. Fetching sources works without models, so you can also skip this for now and come back later.</p>`)}
        <section class="section" aria-labelledby="model-status-h">
          <h2 id="model-status-h">Current status</h2>
          <dl class="kv">
            <div><dt>Language model</dt><dd>${modelStateBadge(data.llmSet, data.llmReady)}</dd><dd><a href="/settings/models#chat">Configure</a></dd></div>
            <div><dt>Embedding model</dt><dd>${modelStateBadge(data.embeddingSet, data.embeddingReady)}</dd><dd><a href="/settings/models#embedding">Configure</a></dd></div>
          </dl>
        </section>
        ${data.modelsReady
          ? flowActions({
              primaryLabel: 'Continue to sources',
              primaryHref: '/start/sources',
              secondary: html`<a class="btn" href="/settings/models">Open model settings</a>`,
            })
          : flowActions({
              primaryLabel: 'Open model settings',
              primaryHref: '/settings/models',
              skipLabel: 'Skip for now',
              skipHref: '/start/sources',
            })}
      </div>`, session));
  });

  app.get('/start/sources', async c => {
    const session = c.get('session');
    const [flash, isAdmin, data] = await Promise.all([
      ctx.auth.takeFlash(session),
      ctx.actions.isAdmin(session),
      loadStartData(ctx, session),
    ]);
    const steps = firstRunSteps({
      isAdmin,
      canSchedule: data.canSchedule,
      modelsReady: data.modelsReady,
      hasSources: data.hasSources,
      scheduleSet: Boolean(data.schedule?.enabled),
      hasEdition: data.hasEdition,
    });
    const idx = stepIndex(steps, 'sources');
    const nextHref = isAdmin || data.canSchedule ? '/start/schedule' : '/start/first-edition';
    return c.html(page('Add your sources', html`
      <div class="flow">
        ${unverifiedNotice(session)}
        ${notices(flash)}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          lede: 'Choose what goes into your daily edition. Pick a few starter packs or Hacker News below, or bring your own feeds from Sources.',
        })}
        <form class="stack" method="post" action="/start/sources">
          ${hiddenCsrf(session)}
          <section class="section" id="quick-sources" aria-labelledby="quick-sources-h">
            <h2 id="quick-sources-h">Quick picks</h2>
            <p class="hint">Folders become sections in your edition. You can add, move or remove any source later.</p>
            <fieldset>
              <legend class="sr">Quick picks</legend>
              <div class="choices">
                <label class="choice" for="pick-hn">
                  <input id="pick-hn" type="checkbox" name="hn" value="1"${data.hasHn ? html` checked` : html``}>
                  <span class="choice__title">Hacker News front page</span>
                  <span class="choice__body">Each day’s front page, with discussions summarized and quotes checked against the thread.</span>
                  <span class="choice__meta">${data.hasHn ? 'Subscribed' : 'Daily · about 30 stories'}</span>
                </label>
                ${join(data.packs.map(pack => html`<label class="choice" for="pick-${pack.id}">
                  <input id="pick-${pack.id}" type="checkbox" name="pack_${pack.id}" value="1"${pack.added ? html` checked` : html``}>
                  <span class="choice__title">${pack.name}</span>
                  <span class="choice__body">${pack.description}</span>
                  <span class="choice__meta">${pack.feedCount} ${pack.feedCount === 1 ? 'feed' : 'feeds'}${pack.added ? ' · Added' : pack.presentCount > 0 ? ` · ${pack.presentCount} already followed` : ''}</span>
                </label>`))}
              </div>
            </fieldset>
          </section>
          ${flowActions({
            primaryLabel: 'Save and continue',
            skipLabel: 'Skip for now',
            skipHref: nextHref,
            backHref: isAdmin ? '/start/models' : undefined,
          })}
        </form>
        <section class="section" aria-labelledby="other-sources-h">
          <h2 id="other-sources-h">Or bring your own</h2>
          <div class="addon">
            <div>
              <h3>Feeds and OPML</h3>
              <p>Add any RSS or Atom feed address, or import an OPML file from another feed reader.</p>
              ${data.rssCount > 0 ? html`<p class="fine">${data.rssCount} ${data.rssCount === 1 ? 'feed' : 'feeds'} subscribed.</p>` : html``}
            </div>
            <a class="btn" href="/sources#add-feed">Add feeds</a>
          </div>
          <div class="addon">
            <div>
              <h3>Email newsletters</h3>
              <p>Forward newsletters to a private address or connect a mailbox folder. Newsletter stories stay private to you.</p>
              ${data.hasNewsletters ? html`<p class="fine"><span class="badge badge--done">Connected</span></p>` : html``}
            </div>
            <a class="btn" href="/sources#newsletters">${data.hasNewsletters ? 'Manage newsletters' : 'Add newsletters'}</a>
          </div>
          <div class="addon">
            <div>
              <h3>Bluesky and Mastodon</h3>
              <p>Optional read-only signals showing which stories people you follow are talking about.</p>
              ${data.hasSocial ? html`<p class="fine"><span class="badge badge--done">Connected</span></p>` : html``}
            </div>
            <a class="btn" href="/sources#social">${data.hasSocial ? 'Manage accounts' : 'Connect accounts'}</a>
          </div>
        </section>
      </div>`, session));
  });

  app.post('/start/sources', async c => {
    const session = c.get('session');
    const form = c.get('form');
    const [isAdmin, canSchedule, packs] = await Promise.all([
      ctx.actions.isAdmin(session),
      ctx.actions.readerSchedulesEnabled(session),
      ctx.actions.listPacks(session),
    ]);
    let addedCount = 0;
    const failedPacks: string[] = [];
    if (formText(form, 'hn') === '1') {
      await ctx.actions.subscribeHn(session);
      addedCount++;
    }
    for (const pack of packs) {
      if (formText(form, `pack_${pack.id}`) === '1' && !pack.added) {
        try {
          const result = await ctx.actions.addPack(session, pack.id);
          if (result.added > 0) addedCount++;
          if (result.skipped.length > 0) {
            const reason = result.skipped[0]!.reason.replace(/\.$/, '');
            failedPacks.push(
              result.added > 0
                ? `${pack.name} (${result.skipped.length} ${result.skipped.length === 1 ? 'feed' : 'feeds'} skipped: ${reason})`
                : `${pack.name} (${reason})`,
            );
          }
        } catch (error) {
          const reason = error instanceof QuotaError ? error.message.replace(/\.$/, '') : 'pack unavailable';
          failedPacks.push(`${pack.name} (${reason})`);
        }
      }
    }
    if (failedPacks.length > 0) {
      await ctx.auth.flash(session, {
        message: addedCount > 0 ? 'Some sources were saved.' : undefined,
        errors: { 'quick-sources': `Couldn’t add: ${failedPacks.join('; ')}.` },
      });
      return c.redirect('/start/sources', 303);
    }
    if (addedCount > 0) await ctx.auth.flash(session, { message: 'Sources saved.' });
    return c.redirect(isAdmin || canSchedule ? '/start/schedule' : '/start/first-edition', 303);
  });

  app.get('/start/schedule', async c => {
    const session = c.get('session');
    const [flash, isAdmin, data] = await Promise.all([
      ctx.auth.takeFlash(session),
      ctx.actions.isAdmin(session),
      loadStartData(ctx, session),
    ]);
    const editable = isAdmin || data.canSchedule;
    const steps = firstRunSteps({
      isAdmin,
      canSchedule: data.canSchedule || editable,
      modelsReady: data.modelsReady,
      hasSources: data.hasSources,
      scheduleSet: Boolean(data.schedule?.enabled),
      hasEdition: data.hasEdition,
    });
    const idx = stepIndex(steps, 'schedule');
    return c.html(page('Set your schedule', html`
      <div class="flow">
        ${unverifiedNotice(session)}
        ${notices(flash)}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          lede: 'One edition a day, built overnight and waiting in the morning. You can also leave the schedule off and make editions by hand whenever you like.',
        })}
        ${editable
          ? html`<form class="stack" method="post" action="/start/schedule">
              ${hiddenCsrf(session)}
              <label class="choice" for="start-enabled">
                <input id="start-enabled" name="enabled" type="checkbox" value="1"${data.schedule?.enabled ? html` checked` : html``}>
                <span class="choice__title">Make yesterday’s edition every day</span>
                <span class="choice__body">Runs automatically at the time below, in your workspace’s time zone (${data.zone}).</span>
              </label>
              <div class="field">
                <label for="start-time">Ready time (${data.zone})</label>
                <input id="start-time" name="time" type="time" required value="${data.schedule?.local_time ?? DEFAULT_TIME}" aria-describedby="start-time-hint" ${invalid('time', flash.errors)}>
                ${fieldError('time', flash.errors)}
                <p class="hint" id="start-time-hint">Your time zone is ${data.zone}. You can change your time zone, edition length and style anytime under <a href="/settings/edition">Edition settings</a>.</p>
              </div>
              ${flowActions({
                primaryLabel: 'Save and continue',
                skipLabel: 'Skip for now',
                skipHref: '/start/first-edition',
                backHref: '/start/sources',
              })}
            </form>`
          : html`${callout('info', html`<p>${data.schedule?.enabled
              ? `Your workspace’s daily schedule is on at ${data.schedule.local_time} (${data.zone}).`
              : 'No daily schedule is turned on for this workspace yet. You can still make an edition anytime from Today.'}</p>`)}
            ${flowActions({
              primaryLabel: 'Continue',
              primaryHref: '/start/first-edition',
              backHref: '/start/sources',
            })}`}
      </div>`, session));
  });

  app.post('/start/schedule', async c => {
    const session = c.get('session');
    const form = c.get('form');
    const [isAdmin, canSchedule] = await Promise.all([
      ctx.actions.isAdmin(session),
      ctx.actions.readerSchedulesEnabled(session),
    ]);
    if (!isAdmin && !canSchedule) return c.redirect('/start/first-edition', 303);
    const input = { enabled: formText(form, 'enabled') === '1', time: formText(form, 'time') };
    try {
      if (isAdmin) await ctx.actions.saveSchedule(session, session.workspaceId, input);
      else await ctx.actions.saveOwnSchedule(session, input);
      await ctx.auth.flash(session, { message: input.enabled ? `Schedule saved: every day at ${input.time}.` : 'Schedule saved: off.' });
    } catch (error) {
      if (!(error instanceof Error) || !/^Enter a time such as/.test(error.message)) throw error;
      await ctx.auth.flash(session, { errors: { time: error.message } });
      return c.redirect('/start/schedule', 303);
    }
    return c.redirect('/start/first-edition', 303);
  });

  app.get('/start/first-edition', async c => {
    const session = c.get('session');
    const [flash, isAdmin, data] = await Promise.all([
      ctx.auth.takeFlash(session),
      ctx.actions.isAdmin(session),
      loadStartData(ctx, session),
    ]);
    const steps = firstRunSteps({
      isAdmin,
      canSchedule: data.canSchedule,
      modelsReady: data.modelsReady,
      hasSources: data.hasSources,
      scheduleSet: Boolean(data.schedule?.enabled),
      hasEdition: data.hasEdition,
    });
    const idx = stepIndex(steps, 'first-edition');
    const yesterday = yesterdayInZone(data.zone, ctx.actions.now());
    const enabled = ctx.actions.jobsEnabled();
    const unverified = session.emailVerified === false;
    const disabled = !enabled || unverified;
    const backHref = isAdmin || data.canSchedule ? '/start/schedule' : '/start/sources';
    const needsModels = isAdmin && !data.modelsReady;
    const readyToBuild = data.hasSources && !needsModels;
    const sourceCount = data.rssCount + (data.hasHn ? 1 : 0) + (data.hasNewsletters ? 1 : 0) + (data.hasSocial ? 1 : 0);
    return c.html(page('Make your first edition', html`
      <div class="flow">
        ${unverifiedNotice(session)}
        ${notices(flash)}
        ${enabled ? html`` : callout('warn', html`<p>${jobsMessage(ctx.actions.jobsOff(), { isAdmin, hosted: data.hosted })}</p>`, 'status')}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          lede: 'Your first edition fetches your sources, summarizes new stories, and builds one calm daily page. The first run takes a little longer while stories are summarized for the first time.',
        })}
        ${data.hasEdition && data.latestEditionId
          ? flowComplete({
              heading: 'You’re all set',
              body: 'Your first edition is built and ready to read.',
              primaryLabel: 'Read the latest edition',
              primaryHref: `/editions/${data.latestEditionId}`,
              secondary: html`<a class="btn btn--text" href="/today">Go to Today</a>`,
            })
          : data.hasActiveRun
          ? flowComplete({
              heading: 'Your first edition is on its way',
              body: 'A build is running now. You can watch its progress on Today or come back when it finishes.',
              primaryLabel: 'Watch progress on Today',
              primaryHref: '/today',
            })
          : html`${readyToBuild
              ? flowComplete({
                  heading: 'Ready for your first edition',
                  body: 'Everything needed to build yesterday’s edition is in place.',
                })
              : callout('warn', html`<p>${needsModels
                  ? 'Connect your language and embedding models first so stories can be summarized.'
                  : 'Add at least one source before building your first edition.'}</p>`)}
            <section class="section" aria-labelledby="setup-summary-h">
              <h2 id="setup-summary-h">What’s ready</h2>
              <dl class="kv">
                ${isAdmin ? html`<div><dt>Models</dt><dd>${data.modelsReady ? html`<span class="badge badge--done">Answering</span>` : html`<span class="badge badge--warn">Needs setup</span>`}</dd><dd><a href="/start/models">${data.modelsReady ? 'Review' : 'Connect models'}</a></dd></div>` : html``}
                <div><dt>Sources</dt><dd>${data.hasSources ? html`<span class="badge badge--done">${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'} ready</span>` : html`<span class="badge badge--wait">None added yet</span>`}</dd><dd><a href="/start/sources">${data.hasSources ? 'Adjust' : 'Add sources'}</a></dd></div>
                <div><dt>Schedule</dt><dd>${data.schedule?.enabled ? html`<span class="badge badge--done">Daily at ${data.schedule.local_time} (${data.zone})</span>` : html`<span class="badge badge--skip">Manual</span>`}</dd><dd>${isAdmin || data.canSchedule ? html`<a href="/start/schedule">Change</a>` : html``}</dd></div>
              </dl>
            </section>
            ${readyToBuild
              ? html`<form method="post" action="/runs">
                  ${hiddenCsrf(session)}
                  <input type="hidden" name="day" value="${yesterday}">
                  ${flowActions({
                    primaryLabel: 'Make your first edition',
                    primaryDisabled: disabled,
                    skipLabel: 'Go to Today',
                    skipHref: '/today',
                    backHref,
                  })}
                </form>`
              : flowActions({
                  primaryLabel: needsModels ? 'Connect your models' : 'Add your sources',
                  primaryHref: needsModels ? '/start/models' : '/start/sources',
                  skipLabel: 'Go to Today',
                  skipHref: '/today',
                  backHref,
                })}`}
      </div>`, session));
  });
}
