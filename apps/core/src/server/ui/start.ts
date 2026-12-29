import type { Context, Hono } from 'hono';
import { sql } from 'kysely';
import { withUserScope } from '../../db/scope.ts';
import { loadEditionSettings, setSetting, validateSetting } from '../../edition/settings.ts';
import { IANA_TIMEZONES } from '../../edition/window.ts';
import { ACTIVE_STATUSES, STEPS, type Run, type Step } from '../../pipeline/runs.ts';
import { QuotaError } from '../../quotas.ts';
import { mastodonConnectError, mastodonTokenRefused } from '../../social/http.ts';
import { DEFAULT_TIME } from '../../schedule.ts';
import type { Session } from '../../login-auth.ts';
import { EmailNotVerifiedError } from '../../signup/verification.ts';
import { BillingRunError } from '../../billing/state.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { billingBlocksRuns, renderBillingNotice } from './billing-notice.ts';
import { callout, escape, fieldError, html, invalid, join, notices, page, raw, type Html } from './html.ts';
import { flowActions, flowComplete, flowHeader, stepIndex } from './onboarding-components.ts';
import { firstRunSteps } from './first-run-steps.ts';
import { hostedOnboardingSteps } from './hosted-onboarding-steps.ts';
import { AddressLimiter, clientAddress } from './protection.ts';
import { yesterdayInZone } from './settings.ts';
import { UiForbidden, UiNotFound } from './system-actions.ts';
import { jobsMessage, renderEmptyBuildHero, runSection } from './today.ts';
import { formatDayLong } from './time.ts';
import { verifyBanner } from './verify-banner.ts';

/**
 * Guided first-run (/start/*) for both self-hosted installs (#14) and hosted onboarding (#20).
 * Both paths share onboarding-components.ts with separate step lists:
 *   - Self-hosted readers and hosted instance admins keep #14's sequence unchanged.
 *   - Hosted non-admin readers (quotas on) walk Sources → Time zone → Extras (optional) → First edition.
 *
 * Hosted readers never see model settings, model names, environment variable names, or internal URLs
 * anywhere in this sequence.
 */

const EXTRAS_DONE_KEY = 'onboarding.extras_done';
const TIMEZONES = [...IANA_TIMEZONES];

interface LatestEditionRow {
  id: string;
  title: string;
  period: string;
  html: string;
  trace: unknown;
  updated_at: Date;
}

interface StartWorkspaceData {
  zone: string;
  timezoneSet: boolean;
  extrasDone: boolean;
  sourceKinds: string[];
  rssCount: number;
  hasHn: boolean;
  hasSocial: boolean;
  socialAccounts: Awaited<ReturnType<UiContext['actions']['socialList']>>['accounts'];
  hasNewsletters: boolean;
  hasDevice: boolean;
  hasEdition: boolean;
  latestEditionId: string | null;
  hasActiveRun: boolean;
  activeRun: Run | null;
  activeSteps: Step[];
  hasSources: boolean;
  modelsReady: boolean;
  llmReady: boolean;
  llmSet: boolean;
  embeddingReady: boolean;
  embeddingSet: boolean;
  canSchedule: boolean;
  hosted: boolean;
  quotasOn: boolean;
  schedule: Awaited<ReturnType<UiContext['actions']['scheduleFor']>>;
  packs: Awaited<ReturnType<UiContext['actions']['listPacks']>>;
  forwarding: Awaited<ReturnType<UiContext['actions']['forwardingView']>>;
}

async function loadStartData(ctx: UiContext, session: Session): Promise<StartWorkspaceData> {
  const dbData = await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
    const activeRun = (await sql<Run>`select * from pipeline_run where workspace_id = ${session.workspaceId}
      and status = any(${[...ACTIVE_STATUSES]}::text[]) order by created_at desc limit 1`.execute(db)).rows[0] ?? null;
    return {
      settings: await loadEditionSettings(db, session.workspaceId),
      settingKeys: (await sql<{ key: string }>`select key from workspace_setting
        where workspace_id = ${session.workspaceId} and key in ('edition.timezone', ${EXTRAS_DONE_KEY})`.execute(db)).rows.map(r => r.key),
      sources: (await sql<{ kind: string }>`select s.kind from source s join subscription sub on sub.source_id = s.id
        where sub.workspace_id = ${session.workspaceId} and sub.ended_at is null`.execute(db)).rows,
      latest: (await sql<{ id: string }>`select id from edition where workspace_id = ${session.workspaceId}
        order by period desc, updated_at desc limit 1`.execute(db)).rows[0],
      activeRun,
      activeSteps: activeRun
        ? (await sql<Step>`select * from pipeline_step where run_id = ${activeRun.id} order by position`.execute(db)).rows
        : [],
      hasDevice: (await sql<{ ok: boolean }>`select exists (select 1 from api_token
        where workspace_id = ${session.workspaceId} and user_id = ${session.userId}
          and revoked_at is null and 'ingest' = any(scopes)) as ok`.execute(db)).rows[0]?.ok === true,
    };
  });
  const [social, mailbox, forwarded, schedule, canSchedule, hosted, quotasOn, packs, forwarding, isAdmin] = await Promise.all([
    ctx.actions.socialList(session),
    ctx.actions.mailboxInfo(session),
    ctx.actions.hasForwarding(session),
    ctx.actions.scheduleFor(session),
    ctx.actions.readerSchedulesEnabled(session),
    ctx.actions.isHosted(session),
    ctx.actions.quotasOn(session),
    ctx.actions.listPacks(session),
    ctx.actions.forwardingView(session),
    ctx.actions.isAdmin(session),
  ]);
  // Hosted readers never use model settings, so skip the model probe and config on every onboarding step.
  const [health, models] = !isAdmin && quotasOn
    ? [{ llm: false, embedding: false }, { llm: '', embedding: '', llmUrl: '', embeddingUrl: '' }]
    : await Promise.all([ctx.actions.modelHealth(session), ctx.actions.modelConfig(session)]);
  const sourceKinds = dbData.sources.map(s => s.kind);
  const rssCount = sourceKinds.filter(k => k === 'rss').length;
  const hasHn = sourceKinds.includes('hn');
  const activeSocial = social.accounts.filter(a => !a.disconnected_at);
  const hasSocial = activeSocial.length > 0;
  const hasNewsletters = Boolean(mailbox) || forwarded;
  const hasSources = rssCount > 0 || hasHn || hasSocial || hasNewsletters || sourceKinds.length > 0;
  const llmSet = Boolean(models.llm);
  const embeddingSet = Boolean(models.embedding);
  const llmReady = llmSet && health.llm;
  const embeddingReady = embeddingSet && health.embedding;
  return {
    zone: dbData.settings.timezone,
    timezoneSet: dbData.settingKeys.includes('edition.timezone'),
    extrasDone: dbData.settingKeys.includes(EXTRAS_DONE_KEY),
    sourceKinds,
    rssCount,
    hasHn,
    hasSocial,
    socialAccounts: activeSocial,
    hasNewsletters,
    hasDevice: dbData.hasDevice,
    hasEdition: Boolean(dbData.latest),
    latestEditionId: dbData.latest?.id ?? null,
    hasActiveRun: Boolean(dbData.activeRun),
    activeRun: dbData.activeRun,
    activeSteps: dbData.activeSteps,
    hasSources,
    modelsReady: llmReady && embeddingReady,
    llmReady,
    llmSet,
    embeddingReady,
    embeddingSet,
    canSchedule,
    hosted,
    quotasOn,
    schedule,
    packs,
    forwarding,
  };
}

function isHostedReader(isAdmin: boolean, data: Pick<StartWorkspaceData, 'quotasOn'>): boolean {
  return !isAdmin && data.quotasOn;
}

/** Next incomplete step for hosted onboarding re-entry (/start). */
export function nextHostedStep(data: Pick<StartWorkspaceData, 'hasSources' | 'timezoneSet' | 'extrasDone' | 'hasActiveRun' | 'hasEdition'>): string {
  if (!data.hasSources) return '/start/sources';
  if (!data.timezoneSet) return '/start/timezone';
  if (!data.extrasDone && !data.hasActiveRun && !data.hasEdition) return '/start/extras';
  return '/start/first-edition';
}

function billingBlockSentence(state: string | undefined): string {
  if (state === 'paused') return 'Your subscription has lapsed, so new editions are paused until you update payment.';
  if (state === 'deletion_warning' || state === 'deletion_due') return 'This workspace is scheduled for deletion unless payment resumes, so update payment to make new editions.';
  return 'This workspace has no active subscription yet, so your first edition can’t start until you subscribe.';
}

function billingBlockActionLabel(state: string | undefined): string {
  return state === 'paused' || state === 'deletion_warning' || state === 'deletion_due'
    ? 'Update payment'
    : 'Subscribe';
}

function modelStateBadge(set: boolean, ready: boolean): Html {
  if (ready) return html`<span class="badge badge--done">Answering</span>`;
  if (set) return html`<span class="badge badge--warn">Not reachable</span>`;
  return html`<span class="badge badge--wait">Not set</span>`;
}

function sourceCountOf(data: Pick<StartWorkspaceData, 'rssCount' | 'hasHn' | 'hasNewsletters' | 'hasSocial'>): number {
  return data.rssCount + (data.hasHn ? 1 : 0) + (data.hasNewsletters ? 1 : 0) + (data.hasSocial ? 1 : 0);
}

const textOnly = (value: Html) => value.value.replace(/<[^>]+>/g, '');

export function startRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const fetchLimiter = new AddressLimiter();
  const socialLimiter = new AddressLimiter();
  const allowFetch = (c: Context<UiEnv>) =>
    fetchLimiter.allow(`user:${c.get('session').userId}`) && fetchLimiter.allow(`address:${clientAddress(c)}`);
  const allowSocial = (c: Context<UiEnv>) =>
    socialLimiter.allow(`user:${c.get('session').userId}`) && socialLimiter.allow(`address:${clientAddress(c)}`);

  app.get('/start', async c => {
    const session = c.get('session');
    const [isAdmin, data] = await Promise.all([ctx.actions.isAdmin(session), loadStartData(ctx, session)]);
    if (isHostedReader(isAdmin, data)) {
      if (session.emailVerified === false) return c.redirect('/today', 303);
      return c.redirect(nextHostedStep(data), 303);
    }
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
        ${verifyBanner(session)}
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

    if (isHostedReader(isAdmin, data)) {
      if (session.emailVerified === false) return c.redirect('/today', 303);
      const steps = hostedOnboardingSteps({
        hasSources: data.hasSources,
        timezoneSet: data.timezoneSet,
        extrasDone: data.extrasDone,
        hasEdition: data.hasEdition,
      });
      const idx = stepIndex(steps, 'sources');
      const count = sourceCountOf(data);
      const visiblePacks = data.packs.slice(0, 3);
      const morePacks = data.packs.slice(3);
      const selectedPackCount = (data.hasHn ? 1 : 0) + data.packs.filter(pack => pack.added).length;
      const selectedPackLabel = selectedPackCount === 0
        ? 'No packs selected yet'
        : `${selectedPackCount} ${selectedPackCount === 1 ? 'pack' : 'packs'} selected`;
      const openMorePacks = morePacks.some(pack => pack.added) || Boolean(flash.errors?.['quick-sources']);
      const packChoice = (pack: (typeof data.packs)[number]) => html`<label class="choice" for="pick-${pack.id}">
        <input id="pick-${pack.id}" type="checkbox" name="pack_${pack.id}" value="1" data-source-choice${pack.added ? html` checked disabled` : html``}>
        <span class="choice__title">${pack.name}</span>
        <span class="choice__body">${pack.description}</span>
        <span class="choice__meta">${pack.feedCount} ${pack.feedCount === 1 ? 'feed' : 'feeds'}${pack.added ? ' · Added' : pack.presentCount > 0 ? ` · ${pack.presentCount} already followed` : ''}</span>
      </label>`;
      return c.html(page('Choose your sources', html`
        <div class="flow">
          ${notices(flash)}
          ${flowHeader({
            stepNumber: idx + 1,
            totalSteps: steps.length,
            steps,
            currentIndex: idx,
            navLabel: 'Onboarding progress',
            lede: 'Pick one or more starter packs, import an OPML file, or add a feed address. Choose at least one source to continue — you can change everything later.',
          })}
          ${data.hasSources
            ? callout('ok', html`<p>You already have ${count} ${count === 1 ? 'source' : 'sources'} ready. Add more below or continue to the next step.</p>`)
            : html``}
          <form class="stack" method="post" action="/start/sources" enctype="multipart/form-data">
            ${hiddenCsrf(session)}
            <section class="section" id="quick-sources" aria-labelledby="quick-sources-h">
              <h2 id="quick-sources-h">Starter packs</h2>
              <p class="small muted">Pick as many as you like. Folders become sections of your daily edition.</p>
              <fieldset>
                <legend class="sr">Starter packs</legend>
                <div class="choices">
                  <label class="choice" for="pick-hn">
                    <input id="pick-hn" type="checkbox" name="hn" value="1" data-source-choice${data.hasHn ? html` checked disabled` : html``}>
                    <span class="choice__title">Hacker News front page</span>
                    <span class="choice__body">Each day’s front page, with discussions summarized and quotes checked against the thread.</span>
                    <span class="choice__meta">${data.hasHn ? 'Subscribed' : 'Daily · about 30 stories'}</span>
                  </label>
                  ${join(visiblePacks.map(packChoice))}
                </div>
                ${morePacks.length
                  ? html`<details class="disclosure"${openMorePacks ? html` open` : html``}>
                      <summary>More packs (${morePacks.length})</summary>
                      <div class="choices">${join(morePacks.map(packChoice))}</div>
                    </details>`
                  : html``}
              </fieldset>
            </section>
            <section class="section" id="bring-your-own" aria-labelledby="bring-your-own-h">
              <h2 id="bring-your-own-h">Or bring your own</h2>
              <div class="field">
                <label for="opml">OPML file</label>
                <input id="opml" name="opml" type="file" accept=".opml,.xml,text/xml,application/xml" ${invalid('opml', flash.errors, 'opml-hint')}>
                ${fieldError('opml', flash.errors)}
                <p class="hint" id="opml-hint">Import the OPML file exported from another feed reader (up to 1 MB).</p>
              </div>
              <div class="field">
                <label for="feed">Feed or website URL</label>
                <input id="feed" name="feed" type="url" inputmode="url" maxlength="4096" placeholder="https://example.org/feed.xml" value="${flash.values?.feed ?? ''}" ${invalid('feed', flash.errors, 'feed-hint')}>
                ${fieldError('feed', flash.errors)}
                <p class="hint" id="feed-hint">Paste any public RSS, Atom, JSON Feed, or website address.</p>
              </div>
            </section>
            <p class="small muted" id="source-count" data-source-count>${selectedPackLabel}</p>
            ${flowActions({
              primaryLabel: 'Save and continue',
            })}
          </form>
        </div>`, session));
    }

    // Self-hosted first-run sequence (#14) — unchanged.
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
        ${verifyBanner(session)}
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
            <p class="small muted">Folders become sections in your edition. You can add, move, or remove any source later.</p>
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
              <h3>Newsletters</h3>
              <p>Forward newsletters to a private address or connect a mailbox folder. Newsletter stories stay private to you.</p>
              ${data.hasNewsletters ? html`<p class="fine"><span class="badge badge--done">Connected</span></p>` : html``}
            </div>
            <a class="btn" href="/sources/newsletters">${data.hasNewsletters ? 'Manage newsletters' : 'Add newsletters'}</a>
          </div>
          <div class="addon">
            <div>
              <h3>Bluesky and Mastodon</h3>
              <p>Optional read-only signals showing which stories people you follow are talking about.</p>
              ${data.hasSocial ? html`<p class="fine"><span class="badge badge--done">Connected</span></p>` : html``}
            </div>
            <a class="btn" href="/sources/social">${data.hasSocial ? 'Manage accounts' : 'Connect accounts'}</a>
          </div>
        </section>
      </div>`, session));
  });

  app.post('/start/sources', async c => {
    const session = c.get('session');
    const form = c.get('form');
    const [isAdmin, canSchedule, quotasOn, packs] = await Promise.all([
      ctx.actions.isAdmin(session),
      ctx.actions.readerSchedulesEnabled(session),
      ctx.actions.quotasOn(session),
      ctx.actions.listPacks(session),
    ]);
    const hostedReader = !isAdmin && quotasOn;
    if (hostedReader && session.emailVerified === false) return c.redirect('/today', 303);

    let addedCount = 0;
    const failedPacks: string[] = [];
    const errors: Record<string, string> = {};
    const feedUrl = formText(form, 'feed').trim();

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
      errors['quick-sources'] = `Couldn’t add: ${failedPacks.join('; ')}.`;
    }

    if (hostedReader) {
      const opmlFile = form.opml;
      if (opmlFile instanceof File && opmlFile.size > 0) {
        if (opmlFile.size > 1024 * 1024) {
          errors.opml = 'Choose an OPML file no larger than 1 MB.';
        } else {
          try {
            const results = await ctx.actions.import(session, await opmlFile.text());
            const added = results.filter(result => result.status.startsWith('New subscription')).length;
            const failures = results.filter(result => /^(Failed|Skipped):/.test(result.status));
            addedCount += added;
            if (results.length === 0) errors.opml = 'No feeds were found in that OPML file.';
            else if (failures.length > 0) {
              errors.opml = failures.slice(0, 3).map(result => `${result.title}: ${result.status}`).join('; ')
                + (failures.length > 3 ? ` (and ${failures.length - 3} more)` : '');
            } else if (added === 0) {
              errors.opml = 'Those feeds are already followed.';
            }
          } catch (error) {
            errors.opml = error instanceof QuotaError
              ? error.message
              : 'This is not a valid OPML file. Check its XML and try again.';
          }
        }
      }
      if (feedUrl) {
        if (!allowFetch(c)) {
          errors.feed = 'Too many feed checks in the last minute. Try again in a moment.';
        } else {
          try {
            const choices = await ctx.actions.discover(feedUrl);
            const first = choices[0];
            if (!first) {
              errors.feed = 'Could not find a feed at that address. Use a public HTTP(S) feed or website URL.';
            } else {
              await ctx.actions.add(session, first.url, { title: first.title });
              addedCount++;
            }
          } catch (error) {
            errors.feed = error instanceof QuotaError
              ? error.message
              : 'Could not find a feed at that address. Use a public HTTP(S) feed or website URL.';
          }
        }
      }
    }

    if (Object.keys(errors).length > 0) {
      await ctx.auth.flash(session, {
        message: addedCount > 0 ? 'Some sources were saved.' : undefined,
        errors,
        ...(feedUrl ? { values: { feed: feedUrl.slice(0, 4096) } } : {}),
      });
      return c.redirect('/start/sources', 303);
    }

    if (hostedReader) {
      const after = await loadStartData(ctx, session);
      if (!after.hasSources) {
        await ctx.auth.flash(session, {
          errors: { 'quick-sources': 'Choose at least one starter pack, import an OPML file, or add a feed address to continue.' },
        });
        return c.redirect('/start/sources', 303);
      }
      if (addedCount > 0) await ctx.auth.flash(session, { message: 'Sources saved.' });
      return c.redirect('/start/timezone', 303);
    }

    if (addedCount > 0) await ctx.auth.flash(session, { message: 'Sources saved.' });
    return c.redirect(isAdmin || canSchedule ? '/start/schedule' : '/start/first-edition', 303);
  });

  app.get('/start/timezone', async c => {
    const session = c.get('session');
    const [flash, isAdmin, data] = await Promise.all([
      ctx.auth.takeFlash(session),
      ctx.actions.isAdmin(session),
      loadStartData(ctx, session),
    ]);
    if (!isHostedReader(isAdmin, data)) return c.redirect('/start', 303);
    if (session.emailVerified === false) return c.redirect('/today', 303);
    const steps = hostedOnboardingSteps({
      hasSources: data.hasSources,
      timezoneSet: data.timezoneSet,
      extrasDone: data.extrasDone,
      hasEdition: data.hasEdition,
    });
    const idx = stepIndex(steps, 'timezone');
    const selected = flash.values?.timezone ?? data.zone;
    const zones = TIMEZONES.includes(selected) ? TIMEZONES : [...TIMEZONES, selected].sort();
    const detectBrowser = !data.timezoneSet && !flash.values?.timezone;
    return c.html(page('Your time zone', html`
      <div class="flow">
        ${notices(flash)}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          navLabel: 'Onboarding progress',
          lede: 'Your time zone sets which day’s stories belong in each edition and when your daily schedule runs.',
        })}
        <form class="stack" method="post" action="/start/timezone">
          ${hiddenCsrf(session)}
          <div class="field">
            <label for="timezone">Time zone</label>
            <select id="timezone" name="timezone"${detectBrowser ? html` data-local-timezone` : html``} ${invalid('timezone', flash.errors, 'timezone-hint')}>
              ${join(zones.map(z => html`<option value="${z}"${z === selected ? html` selected` : html``}>${z}</option>`))}
            </select>
            ${fieldError('timezone', flash.errors)}
            <p class="hint" id="timezone-hint">Your time zone sets each edition’s day${data.canSchedule ? ` and schedules your daily edition for ${DEFAULT_TIME} local time (adjustable anytime under Settings → Delivery)` : ''}. We use your browser’s time zone if we can. Otherwise pick one.</p>
          </div>
          ${flowActions({
            primaryLabel: 'Save and continue',
            backHref: '/start/sources',
          })}
        </form>
      </div>`, session));
  });

  app.post('/start/timezone', async c => {
    const session = c.get('session');
    const [isAdmin, data] = await Promise.all([ctx.actions.isAdmin(session), loadStartData(ctx, session)]);
    if (!isHostedReader(isAdmin, data)) return c.redirect('/start', 303);
    if (session.emailVerified === false) return c.redirect('/today', 303);
    const rawZone = formText(c.get('form'), 'timezone');
    if (/[\u0000-\u001f\u007f]/.test(rawZone)) {
      return c.html(page('Time zone', html`<div class="flow"><p>Choose a time zone from the list.</p><p><a href="/start/timezone">Back to time zone</a></p></div>`, session), 400);
    }
    const zone = rawZone.trim();
    const checked = validateSetting('edition.timezone', zone);
    if (!checked.ok) {
      await ctx.auth.flash(session, {
        errors: { timezone: 'Choose a time zone from the list.' },
        values: { timezone: zone.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64) },
      });
      return c.redirect('/start/timezone', 303);
    }
    const validZone = String(checked.value);
    await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
      const old = data.zone;
      await setSetting(db, session.workspaceId, 'edition.timezone', validZone);
      if (old !== validZone) {
        await sql`insert into setting_change(workspace_id, user_id, key, old_value, new_value)
          values (${session.workspaceId}, ${session.userId}, 'edition.timezone', ${JSON.stringify(old)}::jsonb, ${JSON.stringify(validZone)}::jsonb)`.execute(db);
      }
    });
    await ctx.actions.ensureOnboardingSchedule(session, validZone);
    await ctx.auth.flash(session, { message: `Time zone saved (${validZone}).`, section: 'time-zone' });
    return c.redirect('/start/extras', 303);
  });

  app.get('/start/extras', async c => {
    const session = c.get('session');
    const [flash, isAdmin, data] = await Promise.all([
      ctx.auth.takeFlash(session),
      ctx.actions.isAdmin(session),
      loadStartData(ctx, session),
    ]);
    if (!isHostedReader(isAdmin, data)) return c.redirect('/start', 303);
    if (session.emailVerified === false) return c.redirect('/today', 303);
    const steps = hostedOnboardingSteps({
      hasSources: data.hasSources,
      timezoneSet: data.timezoneSet,
      extrasDone: data.extrasDone,
      hasEdition: data.hasEdition,
    });
    const idx = stepIndex(steps, 'extras');
    const socialAvailable = ctx.actions.socialAvailable();
    const socialErrors = Boolean(flash.errors?.['onboarding-bsky-handle'] || flash.errors?.['onboarding-masto-server']);
    const openSocial = socialErrors || flash.section === 'extra-social';
    const openForwarding = flash.section === 'extra-newsletters';

    return c.html(page('Optional extras', html`
      <div class="flow">
        ${notices(flash, 'time-zone')}${notices(flash)}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          navLabel: 'Onboarding progress',
          lede: 'Everything here is optional. An edition works from feeds alone, and you can connect or remove any of these later under Sources.',
        })}
        <div class="flow-extras">
          <details class="disclosure today-fold" id="extra-social"${openSocial ? html` open` : html``}>
            <summary><span class="today-fold__heading"><span class="today-fold__title">Bluesky and Mastodon</span><span class="today-fold__reason">See what people you follow discuss.</span></span> <span class="today-fold__meta">${data.hasSocial ? html`<span class="badge badge--done">Connected</span>` : html`<span class="tag tag--muted">Optional</span>`}</span></summary>
            <div class="today-fold__body">
              ${notices(flash, 'extra-social')}
              <p>Posts from people you follow are never listed on their own. They only tell your edition which stories people you follow shared, and what they said. Followers-only and content-warned posts are counted, never quoted.</p>
              ${data.socialAccounts.length
                ? html`<p class="small muted">Connected: ${data.socialAccounts.map(a => `${a.network === 'bluesky' ? 'Bluesky' : 'Mastodon'} @${a.handle}`).join(', ')}.</p>`
                : html``}
              ${socialAvailable
                ? html`<div class="flow-extra-forms">
                    <form class="stack" method="post" action="/start/extras/social/bluesky">
                      ${hiddenCsrf(session)}
                      <fieldset class="stack">
                        <legend>Connect Bluesky</legend>
                        <div class="field">
                          <label for="onboarding-bsky-handle">Bluesky handle</label>
                          <input id="onboarding-bsky-handle" name="identity" required maxlength="253" placeholder="alice.example.test" autocomplete="off" ${invalid('onboarding-bsky-handle', flash.errors, 'onboarding-bsky-hint')}>
                          ${fieldError('onboarding-bsky-handle', flash.errors)}
                          <p class="hint" id="onboarding-bsky-hint">Read-only. Create an app password in Bluesky Settings without direct-message access.</p>
                        </div>
                        <div class="field">
                          <label for="onboarding-bsky-password">App password</label>
                          <input id="onboarding-bsky-password" type="password" name="secret" required maxlength="1024" autocomplete="new-password">
                        </div>
                        <div class="actions"><button class="btn">Connect Bluesky</button></div>
                      </fieldset>
                    </form>
                    <form class="stack" method="post" action="/start/extras/social/mastodon">
                      ${hiddenCsrf(session)}
                      <fieldset class="stack">
                        <legend>Connect Mastodon</legend>
                        <div class="field">
                          <label for="onboarding-masto-server">Your Mastodon server</label>
                          <input id="onboarding-masto-server" type="text" inputmode="url" autocomplete="off" spellcheck="false" name="identity" required maxlength="4096" placeholder="mastodon.social" ${invalid('onboarding-masto-server', flash.errors, ['onboarding-masto-hint', 'onboarding-masto-scopes'])}>
                          ${fieldError('onboarding-masto-server', flash.errors)}
                          <p class="hint" id="onboarding-masto-hint">The part after the second @ in your handle, for example mastodon.social for @alice@mastodon.social.</p>
                          <p class="hint" id="onboarding-masto-scopes">Read-only. Create an app with only read:statuses, read:lists, and read:accounts scopes.</p>
                        </div>
                        <div class="field">
                          <label for="onboarding-masto-token">Access token</label>
                          <input id="onboarding-masto-token" type="password" name="secret" required maxlength="4096" autocomplete="new-password" ${invalid('onboarding-masto-token', flash.errors)}>
                          ${fieldError('onboarding-masto-token', flash.errors)}
                        </div>
                        <div class="actions"><button class="btn">Connect Mastodon</button></div>
                      </fieldset>
                    </form>
                  </div>`
                : html`<p class="small muted">Social account connections aren’t available on this instance right now.</p>`}
            </div>
          </details>
          ${data.forwarding !== null
            ? html`<details class="disclosure today-fold" id="extra-newsletters"${openForwarding ? html` open` : html``}>
                <summary><span class="today-fold__heading"><span class="today-fold__title">Newsletter forwarding address</span><span class="today-fold__reason">Send newsletters to a private address.</span></span> <span class="today-fold__meta">${data.forwarding.address ? html`<span class="badge badge--done">Ready</span>` : html`<span class="tag tag--muted">Optional</span>`}</span></summary>
                <div class="today-fold__body">
                  ${notices(flash, 'extra-newsletters')}
                  <p>Forward newsletters to a private address — no mailbox password needed. Set up a filter in your own mail, and newsletter stories stay private to you.</p>
                  ${data.forwarding.address === null
                    ? html`<form method="post" action="/start/extras/forwarding">${hiddenCsrf(session)}<div class="actions"><button class="btn">Create a forwarding address</button></div></form>`
                    : html`<dl class="kv forwarding-address"><div><dt>Your forwarding address</dt><dd><code id="onboarding-forwarding-address">${raw(escape(data.forwarding.address).replace(/(@)/g, '$1<wbr>'))}</code> <button class="btn btn--text btn--sm" type="button" data-copy="#onboarding-forwarding-address" data-copy-announce="Forwarding address copied." aria-label="Copy forwarding address" hidden>Copy</button></dd></div></dl>
                        <p class="small muted">Keep this address private. <a href="/sources/newsletters#forwarding-help">How to set up forwarding in your mail</a>.</p>`}
                </div>
              </details>`
            : html``}
          <details class="disclosure today-fold" id="extra-reddit">
            <summary><span class="today-fold__heading"><span class="today-fold__title">Reddit, in Firefox</span><span class="today-fold__reason">Add the Reddit posts you scroll past.</span></span> <span class="today-fold__meta">${data.hasDevice ? html`<span class="badge badge--done">Token ready</span>` : html`<span class="tag tag--muted">Optional</span>`}</span></summary>
            <div class="today-fold__body">
              <p>A small Firefox add-on sends only the Reddit posts and comments you actually see on screen, without usernames, and only to your account. You can pause it anytime from the toolbar.</p>
              <div class="actions"><a class="btn" href="/account/devices#add-device">Set up a device token</a></div>
            </div>
          </details>
        </div>
        <form method="post" action="/start/extras">
          ${hiddenCsrf(session)}
          ${flowActions({
            primaryLabel: 'Continue to your first edition',
            secondary: html`<button class="btn btn--text" type="submit" name="skip" value="1">Skip for now</button>`,
            backHref: '/start/timezone',
          })}
        </form>
      </div>`, session));
  });

  app.post('/start/extras', async c => {
    const session = c.get('session');
    const [isAdmin, quotasOn] = await Promise.all([ctx.actions.isAdmin(session), ctx.actions.quotasOn(session)]);
    if (isAdmin || !quotasOn) return c.redirect('/start', 303);
    if (session.emailVerified === false) return c.redirect('/today', 303);
    await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
      await sql`insert into workspace_setting (workspace_id, key, value)
        values (${session.workspaceId}, ${EXTRAS_DONE_KEY}, 'true'::jsonb)
        on conflict (workspace_id, key) do update set value = excluded.value, updated_at = now()`.execute(db);
    });
    return c.redirect('/start/first-edition', 303);
  });

  app.post('/start/extras/forwarding', async c => {
    const session = c.get('session');
    const [isAdmin, quotasOn] = await Promise.all([ctx.actions.isAdmin(session), ctx.actions.quotasOn(session)]);
    if (isAdmin || !quotasOn) return c.redirect('/start', 303);
    if (session.emailVerified === false) return c.redirect('/today', 303);
    const created = await ctx.actions.createForwarding(session);
    await ctx.auth.flash(session, {
      message: created
        ? 'Forwarding address created. Set up a filter in your mail whenever you’re ready.'
        : 'Forwarding is not set up on this instance.',
      section: 'extra-newsletters',
    });
    return c.redirect('/start/extras#extra-newsletters', 303);
  });

  app.post('/start/extras/social/:network', async c => {
    const session = c.get('session');
    const [isAdmin, quotasOn] = await Promise.all([ctx.actions.isAdmin(session), ctx.actions.quotasOn(session)]);
    if (isAdmin || !quotasOn) return c.redirect('/start', 303);
    if (session.emailVerified === false) return c.redirect('/today', 303);
    const network = c.req.param('network');
    if (network !== 'bluesky' && network !== 'mastodon') throw new UiNotFound();
    if (!allowSocial(c)) {
      c.header('Retry-After', '60');
      return c.html(page('Too many requests', html`<p>Try again in a minute.</p>`, session), 429);
    }
    const form = c.get('form');
    const field = network === 'bluesky' ? 'onboarding-bsky-handle' : 'onboarding-masto-server';
    try {
      await ctx.actions.socialConnect(session, network, formText(form, 'identity'), formText(form, 'secret'));
      await ctx.auth.flash(session, {
        message: `${network === 'bluesky' ? 'Bluesky' : 'Mastodon'} connected.`,
        section: 'extra-social',
      });
    } catch (error) {
      if (error instanceof QuotaError) {
        await ctx.auth.flash(session, { message: error.message, section: 'extra-social' });
      } else {
        await ctx.auth.flash(session, {
          errors: {
            [network === 'mastodon' && mastodonTokenRefused(error) ? 'onboarding-masto-token' : field]: ctx.actions.socialAvailable()
              ? (network === 'mastodon' ? mastodonConnectError(error) : 'Could not connect. Check the handle, credentials, and public HTTPS server, or try again later.')
              : 'Social account connections aren’t available on this instance right now.',
          },
        });
      }
    }
    return c.redirect('/start/extras#extra-social', 303);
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
        ${verifyBanner(session)}
        ${notices(flash)}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          lede: 'One edition a day, built at the time below. You can also leave the schedule off and make editions by hand whenever you like.',
        })}
        ${editable
          ? html`<form class="stack" method="post" action="/start/schedule">
              ${hiddenCsrf(session)}
              <label class="choice" for="start-enabled">
                <input id="start-enabled" name="enabled" type="checkbox" value="1"${data.schedule?.enabled ? html` checked` : html``}>
                <span class="choice__title">Build a new edition every day</span>
                <span class="choice__body">Runs automatically in your workspace’s time zone (${data.zone}).</span>
              </label>
              <div class="field">
                <label for="start-time">Ready time (${data.zone})</label>
                <input id="start-time" name="time" type="time" required value="${data.schedule?.local_time ?? DEFAULT_TIME}" aria-describedby="start-time-hint" ${invalid('time', flash.errors)}>
                ${fieldError('time', flash.errors)}
                <p class="hint" id="start-time-hint">Your time zone is ${data.zone}. You can change your time zone, edition length, and style anytime under <a href="/settings/edition">Edition</a>.</p>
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
    const [flash, isAdmin, data, billing] = await Promise.all([
      ctx.auth.takeFlash(session),
      ctx.actions.isAdmin(session),
      loadStartData(ctx, session),
      ctx.actions.billingToday(session),
    ]);
    const yesterday = yesterdayInZone(data.zone, ctx.actions.now());
    const enabled = ctx.actions.jobsEnabled();
    const unverified = session.emailVerified === false;
    const disabled = !enabled || unverified || billingBlocksRuns(billing);
    const sourceCount = sourceCountOf(data);

    if (isHostedReader(isAdmin, data)) {
      if (unverified) return c.redirect('/today', 303);
      const runId = c.req.query('run');
      let inspectedRun: { run: Run; steps: Step[]; edition: LatestEditionRow | undefined } | null = null;
      if (runId) {
        inspectedRun = await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
          const run = (await sql<Run>`select * from pipeline_run where workspace_id = ${session.workspaceId}
            and id::text = ${runId}`.execute(db)).rows[0];
          if (!run) return null;
          const steps = (await sql<Step>`select * from pipeline_step where run_id = ${run.id} order by position`.execute(db)).rows;
          const edition = ACTIVE_STATUSES.includes(run.status)
            ? undefined
            : (await sql<LatestEditionRow>`select id, title, period, html, trace, updated_at from edition
                where workspace_id = ${session.workspaceId} and period = ${run.day}
                order by updated_at desc limit 1`.execute(db)).rows[0];
          return { run, steps, edition };
        });
        // When a build started from this step finishes with a ready edition, land straight on the edition
        // (covers JS-off <meta http-equiv="refresh"> and reloads).
        if (inspectedRun?.run.status === 'done' && inspectedRun.edition) {
          return c.redirect(`/editions/${inspectedRun.edition.id}`, 303);
        }
      } else if (!data.activeRun && !data.hasEdition && data.hasSources) {
        // Revisiting the step without ?run= still shows the empty-build state when the latest run
        // finished without producing an edition.
        inspectedRun = await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
          const run = (await sql<Run>`select * from pipeline_run where workspace_id = ${session.workspaceId}
            order by created_at desc limit 1`.execute(db)).rows[0];
          if (!run || run.status !== 'done' || !run.requested_steps.includes('build')) return null;
          const steps = (await sql<Step>`select * from pipeline_step where run_id = ${run.id} order by position`.execute(db)).rows;
          return { run, steps, edition: undefined };
        });
      }

      const steps = hostedOnboardingSteps({
        hasSources: data.hasSources,
        timezoneSet: data.timezoneSet,
        extrasDone: data.extrasDone,
        hasEdition: data.hasEdition,
      });
      const idx = stepIndex(steps, 'first-edition');
      const activeRun = data.activeRun;
      const showRun = activeRun
        ? { run: activeRun, steps: data.activeSteps, edition: undefined as LatestEditionRow | undefined }
        : inspectedRun;
      const isRunning = Boolean(showRun && ACTIVE_STATUSES.includes(showRun.run.status));
      const billingBlocked = billingBlocksRuns(billing);
      const blockedFirst = billingBlocked && data.hasSources && !isRunning;
      const extrasSummary = [
        data.hasSocial ? 'Social' : '',
        data.hasNewsletters ? 'Newsletters' : '',
        data.hasDevice ? 'Firefox add-on' : '',
      ].filter(Boolean);
      const readySection = html`<section class="section" aria-labelledby="setup-summary-h">
        <h2 id="setup-summary-h">What’s ready</h2>
        <dl class="kv">
          <div><dt>Sources</dt><dd>${data.hasSources ? html`<span class="badge badge--done">${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'} ready</span>` : html`<span class="badge badge--wait">None added yet</span>`}</dd><dd><a href="/start/sources">${data.hasSources ? 'Adjust' : 'Add sources'}</a></dd></div>
          <div><dt>Time zone</dt><dd><span class="badge ${data.timezoneSet ? 'badge--done' : 'badge--wait'}">${data.zone}${data.schedule?.enabled ? ` · Daily at ${data.schedule.local_time}` : ''}</span></dd><dd><a href="/start/timezone">Change</a></dd></div>
          <div><dt>Extras</dt><dd>${extrasSummary.length ? html`<span class="badge badge--done">${extrasSummary.join(', ')}</span>` : html`<span class="badge badge--skip">Skipped</span>`}</dd><dd><a href="/start/extras">Review</a></dd></div>
        </dl>
      </section>`;
      const blockedActions = flowActions({
        primaryLabel: billingBlockActionLabel(billing?.state),
        primaryHref: '/settings/billing',
        skipLabel: 'Go to Today',
        skipHref: '/today',
      });
      const billingNotice = renderBillingNotice(billing);

      return c.html(page('Your first edition', html`
        <div class="flow">
          ${notices(flash)}
          ${billingBlocked && !blockedFirst ? billingNotice : html``}
          ${enabled ? html`` : callout('warn', html`<p>${jobsMessage(ctx.actions.jobsOff(), { isAdmin: false, hosted: true })}</p>`, 'status')}
          ${flowHeader({
            stepNumber: idx + 1,
            totalSteps: steps.length,
            steps,
            currentIndex: idx,
            navLabel: 'Onboarding progress',
            lede: isRunning
              ? 'Your first edition is on its way.'
              : blockedFirst
              ? 'Your sources and time zone are set. One step left.'
              : 'Build your first edition right now. Each edition covers the previous day, so yours will gather stories from yesterday. Sources other readers already follow are ready in seconds; new ones take a minute or two.',
          })}
          ${isRunning && showRun
            ? runSection(session, showRun.run, showRun.steps, undefined, data.zone, {
                canConfigureModels: false,
                hosted: true,
                plainProgress: true,
                hideStop: true,
                firstEdition: true,
                pollFinishUrl: `/start/first-edition?run=${showRun.run.id}`,
                todayDay: yesterday,
                landOnEdition: true,
                retryAction: '/start/first-edition',
                sourceCount,
                addPackHref: '/start/sources',
                hasPacks: data.packs.length > 0,
              })
            : showRun && showRun.run.status === 'done' && !showRun.edition
            ? renderEmptyBuildHero({
                run: showRun.run,
                steps: showRun.steps,
                zone: data.zone,
                isAdmin: false,
                sourceCount,
                addPackHref: '/start/sources',
                hasPacks: data.packs.length > 0,
                firstEdition: true,
              })
            : showRun && (showRun.run.status === 'failed' || showRun.run.status === 'cancelled')
            ? runSection(session, showRun.run, showRun.steps, undefined, data.zone, {
                canConfigureModels: false,
                hosted: true,
                disabled: disabled ? html`disabled` : html``,
                retryAction: '/start/first-edition',
                firstEdition: true,
              })
            : data.hasEdition && data.latestEditionId
            ? flowComplete({
                heading: 'Your first edition is ready',
                body: 'Everything is set up and your edition is waiting to read.',
                primaryLabel: 'Read your edition',
                primaryHref: `/editions/${data.latestEditionId}`,
                secondary: html`<a class="btn btn--text" href="/today">Go to Today</a>`,
              })
            : blockedFirst
            ? html`${callout('warn', html`<p>${billingBlockSentence(billing?.state)}</p>`, 'status')}${blockedActions}${readySection}`
            : html`${data.hasSources
                ? flowComplete({
                    heading: 'Ready for your first edition',
                    body: html`<p>Everything needed for your first edition is in place.</p><p class="today-hero__dateline">${formatDayLong(yesterday)}</p>`,
                  })
                : callout('warn', html`<p>Add at least one source before building your first edition.</p>`)}
              ${readySection}
              ${data.hasSources
                ? html`<form method="post" action="/start/first-edition">
                    ${hiddenCsrf(session)}
                    <input type="hidden" name="day" value="${yesterday}">
                    ${flowActions({
                      primaryLabel: 'Make my first edition',
                      primaryDisabled: disabled,
                      skipLabel: 'Go to Today',
                      skipHref: '/today',
                      backHref: '/start/extras',
                    })}
                  </form>`
                : flowActions({
                    primaryLabel: 'Add your sources',
                    primaryHref: '/start/sources',
                    skipLabel: 'Go to Today',
                    skipHref: '/today',
                    backHref: '/start/extras',
                  })}`}
          ${billingBlocked ? html`` : billingNotice}
        </div>`, session, isRunning));
    }

    // Self-hosted first-run sequence (#14) — unchanged.
    const steps = firstRunSteps({
      isAdmin,
      canSchedule: data.canSchedule,
      modelsReady: data.modelsReady,
      hasSources: data.hasSources,
      scheduleSet: Boolean(data.schedule?.enabled),
      hasEdition: data.hasEdition,
    });
    const idx = stepIndex(steps, 'first-edition');
    const backHref = isAdmin || data.canSchedule ? '/start/schedule' : '/start/sources';
    const needsModels = isAdmin && !data.modelsReady;
    const readyToBuild = data.hasSources && !needsModels;
    const billingBlocked = billingBlocksRuns(billing);
    const blockedFirst = billingBlocked && readyToBuild && !data.hasEdition && !data.hasActiveRun;
    const readySection = html`<section class="section" aria-labelledby="setup-summary-h">
      <h2 id="setup-summary-h">What’s ready</h2>
      <dl class="kv">
        ${isAdmin ? html`<div><dt>Models</dt><dd>${data.modelsReady ? html`<span class="badge badge--done">Answering</span>` : html`<span class="badge badge--warn">Needs setup</span>`}</dd><dd><a href="/start/models">${data.modelsReady ? 'Review' : 'Connect models'}</a></dd></div>` : html``}
        <div><dt>Sources</dt><dd>${data.hasSources ? html`<span class="badge badge--done">${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'} ready</span>` : html`<span class="badge badge--wait">None added yet</span>`}</dd><dd><a href="/start/sources">${data.hasSources ? 'Adjust' : 'Add sources'}</a></dd></div>
        <div><dt>Schedule</dt><dd>${data.schedule?.enabled ? html`<span class="badge badge--done">Daily at ${data.schedule.local_time} (${data.zone})</span>` : html`<span class="badge badge--skip">Manual</span>`}</dd><dd>${isAdmin || data.canSchedule ? html`<a href="/start/schedule">Change</a>` : html``}</dd></div>
      </dl>
    </section>`;
    const blockedActions = flowActions({
      primaryLabel: billingBlockActionLabel(billing?.state),
      primaryHref: '/settings/billing',
      skipLabel: 'Go to Today',
      skipHref: '/today',
    });
    const billingNotice = renderBillingNotice(billing);
    return c.html(page('Make your first edition', html`
      <div class="flow">
        ${verifyBanner(session)}
        ${notices(flash)}
        ${billingBlocked && !blockedFirst ? billingNotice : html``}
        ${enabled ? html`` : callout('warn', html`<p>${jobsMessage(ctx.actions.jobsOff(), { isAdmin, hosted: data.hosted })}</p>`, 'status')}
        ${flowHeader({
          stepNumber: idx + 1,
          totalSteps: steps.length,
          steps,
          currentIndex: idx,
          lede: blockedFirst
            ? 'Your sources are set. One step left.'
            : 'Your first edition fetches your sources, summarizes new stories, and builds one calm daily page. Each edition covers the previous day. The first run takes a little longer while stories are summarized for the first time.',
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
              body: html`<p>A build is running now. You can watch its progress on Today or come back when it finishes.</p><p class="today-hero__dateline">${formatDayLong(yesterday)}</p>`,
              primaryLabel: 'Watch progress on Today',
              primaryHref: '/today',
            })
          : blockedFirst
          ? html`${callout('warn', html`<p>${billingBlockSentence(billing?.state)}</p>`, 'status')}${blockedActions}${readySection}`
          : html`${readyToBuild
              ? flowComplete({
                  heading: 'Ready for your first edition',
                  body: html`<p>Everything needed for your first edition is in place.</p><p class="today-hero__dateline">${formatDayLong(yesterday)}</p>`,
                })
              : callout('warn', html`<p>${needsModels
                  ? 'Connect your language and embedding models first so stories can be summarized.'
                  : 'Add at least one source before building your first edition.'}</p>`)}
            ${readySection}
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
        ${billingBlocked ? html`` : billingNotice}
      </div>`, session));
  });

  app.post('/start/first-edition', async c => {
    const session = c.get('session');
    const [isAdmin, data] = await Promise.all([ctx.actions.isAdmin(session), loadStartData(ctx, session)]);
    if (!isHostedReader(isAdmin, data)) return c.redirect('/start/first-edition', 303);
    if (session.emailVerified === false) return c.redirect('/today', 303);
    if (!data.hasSources) {
      await ctx.auth.flash(session, { errors: { 'quick-sources': 'Choose at least one source before building your first edition.' } });
      return c.redirect('/start/sources', 303);
    }
    const form = c.get('form');
    const day = formText(form, 'day').trim() || yesterdayInZone(data.zone, ctx.actions.now());
    try {
      const run = await ctx.actions.requestRun(session, day, STEPS, false);
      if (run.existing) await ctx.auth.flash(session, { message: 'Your first edition is already building.' });
      return c.redirect(`/start/first-edition?run=${run.id}`, 303);
    } catch (error) {
      const quotaMessage = error instanceof QuotaError ? error.message : '';
      const nextSchedule = error instanceof QuotaError && data.schedule?.enabled
        ? ` Your next edition builds automatically at ${data.schedule.local_time} (${data.zone}).`
        : '';
      await ctx.auth.flash(session, {
        message: error instanceof QuotaError || error instanceof EmailNotVerifiedError || error instanceof BillingRunError
          ? `${quotaMessage || error.message}${nextSchedule}`
          : ctx.actions.jobsEnabled()
          ? 'Could not start the build. Try again in a moment.'
          : `Could not start. ${textOnly(jobsMessage(ctx.actions.jobsOff(), { isAdmin: false, hosted: true }))}`,
      });
      return c.redirect('/start/first-edition', 303);
    }
  });
}
