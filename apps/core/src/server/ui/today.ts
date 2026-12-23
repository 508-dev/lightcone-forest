import { nextEditionText } from './schedule.ts';
import { addDays } from '../../schedule.ts';
import {
  calendarDayInZone,
  formatClock,
  formatDayLong,
  formatDayShort,
  formatDayWeekday,
  formatDayWeekdayDate,
  formatEditorialTime,
} from './time.ts';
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
import { flowProgress, stepIndex } from './onboarding-components.ts';
import { firstRunSteps } from './first-run-steps.ts';
import { hostedOnboardingSteps } from './hosted-onboarding-steps.ts';

const labels: Record<StepName, string> = {
  hn: 'Fetch Hacker News',
  feeds: 'Poll feeds',
  social: 'Fetch Bluesky and Mastodon',
  newsletters: 'Fetch newsletters',
  enrich: 'Enrich the day',
  signals: 'Social signals',
  build: 'Build the edition',
};

const countWords: Record<string, string> = {
  fetched: 'fetched',
  new: 'new',
  stored: 'stored',
  failed: 'failed',
  enriched: 'enriched',
  total: 'total',
  duplicates: 'already seen',
  stories: 'stories',
  posts: 'posts',
  matched: 'matched to stories',
  topics: 'topics',
  overLimit: 'over limit',
};

export interface JobsMessageOptions {
  isAdmin?: boolean;
  hosted?: boolean;
}

/**
 * Plain words for why runs can't start in this process.
 * Instance admins see operator commands; non-admins never see environment variables or CLI
 * commands, and hosted non-admins see hosted copy rather than "ask whoever runs this instance".
 */
export function jobsMessage(reason: string | undefined, opts: JobsMessageOptions = {}): Html {
  if (opts.isAdmin === false) {
    return opts.hosted
      ? html`Editions can’t be made right now. Try again in a moment.`
      : html`Editions can’t be made right now. Ask whoever runs this instance.`;
  }
  if (reason === 'LF_JOBS') return html`Jobs are off: <code>LF_JOBS=off</code>. Remove it and restart <code>pnpm core</code> to make editions.`;
  if (reason === 'migrations') return html`Run <code>pnpm lf migrate</code> first, then restart <code>pnpm core</code>. Jobs did not start because the database needed an update.`;
  return html`The job runner is not running, so editions can’t be made from here. Restart <code>pnpm core</code>.`;
}

const text = (value: Html) => value.value.replace(/<[^>]+>/g, '');
const validDay = (day: string | undefined) => { try { validateDay(day ?? ''); return true; } catch { return false; } };

/** Format "Built Friday 18 December at 22:45, in 35 minutes" in the reader's time zone. */
export function formatBuiltLine(
  builtAt: Date,
  zone: string,
  run?: { started_at: Date | null; finished_at: Date | null } | null,
  prefix = 'Built',
): Html {
  let duration = '';
  if (run?.started_at && run?.finished_at) {
    const ms = run.finished_at.getTime() - run.started_at.getTime();
    if (Number.isFinite(ms) && ms >= 0) {
      const minutes = Math.round(ms / 60_000);
      duration = minutes < 1 ? ', in under a minute' : `, in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
    }
  }
  return html`${prefix} ${formatEditorialTime(builtAt, zone)}${duration} · Times in ${zone}`;
}

/**
 * Format a run's Started / Finished timestamps in the same editorial style, omitting repeated dates.
 * When `headingDay` is passed and matches the start/finish day, only the 24-hour clock is shown so
 * the date printed directly above in the hero isn't repeated.
 */
function formatRunTimes(
  run: { started_at: Date | null; finished_at: Date | null },
  zone: string,
  headingDay?: string,
): Html {
  if (!run.started_at && !run.finished_at) return html``;
  const formatOne = (value: Date, omitIfDay?: string) =>
    omitIfDay && calendarDayInZone(value, zone) === omitIfDay
      ? formatClock(value, zone)
      : formatEditorialTime(value, zone);
  if (run.started_at && run.finished_at) {
    const startDay = calendarDayInZone(run.started_at, zone);
    return html`Started ${formatOne(run.started_at, headingDay)} · Finished ${formatOne(run.finished_at, startDay)}`;
  }
  return run.started_at
    ? html`Started ${formatOne(run.started_at, headingDay)}`
    : html`Finished ${formatOne(run.finished_at!, headingDay)}`;
}

type Db = Parameters<Parameters<typeof withUserScope>[3]>[0];
interface LatestEditionRow { id: string; title: string; period: string; html: string; trace: unknown; updated_at: Date }

async function runEdition(db: Db, workspaceId: string, run: Run): Promise<LatestEditionRow | undefined> {
  if (ACTIVE_STATUSES.includes(run.status)) return undefined;
  return (await sql<LatestEditionRow>`select id, title, period, html, trace, updated_at from edition
    where workspace_id=${workspaceId} and period=${run.day}
    order by updated_at desc limit 1`.execute(db)).rows[0];
}

const stepCounts = (step: Step) => Object.entries(step.counts)
  .filter(([, value]) => Number.isFinite(value))
  .map(([name, value]) => `${value} ${countWords[name] ?? name}`)
  .join(' · ');

const objectOf = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

interface EditionSummaryMeta {
  storyCount: number | null;
  minutes: number | null;
  leftOutCount: number | null;
  teaser: string | null;
  leadTitle: string | null;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc',
  'eg', 'ie', 'inc', 'ltd', 'co', 'corp', 'no', 'nos', 'vol', 'fig',
  'approx', 'est', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

/** Scan from `start` for the exclusive end index of the next sentence, avoiding abbreviations, initialisms, and decimals. */
function nextSentenceEnd(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '。' || ch === '！' || ch === '？') return i + 1;
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;
    let end = i + 1;
    while (end < text.length && (text[end] === '.' || text[end] === '!' || text[end] === '?')) end++;
    while (end < text.length && /["'”’)\]]/.test(text[end]!)) end++;
    if (end < text.length && !/\s/.test(text[end]!)) {
      i = end - 1;
      continue;
    }
    if (ch === '.') {
      const before = text.slice(start, i);
      if (/\d$/.test(before)) { i = end - 1; continue; }
      if (/(?:^|[\s([{"'“‘])(?:[A-Z]\.)*[A-Z]$/.test(before)) { i = end - 1; continue; }
      const word = /([A-Za-z.]+)$/.exec(before)?.[1]?.replace(/\./g, '').toLowerCase() ?? '';
      if (ABBREVIATIONS.has(word)) { i = end - 1; continue; }
      if (end < text.length) {
        const after = text.slice(end).replace(/^[\s"'“‘(\[]+/, '');
        if (after && !/^\p{Lu}/u.test(after)) { i = end - 1; continue; }
      }
    }
    return end;
  }
  return -1;
}

/**
 * Shorten the opening summary on the server at a sentence, clause, or word boundary so it fits
 * cleanly in ~4 lines at 360 px (keeping the primary action above the fold without mid-word cuts
 * or broken surrogate pairs). The output without trailing `…` is always a prefix of the
 * whitespace-normalized input. The full summary remains on the edition page itself.
 */
export function shortTeaser(value: string | null, maxChars = 122): string | null {
  if (!value) return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const graphemes = [...GRAPHEME_SEGMENTER.segment(clean)].map(s => s.segment);
  if (graphemes.length <= maxChars) return clean;

  const firstEnd = nextSentenceEnd(clean, 0);
  if (firstEnd > 0) {
    const first = clean.slice(0, firstEnd);
    if ([...GRAPHEME_SEGMENTER.segment(first)].length <= maxChars) {
      let nextStart = firstEnd;
      while (nextStart < clean.length && /\s/.test(clean[nextStart]!)) nextStart++;
      const secondEnd = nextStart < clean.length ? nextSentenceEnd(clean, nextStart) : -1;
      if (secondEnd > 0) {
        const two = clean.slice(0, secondEnd);
        if ([...GRAPHEME_SEGMENTER.segment(two)].length <= maxChars) return two;
      }
      return first;
    }
  }

  const slice = graphemes.slice(0, maxChars).join('');
  let cut = /\s/.test(slice) ? slice.replace(/\s+\S*$/, '') : slice;
  // Prefer a natural clause break past 60% of the budget so the teaser doesn't end mid-clause.
  const minClause = Math.floor(maxChars * 0.6);
  let clauseAt = -1;
  for (const match of cut.matchAll(/(?:,\s|;\s|\s[—–]\s)/g)) {
    if (match.index !== undefined && match.index >= minClause) clauseAt = match.index;
  }
  if (clauseAt >= minClause) cut = cut.slice(0, clauseAt);
  cut = cut.replace(/[\s,;:\-–—&/(\[{'"“‘]+$/, '');
  if (!cut) cut = slice.trimEnd();
  return `${cut}…`;
}

function editionMeta(row: LatestEditionRow): EditionSummaryMeta {
  const trace = objectOf(row.trace);
  const storiesRaw = Array.isArray(trace?.stories) ? trace.stories.filter(s => objectOf(s) !== null) as Array<Record<string, unknown>> : [];
  let storyCount: number | null = storiesRaw.length
    ? storiesRaw.filter(s => s.decision === 'lead' || s.decision === 'brief').length
    : null;
  let minutes: number | null = typeof trace?.minutes === 'number' && Number.isFinite(trace.minutes) ? trace.minutes : null;
  if (storyCount === null) {
    const m = /<p>(\d+)\s+stories\s+·\s+about\s+(\d+)\s+minutes?<\/p>/.exec(row.html ?? '');
    if (m) {
      storyCount = Number(m[1]);
      if (minutes === null) minutes = Number(m[2]);
    }
  }
  const groupedCount = Array.isArray(trace?.grouped) ? trace.grouped.length : 0;
  const heldCount = Array.isArray(trace?.heldBack) ? trace.heldBack.length : 0;
  const omittedCount = storiesRaw.filter(s => s.decision === 'omitted').length;
  const leftOutCount = typeof trace?.leftOutCount === 'number' && Number.isFinite(trace.leftOutCount)
    ? trace.leftOutCount
    : (storiesRaw.length || groupedCount || heldCount ? omittedCount + groupedCount + heldCount : null);

  const social = objectOf(trace?.social);
  const summaryCheck = objectOf(social?.summaryCheck);
  const summaryObj = objectOf(social?.summary);
  const socialText = (typeof summaryCheck?.text === 'string' && summaryCheck.text.trim())
    || (typeof summaryObj?.text === 'string' && summaryObj.text.trim())
    || null;
  const topLead = storiesRaw.find(s => s.decision === 'lead');
  const leadTitle = typeof topLead?.title === 'string' && topLead.title.trim() ? topLead.title.trim() : null;
  const leadGist = typeof topLead?.gist === 'string' && topLead.gist.trim() ? topLead.gist.trim() : null;
  const teaser = shortTeaser(socialText ?? (leadGist && leadGist !== leadTitle ? leadGist : leadTitle));

  return { storyCount, minutes, leftOutCount, teaser, leadTitle };
}

/** Whether a completed step carried a non-fatal warning (e.g. a feed timed out, or a non-fatal step failed). */
function stepHasWarning(step: Step): boolean {
  if (step.status === 'failed') return true;
  if (step.status !== 'done') return false;
  if (['hn', 'feeds', 'social', 'newsletters'].includes(step.name) && (step.counts.failed ?? 0) > 0) return true;
  if ((step.counts.overLimit ?? 0) > 0) return true;
  return false;
}

/**
 * Reader-safe step message: hides redundant "Waiting." text on queued steps, and
 * strips model-settings / endpoint references for readers who cannot configure models.
 */
function stepMessageFor(step: Step, canConfigureModels: boolean): string {
  const raw = (step.message ?? '').trim();
  if (!raw) return '';
  if (step.status === 'queued' && /^waiting\.?$/i.test(raw)) return '';
  if (!canConfigureModels && /model|llm|settings\s*→\s*models/i.test(raw)) {
    if (step.name === 'signals') return 'Social signals could not be summarized for this edition.';
    if (step.status === 'done') return 'Some summaries were skipped today.';
    if (step.status === 'running' || step.status === 'cancelling') return 'Summarizing stories.';
    return 'Story summarization could not finish. Try again in a moment.';
  }
  return raw;
}

function warningSummaryLine(steps: Step[], canConfigureModels: boolean): string | null {
  const warned = steps.filter(stepHasWarning);
  if (!warned.length) return null;
  if (warned.length === 1) {
    const msg = stepMessageFor(warned[0]!, canConfigureModels);
    return msg || `${labels[warned[0]!.name] ?? warned[0]!.name} finished with a warning.`;
  }
  const names = warned.map(s => (labels[s.name] ?? s.name).toLowerCase()).join(', ');
  return `${warned.length} steps finished with warnings (${names}). See the build log below for details.`;
}

function stepListHtml(steps: Step[], canConfigureModels: boolean, showWarnings: boolean): Html {
  return html`<ol class="run-steps">${join(steps.map((step, i) => {
    const warned = showWarnings && step.status === 'done' && stepHasWarning(step);
    const cls = warned ? 'warn' : step.status;
    const badge = warned ? statusBadge('warn') : statusBadge(step.status);
    const note = stepMessageFor(step, canConfigureModels);
    const counts = Object.keys(step.counts).length ? stepCounts(step) : '';
    return html`<li class="step step--${cls}"><p class="step__name"><span>${i + 1}. ${labels[step.name] ?? step.name}<span class="sr">:</span></span> ${badge}</p>${note ? html`<p class="step__note">${note}</p>` : html``}${counts ? html`<p class="step__stats">${counts}</p>` : html``}</li>`;
  }))}</ol>`;
}

function activeStepIndex(steps: Step[]): number {
  const runningIdx = steps.findIndex(s => s.status === 'running' || s.status === 'cancelling');
  if (runningIdx >= 0) return runningIdx;
  const queuedIdx = steps.findIndex(s => s.status === 'queued');
  if (queuedIdx >= 0) return queuedIdx;
  return Math.max(0, steps.length - 1);
}

const HOSTED_PROGRESS_STAGES: ReadonlyArray<{ label: string; steps: readonly StepName[] }> = [
  { label: 'Gathering stories', steps: ['hn', 'feeds', 'social', 'newsletters'] },
  { label: 'Summarising', steps: ['enrich', 'signals'] },
  { label: 'Laying out your edition', steps: ['build'] },
];

interface PlainProgressRow { label: string; status: string; count: string }

function plainProgressRows(steps: Step[]): PlainProgressRow[] {
  const count = (step: Step | undefined, key: string) => {
    const value = step ? Number(step.counts[key]) : 0;
    return Number.isFinite(value) ? value : 0;
  };
  return HOSTED_PROGRESS_STAGES.map(stage => {
    const subset = steps.filter(step => stage.steps.includes(step.name));
    const statuses = subset.map(step => step.status);
    let status = 'queued';
    if (!subset.length || statuses.every(name => name === 'skipped')) status = 'skipped';
    else if (statuses.some(name => name === 'failed')) status = 'failed';
    else if (statuses.some(name => name === 'cancelling')) status = 'cancelling';
    else if (statuses.some(name => name === 'running')) status = 'running';
    else if (statuses.every(name => name === 'done' || name === 'skipped')) status = 'done';
    else if (statuses.some(name => name === 'done' || name === 'skipped')) status = 'running';
    let summary = '';
    if (stage.label === 'Gathering stories') {
      const fetched = subset.reduce((sum, step) => sum + count(step, 'fetched'), 0);
      const posts = subset.filter(step => step.name === 'social').reduce((sum, step) => sum + count(step, 'posts'), 0);
      if (fetched > 0) summary = `${fetched} fetched`;
      else if (posts > 0) summary = `${posts} ${posts === 1 ? 'post' : 'posts'}`;
    } else if (stage.label === 'Summarising') {
      const enrich = subset.find(step => step.name === 'enrich');
      const total = count(enrich, 'total');
      if (total > 0) summary = `${count(enrich, 'enriched')} of ${total} summarised`;
    } else {
      const stories = count(subset.find(step => step.name === 'build'), 'stories');
      if (stories > 0) summary = `${stories} ${stories === 1 ? 'story' : 'stories'}`;
    }
    return { label: stage.label, status, count: summary };
  });
}

function plainProgressHtml(rows: PlainProgressRow[]): Html {
  return html`<ol class="run-steps run-steps--plain">${join(rows.map(row => html`<li class="step step--${row.status}"><p class="step__name"><span>${row.label}<span class="sr">:</span></span> ${statusBadge(row.status)}</p>${row.count ? html`<p class="step__stats">${row.count}</p>` : html``}</li>`))}</ol>`;
}

function listWords(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

interface ReadyHeroOptions {
  session: Session;
  latest: LatestEditionRow;
  expectedDay: string;
  /** The schedule's current expected day (yesterday); when building an older day on purpose, primary reads "Read <Weekday>'s edition". */
  todayDay?: string;
  warningLine: string | null;
  schedule: Awaited<ReturnType<UiContext['actions']['scheduleFor']>>;
  zone: string;
  disabled: Html;
  id?: string;
}

function renderEditionHero(opts: ReadyHeroOptions): Html {
  const { session, latest, expectedDay, warningLine, schedule, zone, disabled, id } = opts;
  const todayDay = opts.todayDay ?? expectedDay;
  const meta = editionMeta(latest);
  const isCurrent = latest.period >= expectedDay;
  const isPartial = isCurrent && Boolean(warningLine);
  const formattedDay = formatDayLong(latest.period);
  const metaParts = [
    meta.storyCount !== null ? `${meta.storyCount} ${meta.storyCount === 1 ? 'story' : 'stories'}` : '',
    meta.minutes !== null ? `about ${meta.minutes} ${meta.minutes === 1 ? 'minute' : 'minutes'}` : '',
  ].filter(Boolean);
  const showLeftOut = meta.leftOutCount === null || meta.leftOutCount > 0;
  const leftOutLabel = `What was left out${meta.leftOutCount !== null ? ` (${meta.leftOutCount})` : ''}`;

  if (isCurrent) {
    const primaryLabel = latest.period >= todayDay ? 'Read today’s edition' : `Read ${formatDayWeekday(latest.period)}’s edition`;
    return html`<section class="today-hero ${isPartial ? 'today-hero--partial' : 'today-hero--ready'}"${id ? html` id="${id}" tabindex="-1"` : html``} aria-labelledby="edition-heading">
      <div class="today-hero__status" data-result>${isPartial
        ? html`<span class="badge badge--warn">Ready with warnings</span>`
        : html`<span class="badge badge--done">Ready to read</span>`}</div>
      <h2 id="edition-heading">${formattedDay}</h2>
      ${metaParts.length ? html`<p class="today-hero__meta num">${metaParts.join(' · ')}</p>` : html``}
      ${meta.teaser ? html`<p class="today-hero__teaser" dir="auto">${meta.teaser}</p>` : html``}
      ${warningLine ? html`<p class="today-hero__warning">${warningLine}</p>` : html``}
      <div class="actions">
        <a class="btn btn--primary btn--big" href="/editions/${latest.id}">${primaryLabel}</a>
        ${showLeftOut ? html`<a class="btn" href="/editions/${latest.id}/left-out">${leftOutLabel}</a>` : html``}
        <a class="btn btn--text" href="/editions">Past editions</a>
      </div>
    </section>`;
  }

  // Stale edition: latest edition is older than expectedDay. Never call it "Ready to read" or "Read today's edition".
  const scheduledAhead = Boolean(schedule?.enabled && schedule.next && !schedule.next.due);
  const overdue = Boolean(schedule?.enabled && schedule.next?.due);
  const nextLine = scheduledAhead && schedule?.next
    ? html`Today’s edition isn’t built yet. Next scheduled run: ${formatEditorialTime(schedule.next.at, zone)}.`
    : overdue
    ? html`Today’s edition is overdue. Make it now, or read the latest edition below.`
    : html`Today’s edition isn’t built yet. Make it now, or read the latest edition below.`;

  return html`<section class="today-hero today-hero--stale"${id ? html` id="${id}" tabindex="-1"` : html``} aria-labelledby="edition-heading">
    <div class="today-hero__status" data-result><span class="badge badge--wait">Latest edition</span></div>
    <h2 id="edition-heading">${formattedDay}</h2>
    ${metaParts.length ? html`<p class="today-hero__meta num">${metaParts.join(' · ')}</p>` : html``}
    <p class="today-hero__next">${nextLine}</p>
    ${meta.teaser ? html`<p class="today-hero__teaser" dir="auto">${meta.teaser}</p>` : html``}
    <div class="actions">
      ${scheduledAhead
        ? html`<a class="btn btn--primary btn--big" href="/editions/${latest.id}">Read the latest edition</a>
            <form data-swap="#main" method="post" action="/runs">${hiddenCsrf(session)}<input type="hidden" name="day" value="${expectedDay}"><button class="btn" ${disabled}>Make today’s edition</button></form>`
        : html`<form data-swap="#main" method="post" action="/runs">${hiddenCsrf(session)}<input type="hidden" name="day" value="${expectedDay}"><button class="btn btn--primary btn--big" ${disabled}>Make today’s edition</button></form>
            <a class="btn" href="/editions/${latest.id}">Read the latest edition</a>`}
      ${showLeftOut ? html`<a class="btn btn--text" href="/editions/${latest.id}/left-out">${leftOutLabel}</a>` : html``}
      <a class="btn btn--text" href="/editions">Past editions</a>
    </div>
  </section>`;
}

interface FailedHeroOptions {
  session: Session;
  run: Run;
  steps: Step[];
  zone: string;
  isAdmin: boolean;
  hosted: boolean;
  disabled: Html;
  id?: string;
  retryAction?: string;
}

function renderFailedHero(opts: FailedHeroOptions): Html {
  const { session, run, steps, zone, isAdmin, hosted, disabled, id } = opts;
  const retryAction = opts.retryAction ?? '/runs';
  const failedStep = steps.find(s => s.status === 'failed');
  const failedPos = failedStep ? steps.indexOf(failedStep) + 1 : 0;
  const failedWeekday = formatDayWeekday(run.day);
  const failedLong = formatDayLong(run.day);
  const reason = failedStep ? stepMessageFor(failedStep, isAdmin) : 'The build stopped before finishing.';
  const anyFetched = steps.some(s => ['hn', 'feeds', 'social', 'newsletters'].includes(s.name) && s.status === 'done');
  const safeParts: string[] = [
    anyFetched ? 'Stories already fetched are kept.' : 'Your sources and past editions are untouched.',
  ];
  if (!isAdmin) {
    safeParts.push(hosted ? 'If it keeps failing, try again later or contact support.' : 'If it keeps failing, ask whoever runs this instance.');
  }
  const badgeText = failedPos > 0 ? `Failed · step ${failedPos} of ${steps.length}` : 'Failed';
  const times = formatRunTimes(run, zone, run.day);
  return html`<section class="today-hero today-hero--failed"${id ? html` id="${id}" tabindex="-1"` : html``} aria-labelledby="failed-heading">
    <div class="today-hero__status" data-result><span class="badge badge--fail">${badgeText}</span></div>
    <h2 id="failed-heading">Couldn’t finish ${failedWeekday}’s edition</h2>
    <p class="today-hero__meta">${failedLong}${failedStep ? html` · Stopped at ${labels[failedStep.name] ?? failedStep.name}` : html``}</p>
    <p class="today-hero__teaser">${reason}</p>
    <p class="today-hero__safe">${safeParts.join(' ')}</p>
    <div class="actions">
      <form data-swap="#main" method="post" action="${retryAction}">
        ${hiddenCsrf(session)}
        <input type="hidden" name="day" value="${run.day}">
        <button class="btn btn--primary btn--big" ${disabled}>Try again</button>
      </form>
      ${isAdmin ? html`<a class="btn" href="/settings/models">Open model settings</a>` : html``}
    </div>
    <div class="today-failed-log">
      ${times.value ? html`<p class="run-log__meta">${times}</p>` : html``}
      ${stepListHtml(steps, isAdmin, false)}
    </div>
  </section>`;
}

function renderStoppedHero(opts: { session: Session; run: Run; steps: Step[]; zone: string; isAdmin: boolean; disabled: Html; id?: string; retryAction?: string }): Html {
  const { session, run, steps, zone, isAdmin, disabled, id } = opts;
  const retryAction = opts.retryAction ?? '/runs';
  const weekday = formatDayWeekday(run.day);
  const longDay = formatDayLong(run.day);
  const times = formatRunTimes(run, zone, run.day);
  return html`<section class="today-hero today-hero--stopped"${id ? html` id="${id}" tabindex="-1"` : html``} aria-labelledby="stopped-heading">
    <div class="today-hero__status" data-result><span class="badge badge--skip">Stopped</span></div>
    <h2 id="stopped-heading">Stopped building ${weekday}’s edition</h2>
    <p class="today-hero__meta">${longDay}</p>
    <p class="today-hero__safe">You stopped this build before it finished. Stories already fetched are kept.</p>
    <div class="actions">
      <form data-swap="#main" method="post" action="${retryAction}">
        ${hiddenCsrf(session)}
        <input type="hidden" name="day" value="${run.day}">
        <button class="btn btn--primary btn--big" ${disabled}>Try again</button>
      </form>
    </div>
    <div class="today-failed-log">
      ${times.value ? html`<p class="run-log__meta">${times}</p>` : html``}
      ${stepListHtml(steps, isAdmin, false)}
    </div>
  </section>`;
}

/** Calm state when a finished build found no stories for the day (e.g. one or two quiet sources). */
export function renderEmptyBuildHero(opts: {
  run: Run;
  steps: Step[];
  zone: string;
  isAdmin: boolean;
  sourceCount?: number;
  addPackHref?: string;
  hasPacks?: boolean;
  id?: string;
}): Html {
  const { run, steps, zone, isAdmin, id } = opts;
  const weekday = formatDayWeekday(run.day);
  const longDay = formatDayLong(run.day);
  const times = formatRunTimes(run, zone, run.day);
  const count = opts.sourceCount ?? 0;
  const sourcePhrase = count === 1 ? 'your source' : count > 1 ? `your ${count} sources` : 'your sources';
  const hasPacks = opts.hasPacks !== false;
  const ctaHref = opts.addPackHref ?? (hasPacks ? '/sources#starter-packs' : '/sources');
  const ctaLabel = hasPacks ? 'Add a starter pack' : 'Add more sources';
  return html`<section class="today-hero today-hero--empty"${id ? html` id="${id}" tabindex="-1"` : html``} aria-labelledby="empty-build-heading">
    <div class="today-hero__status" data-result><span class="badge badge--wait">No stories yet</span></div>
    <h2 id="empty-build-heading">No stories from ${sourcePhrase} for ${weekday}</h2>
    <p class="today-hero__meta">${longDay}</p>
    <p class="today-hero__teaser">The build finished, but ${sourcePhrase} didn’t publish any ready stories for ${longDay}. ${hasPacks ? 'Add a starter pack to bring in active feeds right away.' : 'Add a few active feeds under Sources and try again.'}</p>
    <div class="actions">
      <a class="btn btn--primary btn--big" href="${ctaHref}">${ctaLabel}</a>
      <a class="btn btn--text" href="/sources">Review your sources</a>
    </div>
    <details class="disclosure">
      <summary>Build log</summary>
      ${times.value ? html`<p class="run-log__meta">${times}</p>` : html``}
      ${stepListHtml(steps, isAdmin, true)}
    </details>
  </section>`;
}

export interface RunSectionOptions {
  canConfigureModels?: boolean;
  hosted?: boolean;
  expectedDay?: string;
  todayDay?: string;
  schedule?: Awaited<ReturnType<UiContext['actions']['scheduleFor']>>;
  disabled?: Html;
  pollFinishUrl?: string;
  landOnEdition?: boolean;
  retryAction?: string;
  sourceCount?: number;
  addPackHref?: string;
  hasPacks?: boolean;
  compactLog?: boolean;
  /** Hosted onboarding: replace the internal pipeline step list with three plain stages. */
  plainProgress?: boolean;
  /** Hosted onboarding: hide stopping the first edition from the building view. */
  hideStop?: boolean;
}

/**
 * The run progress fragment. While active, it carries `data-poll="/runs/:id/progress"` so
 * app.js swaps it in every 2 s and announces completion via `#live-status`.
 * When finished on `/runs/:id/progress` (not embedded as a compact fold log), it renders
 * the full finished hero (Ready, Failed, or Stopped) with its primary action.
 */
export function runSection(
  session: Session,
  run: Run,
  steps: Step[],
  edition: LatestEditionRow | undefined,
  zone: string,
  opts: RunSectionOptions = {},
): Html {
  const canConfigureModels = opts.canConfigureModels ?? Boolean(session.isAdmin);
  const hosted = opts.hosted ?? false;
  const disabled = opts.disabled ?? html``;
  const active = ACTIVE_STATUSES.includes(run.status);
  const total = Math.max(1, steps.length);
  const idx = activeStepIndex(steps);
  const doneCount = steps.filter(s => s.status === 'done' || s.status === 'skipped').length;
  const dayWeekday = formatDayWeekday(run.day);
  const dayLong = formatDayLong(run.day);

  if (active) {
    const plainRows = opts.plainProgress ? plainProgressRows(steps) : null;
    const plainTotal = plainRows ? Math.max(1, plainRows.length) : total;
    const plainDone = plainRows ? plainRows.filter(row => row.status === 'done' || row.status === 'skipped').length : doneCount;
    const plainStageIdx = plainRows
      ? (() => {
          const next = plainRows.findIndex(row => row.status !== 'done' && row.status !== 'skipped');
          return next >= 0 ? next : plainRows.length - 1;
        })()
      : idx;
    const stageIdx = plainRows ? plainStageIdx : idx;
    const stageTotal = plainRows ? plainTotal : total;
    const statusLabel = run.status === 'cancelling'
      ? (plainRows ? `Stopping · step ${stageIdx + 1} of ${stageTotal}` : `Stopping · step ${idx + 1} of ${total}`)
      : run.status === 'queued'
      ? (plainRows ? `Waiting to start · step ${stageIdx + 1} of ${stageTotal}` : `Waiting to start · step ${idx + 1} of ${total}`)
      : `Building · step ${stageIdx + 1} of ${stageTotal}`;
    const startedText = !run.started_at
      ? html` · Waiting to start`
      : calendarDayInZone(run.started_at, zone) === run.day
      ? html` · Started ${formatClock(run.started_at, zone)}`
      : html` · Started ${formatEditorialTime(run.started_at, zone)}`;
    return html`<section class="today-hero today-hero--running" id="run-progress" tabindex="-1" aria-labelledby="run-heading" data-poll="/runs/${run.id}/progress"${opts.pollFinishUrl ? html` data-poll-finish="${opts.pollFinishUrl}"` : html``}${opts.landOnEdition ? html` data-poll-land="edition"` : html``}>
      <div class="today-hero__status" data-result><span class="badge badge--run">${statusLabel}</span></div>
      <h2 id="run-heading">Building ${dayWeekday}’s edition</h2>
      <p class="today-hero__meta">${dayLong}${startedText}</p>
      <p class="small muted">This page updates automatically until the build ends. You can leave it open or come back later.</p>
      <progress class="run-progress" value="${plainRows ? plainDone : doneCount}" max="${stageTotal}" aria-label="Build progress: step ${stageIdx + 1} of ${stageTotal}">${stageIdx + 1} of ${stageTotal}</progress>
      ${plainRows ? plainProgressHtml(plainRows) : stepListHtml(steps, canConfigureModels, false)}
      ${run.status === 'cancelling'
        ? html`<p class="small muted">Stopping after the current item…</p>`
        : opts.hideStop
        ? html``
        : html`<form data-swap="#main" method="post" action="/runs/${run.id}/stop">${hiddenCsrf(session)}<button class="btn" id="stop-run">Stop after the current item</button></form>`}
    </section>`;
  }

  // Standalone finished fragment (/runs/:id/progress or JS fallback): render the full finished hero with primary CTA.
  if (!opts.compactLog) {
    if (run.status === 'failed') {
      return renderFailedHero({ session, run, steps, zone, isAdmin: canConfigureModels, hosted, disabled, id: 'run-progress', retryAction: opts.retryAction });
    }
    if (run.status === 'cancelled') {
      return renderStoppedHero({ session, run, steps, zone, isAdmin: canConfigureModels, disabled, id: 'run-progress', retryAction: opts.retryAction });
    }
    if (run.status === 'done' && edition) {
      return renderEditionHero({
        session,
        latest: edition,
        expectedDay: opts.expectedDay ?? run.day,
        todayDay: opts.todayDay,
        warningLine: warningSummaryLine(steps, canConfigureModels),
        schedule: opts.schedule ?? null,
        zone,
        disabled,
        id: 'run-progress',
      });
    }
    if (run.status === 'done' && !edition && run.requested_steps.includes('build')) {
      return renderEmptyBuildHero({
        run,
        steps,
        zone,
        isAdmin: canConfigureModels,
        sourceCount: opts.sourceCount,
        addPackHref: opts.addPackHref,
        hasPacks: opts.hasPacks,
        id: 'run-progress',
      });
    }
  }

  const warned = run.status === 'done' && steps.some(stepHasWarning);
  const times = formatRunTimes(run, zone);
  return html`<section id="run-progress" class="run-log" tabindex="-1" aria-labelledby="run-heading">
    <h2 id="run-heading" class="sr">Build log for ${dayLong}</h2>
    <p class="run-log__meta" data-result>${warned ? statusBadge('warn') : statusBadge(run.status)}<span class="sr">.</span>${times.value ? html` ${times}` : html``}${edition ? html`${times.value ? ' · ' : ' '}<a href="/editions/${edition.id}">Read ${formatDayWeekday(edition.period)}’s edition</a>` : html``}</p>
    ${stepListHtml(steps, canConfigureModels, run.status === 'done')}
  </section>`;
}

function scheduleSummaryBadge(
  schedule: { enabled: boolean; timezone: string; next: { day: string; at: Date; due: boolean } | null } | null,
  jobsEnabled: boolean,
  now: Date,
): Html {
  if (!schedule?.enabled) return html`<span class="tag tag--muted">Schedule off</span>`;
  if (!jobsEnabled) return html`<span class="tag tag--warn">Schedule paused</span>`;
  if (!schedule.next) return html`<span class="tag tag--ok">Schedule on</span>`;
  if (schedule.next.due) return html`<span class="tag tag--ok">Schedule on · next due now</span>`;
  const nowDay = calendarDayInZone(now, schedule.timezone);
  const nextDay = calendarDayInZone(schedule.next.at, schedule.timezone);
  if (nextDay === nowDay) {
    return html`<span class="tag tag--ok">Schedule on · next ${formatClock(schedule.next.at, schedule.timezone)}</span>`;
  }
  if (nextDay === addDays(nowDay, 1)) {
    return html`<span class="tag tag--ok">Schedule on · tomorrow ${formatClock(schedule.next.at, schedule.timezone)}</span>`;
  }
  return html`<span class="tag tag--ok">Schedule on · ${formatDayWeekdayDate(nextDay)} at ${formatClock(schedule.next.at, schedule.timezone)}</span>`;
}

function makeAnotherDisclosure(opts: {
  session: Session;
  zone: string;
  day: string;
  now: Date;
  disabled: Html;
  schedule: Awaited<ReturnType<UiContext['actions']['scheduleFor']>>;
  enabled: boolean;
  isAdmin: boolean;
  readerSchedules: boolean;
  hasUsage: boolean;
  summaryTitle?: string;
}): Html {
  const { session, zone, day, now, disabled, schedule, enabled, isAdmin, readerSchedules, hasUsage } = opts;
  return html`<details class="disclosure today-fold" id="make">
    <summary><span class="today-fold__title">${opts.summaryTitle ?? 'Make another edition'}</span> <span class="today-fold__meta">${scheduleSummaryBadge(schedule, enabled, now)}</span></summary>
    <div class="today-fold__body">
      <form class="stack" data-swap="#main" method="post" action="/runs">
        ${hiddenCsrf(session)}
        <div class="field">
          <label for="day">Edition day (${zone})</label>
          <input id="day" name="day" type="date" value="${day}" required aria-describedby="day-hint">
          <p class="hint" id="day-hint">Yesterday is filled in. Pick another day to build that day’s edition instead. This fetches every source, summarizes new stories and builds the edition.</p>
        </div>
        <div class="actions"><button class="btn" ${disabled}>Make edition</button></div>
        <p class="small muted" id="schedule-status">${nextEditionText(schedule, enabled)}${isAdmin ? html` <a href="/settings/schedule">Change the schedule</a>` : readerSchedules ? html` <a href="/settings/delivery#my-schedule">Change the schedule</a>` : html``}${hasUsage ? html` · <a href="/settings/usage">Usage</a>` : html``}</p>
        <details class="disclosure">
          <summary>Advanced</summary>
          <p>Run one step on its own for the day above.</p>
          <label class="choice choice--plain" for="refresh-hn"><input id="refresh-hn" type="checkbox" name="refreshHn" value="1"><span>Fetch Hacker News again even if that day is already complete</span></label>
          <ul class="actions">${join(STEPS.map(name => html`<li><button class="btn btn--sm" name="step" value="${name}" ${disabled}>${labels[name]}</button></li>`))}</ul>
        </details>
      </form>
    </div>
  </details>`;
}

function buildLogDisclosure(
  session: Session,
  run: Run,
  steps: Step[],
  edition: LatestEditionRow | undefined,
  zone: string,
  canConfigureModels: boolean,
): Html {
  const doneCount = steps.filter(s => s.status === 'done').length;
  const warnedCount = run.status === 'done' ? steps.filter(stepHasWarning).length : 0;
  const shortDay = formatDayShort(run.day);
  const summaryMeta = run.status === 'done'
    ? html`<span class="badge ${warnedCount ? 'badge--warn' : 'badge--done'}">${doneCount} of ${steps.length} steps done${warnedCount ? ` · ${warnedCount} ${warnedCount === 1 ? 'warning' : 'warnings'}` : ''}</span>`
    : statusBadge(run.status);
  return html`<details class="disclosure today-fold" id="last-run">
    <summary><span class="today-fold__title">Last build log · ${shortDay}</span> <span class="today-fold__meta">${summaryMeta}</span></summary>
    <div class="today-fold__body">${runSection(session, run, steps, edition, zone, { canConfigureModels, compactLog: true })}</div>
  </details>`;
}

function earlierEditionBlock(latest: LatestEditionRow): Html {
  const meta = editionMeta(latest);
  const formattedDay = formatDayLong(latest.period);
  const parts = [
    meta.storyCount !== null ? `${meta.storyCount} ${meta.storyCount === 1 ? 'story' : 'stories'}` : '',
    meta.minutes !== null ? `about ${meta.minutes} ${meta.minutes === 1 ? 'minute' : 'minutes'}` : '',
  ].filter(Boolean);
  return html`<section class="today-previous" aria-labelledby="previous-edition-h">
    <p class="kicker">Earlier edition</p>
    <h2 id="previous-edition-h">${formattedDay}</h2>
    ${parts.length ? html`<p class="today-hero__meta num">${parts.join(' · ')}</p>` : html``}
    ${meta.teaser ? html`<p class="today-hero__teaser" dir="auto">${meta.teaser}</p>` : html``}
    <div class="actions">
      <a class="btn" href="/editions/${latest.id}">Read ${formatDayWeekday(latest.period)}’s edition</a>
      ${meta.leftOutCount === null || meta.leftOutCount > 0 ? html`<a class="btn btn--text" href="/editions/${latest.id}/left-out">What was left out${meta.leftOutCount !== null ? ` (${meta.leftOutCount})` : ''}</a>` : html``}
      <a class="btn btn--text" href="/editions">Past editions</a>
    </div>
  </section>`;
}

export function todayRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/runs/:id/progress', async c => {
    const session = c.get('session');
    const [isAdmin, hosted, schedule, data] = await Promise.all([
      ctx.actions.isAdmin(session),
      ctx.actions.isHosted(session),
      ctx.actions.scheduleFor(session),
      withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
        const run = (await sql<Run>`select * from pipeline_run where workspace_id=${session.workspaceId}
          and id::text=${c.req.param('id')}`.execute(db)).rows[0];
        if (!run) throw new UiNotFound();
        return {
          run,
          settings: await loadEditionSettings(db, session.workspaceId),
          steps: (await sql<Step>`select * from pipeline_step where run_id=${run.id} order by position`.execute(db)).rows,
          edition: await runEdition(db, session.workspaceId, run),
        };
      }),
    ]);
    const active = ACTIVE_STATUSES.includes(data.run.status);
    const zone = data.settings.timezone;
    const todayDay = yesterdayInZone(zone, ctx.actions.now());
    const disabled = ctx.actions.jobsEnabled() && session.emailVerified !== false ? html`` : html`disabled`;
    const pageTitle = 'Build status';
    c.header('Cache-Control', 'no-store');
    return c.html(page(pageTitle, html`<div class="today-main">
      ${runSection(session, data.run, data.steps, data.edition, zone, {
        canConfigureModels: isAdmin,
        hosted,
        expectedDay: data.run.day,
        todayDay,
        schedule,
        disabled,
      })}
      <p><a href="/today?run=${data.run.id}">Back to Today</a></p>
      <p class="today-built">Times in ${zone}</p>
    </div>`, session, active));
  });

  app.get('/today', async c => {
    const session = c.get('session');
    const flash = await ctx.auth.takeFlash(session);
    if (await ctx.actions.migrationsPending(session)) return c.html(page('Today', html`
      <section class="section"><h2>Database update needed</h2><p>The database needs an update. Stop the core, run this command, then start the core again:</p>
      <pre><code>pnpm lf migrate</code></pre><p>Nothing else runs until the update is done.</p></section>`, session), 503);

    const runId = c.req.query('run');
    const data = await withUserScope(ctx.appDb, session.userId, session.workspaceId, async db => {
      const run = (await sql<Run>`select * from pipeline_run where workspace_id=${session.workspaceId}
        and (${runId ?? null}::text is null or id::text=${runId ?? null})
        order by (status in ('queued','running','cancelling')) desc, created_at desc limit 1`.execute(db)).rows[0];
      if (runId && !run) throw new UiNotFound();
      const latest = (await sql<LatestEditionRow>`select id, title, period, html, trace, updated_at from edition
        where workspace_id=${session.workspaceId} order by period desc, updated_at desc limit 1`.execute(db)).rows[0];
      const latestBuildRun = latest
        ? (await sql<{ started_at: Date | null; finished_at: Date | null }>`select started_at, finished_at from pipeline_run
            where workspace_id=${session.workspaceId} and day=${latest.period} and status='done'
            order by ('build' = any(requested_steps)) desc, finished_at desc nulls last, created_at desc limit 1`.execute(db)).rows[0] ?? null
        : null;
      return {
        settings: await loadEditionSettings(db, session.workspaceId),
        run,
        steps: run ? (await sql<Step>`select * from pipeline_step where run_id=${run.id} order by position`.execute(db)).rows : [],
        runEdition: run ? await runEdition(db, session.workspaceId, run) : undefined,
        latest,
        latestBuildRun,
        sources: (await sql<{ kind: string }>`select s.kind from source s join subscription sub on sub.source_id=s.id
          where sub.workspace_id=${session.workspaceId} and sub.ended_at is null`.execute(db)).rows,
      };
    });

    const [isAdmin, hosted, quotasOn, social, mailbox, forwarded, health, models, notice, schedule, usage, packs, readerSchedules, billing] = await Promise.all([
      ctx.actions.isAdmin(session),
      ctx.actions.isHosted(session),
      ctx.actions.quotasOn(session),
      ctx.actions.socialList(session),
      ctx.actions.mailboxInfo(session),
      ctx.actions.hasForwarding(session),
      ctx.actions.modelHealth(session),
      ctx.actions.modelConfig(session),
      ctx.actions.modelNotice(session),
      ctx.actions.scheduleFor(session),
      ctx.actions.usageView(session),
      ctx.actions.listPacks(session),
      ctx.actions.readerSchedulesEnabled(session),
      ctx.actions.billingToday(session),
    ]);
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
    const now = ctx.actions.now();
    const yesterday = yesterdayInZone(zone, now);
    const day = validDay(c.req.query('day')) ? c.req.query('day')! : yesterday;
    const active = !!data.run && ACTIVE_STATUSES.includes(data.run.status);
    const enabled = ctx.actions.jobsEnabled();
    const unverified = session.emailVerified === false;
    const disabled = enabled && !unverified && !billingBlocked ? html`` : html`disabled`;
    const modelsReady = !!(models.llm && models.embedding && health.llm && health.embedding);
    const rssCount = data.sources.filter(s => s.kind === 'rss').length;
    const hasHn = data.sources.some(s => s.kind === 'hn');
    const hasSocial = social.accounts.some(a => !a.disconnected_at);
    const hasNewsletters = Boolean(mailbox) || forwarded;
    const hasSources = data.sources.length > 0 || hasSocial || hasNewsletters;
    const packsPointer = rssCount === 0 && packs.length > 0;
    const hostedReader = !isAdmin && quotasOn;

    // A failed or stopped run leads the page when it is the most recent event (or explicitly requested via ?run=).
    const failedLeads = !active && data.run?.status === 'failed'
      && (Boolean(runId) || !data.latest || data.run.created_at.getTime() >= data.latest.updated_at.getTime());
    const stoppedLeads = !active && data.run?.status === 'cancelled'
      && (Boolean(runId) || !data.latest || data.run.created_at.getTime() >= data.latest.updated_at.getTime());

    let hero: Html;
    let secondary: Html = html``;
    let heroIsEdition = false;
    // When viewing a specific finished run (?run=...), show the edition that run built (even if it is an older day).
    const requestedDoneEdition = Boolean(runId) && data.run?.status === 'done' && data.runEdition ? data.runEdition : null;
    const displayEdition = requestedDoneEdition ?? data.latest;
    const displayBuildRun = requestedDoneEdition ? data.run : data.latestBuildRun;

    if (active && data.run) {
      // STATE: RUNNING
      hero = runSection(session, data.run, data.steps, data.runEdition, zone, {
        canConfigureModels: isAdmin,
        hosted,
        pollFinishUrl: `/today?run=${data.run.id}`,
      });
      if (data.latest) secondary = earlierEditionBlock(data.latest);
    } else if (failedLeads && data.run) {
      // STATE: FAILED
      hero = renderFailedHero({ session, run: data.run, steps: data.steps, zone, isAdmin, hosted, disabled });
      secondary = html`${data.latest ? earlierEditionBlock(data.latest) : html``}
        ${makeAnotherDisclosure({ session, zone, day, now, disabled, schedule, enabled, isAdmin, readerSchedules, hasUsage: Boolean(usage) })}`;
    } else if (stoppedLeads && data.run) {
      // STATE: STOPPED (cancelled)
      hero = renderStoppedHero({ session, run: data.run, steps: data.steps, zone, isAdmin, disabled });
      secondary = html`${data.latest ? earlierEditionBlock(data.latest) : html``}
        ${makeAnotherDisclosure({ session, zone, day, now, disabled, schedule, enabled, isAdmin, readerSchedules, hasUsage: Boolean(usage) })}`;
    } else if (displayEdition) {
      // STATE: READY, PARTIAL SUCCESS, or STALE EDITION
      heroIsEdition = true;
      const runMatchesEdition = data.run?.status === 'done' && data.run.day === displayEdition.period;
      const warningLine = runMatchesEdition ? warningSummaryLine(data.steps, isAdmin) : null;
      hero = renderEditionHero({
        session,
        latest: displayEdition,
        expectedDay: requestedDoneEdition && data.run ? data.run.day : yesterday,
        todayDay: yesterday,
        warningLine,
        schedule,
        zone,
        disabled,
      });
      secondary = html`${makeAnotherDisclosure({ session, zone, day, now, disabled, schedule, enabled, isAdmin, readerSchedules, hasUsage: Boolean(usage) })}
        ${data.run ? buildLogDisclosure(session, data.run, data.steps, data.runEdition, zone, isAdmin) : html``}`;
    } else if (hasSources && data.run?.status === 'done' && data.run.requested_steps.includes('build') && !data.runEdition) {
      // STATE: EMPTY BUILD (finished run found no stories for the day)
      const sourceCount = rssCount + (hasHn ? 1 : 0) + (hasNewsletters ? 1 : 0) + (hasSocial ? 1 : 0);
      hero = renderEmptyBuildHero({
        run: data.run,
        steps: data.steps,
        zone,
        isAdmin,
        sourceCount,
        hasPacks: packs.length > 0,
      });
      secondary = html`${makeAnotherDisclosure({ session, zone, day, now, disabled, schedule, enabled, isAdmin, readerSchedules, hasUsage: Boolean(usage), summaryTitle: 'Make another edition' })}`;
    } else if (hasSources) {
      // STATE: NEVER RUN (WITH SOURCES)
      const sourceBits: string[] = [];
      if (rssCount > 0) sourceBits.push(`${rssCount} ${rssCount === 1 ? 'feed' : 'feeds'}`);
      if (hasHn) sourceBits.push('Hacker News');
      if (hasNewsletters) sourceBits.push('newsletters');
      if (hasSocial) sourceBits.push('social accounts');
      const sourceSummary = sourceBits.length ? listWords(sourceBits) : 'your connected sources';
      const needsModels = isAdmin && !modelsReady;
      hero = html`<section class="today-hero today-hero--fresh" aria-labelledby="first-edition-h">
        <div class="today-hero__status"><span class="badge ${needsModels ? 'badge--warn' : 'badge--wait'}">${needsModels ? 'Models needed' : 'Ready to build'}</span></div>
        <h2 id="first-edition-h">Make your first edition</h2>
        <p class="today-hero__teaser">You have ${sourceSummary} connected. Build yesterday’s edition to fetch your sources, summarize new stories, and put everything into one daily page.</p>
        ${needsModels ? html`<p class="today-hero__warning">Connect a language model and an embedding model first so stories can be summarized. <a href="/settings/models">Open model settings</a>.</p>` : html``}
        <div class="actions">
          ${needsModels
            ? html`<a class="btn btn--primary btn--big" href="/settings/models">Open model settings</a>
                <a class="btn" href="/start/sources">Adjust sources</a>`
            : hostedReader
            ? html`<a class="btn btn--primary btn--big" href="/start">Make your first edition</a>
                <a class="btn" href="/start/sources">Adjust sources</a>`
            : html`<form data-swap="#main" method="post" action="/runs">
                ${hiddenCsrf(session)}
                <input type="hidden" name="day" value="${yesterday}">
                <button class="btn btn--primary btn--big" ${disabled}>Make your first edition</button>
              </form>
              <a class="btn" href="/start/sources">Adjust sources</a>`}
          ${isAdmin || readerSchedules ? html`<a class="btn btn--text" href="${hostedReader ? '/start/timezone' : '/start/schedule'}">Set schedule</a>` : html``}
        </div>
        ${packsPointer ? html`<p class="small muted" id="starter-packs-empty">No feeds yet. <a href="/sources#starter-packs">Choose a starter pack</a> to add a set of feeds in one click.</p>` : html``}
      </section>`;
      secondary = html`${makeAnotherDisclosure({ session, zone, day, now, disabled, schedule, enabled, isAdmin, readerSchedules, hasUsage: Boolean(usage), summaryTitle: 'Make another edition' })}
        ${data.run ? buildLogDisclosure(session, data.run, data.steps, data.runEdition, zone, isAdmin) : html``}`;
    } else {
      // STATE: NEVER RUN (WITHOUT SOURCES) — guided onboarding leads the page
      const steps = hostedReader
        ? hostedOnboardingSteps({ hasSources: false, timezoneSet: false, extrasDone: false, hasEdition: false })
        : firstRunSteps({
            isAdmin,
            canSchedule: readerSchedules,
            modelsReady,
            hasSources: false,
            scheduleSet: Boolean(schedule?.enabled),
            hasEdition: false,
          });
      const currentStepId = isAdmin && !modelsReady ? 'models' : 'sources';
      const idx = stepIndex(steps, currentStepId);
      hero = html`<section class="today-hero today-hero--onboarding" aria-labelledby="first-run-h">
        <p class="kicker">Step ${idx + 1} of ${steps.length}</p>
        ${flowProgress(steps, idx, hostedReader ? 'Onboarding progress' : 'First-run progress')}
        <h2 id="first-run-h">${currentStepId === 'models' ? 'Finish setting up your instance' : 'Choose what goes into your edition'}</h2>
        <p class="today-hero__teaser">${currentStepId === 'models'
          ? 'Connect your language and embedding models, pick a few sources, and build your first daily edition.'
          : 'Pick a few starter packs, add feeds, or follow Hacker News. You can change your sources anytime, and your first edition takes just a few minutes.'}</p>
        <div class="actions">
          ${currentStepId === 'models'
            ? html`<a class="btn btn--primary btn--big" href="/start/models">Connect your models</a>
                <a class="btn" href="/settings/models">Open model settings</a>
                <a class="btn btn--text" href="/start/sources">Skip to sources</a>`
            : html`<a class="btn btn--primary btn--big" href="/start/sources">Add your sources</a>
                ${packsPointer ? html`<a class="btn" id="starter-packs-empty" href="/sources#starter-packs">Choose a starter pack</a>` : html``}`}
        </div>
        ${currentStepId === 'models' && packsPointer ? html`<p class="small muted" id="starter-packs-empty">No feeds yet. <a href="/sources#starter-packs">Choose a starter pack</a> to add a set of feeds in one click.</p>` : html``}
      </section>`;
      secondary = html`${isAdmin || Boolean(data.run)
        ? makeAnotherDisclosure({ session, zone, day, now, disabled, schedule, enabled, isAdmin, readerSchedules, hasUsage: Boolean(usage), summaryTitle: 'Make an edition' })
        : html`<p class="small muted" id="schedule-status">${nextEditionText(schedule, enabled)}${readerSchedules ? html` <a href="/settings/delivery#my-schedule">Change the schedule</a>` : html``}${usage ? html` · <a href="/settings/usage">Usage</a>` : html``}</p>`}
        ${data.run ? buildLogDisclosure(session, data.run, data.steps, data.runEdition, zone, isAdmin) : html``}`;
    }

    const builtFooter = displayEdition
      ? html`<p class="today-built" id="edition-built">${formatBuiltLine(displayEdition.updated_at, zone, displayBuildRun, heroIsEdition ? 'Built' : 'Earlier edition built')}</p>`
      : (active || failedLeads || stoppedLeads)
      ? html`<p class="today-built">Times in ${zone}</p>`
      : html``;

    return c.html(page('Today', html`
      <div class="today-main">
        ${unverified ? html`<section class="notice notice--warn" id="verify-email" role="status" aria-labelledby="verify-email-h">
          <h2 id="verify-email-h">Verify your email address</h2>
          <p>Editions start once your email address is verified. Check your inbox for the link we sent, or ask for another one.</p>
          <form method="post" action="/verify/resend">${hiddenCsrf(session)}<button class="btn">Resend verification email</button></form>
        </section>` : html``}
        ${notices(flash)}
        ${billingNotice}
        ${notice ? callout('warn', html`<p>${notice.text} ${join(notice.keys.map((k, i) => html`${i ? ', ' : ''}${settingLabels[k] ?? k}`))}${notice.keys.length ? '.' : ''}</p>`, 'status') : html``}
        ${near.length ? callout('warn', html`<p>${quotaNotice} <a href="/settings/usage">See your usage</a>.</p>`, 'status') : html``}
        ${enabled ? html`` : callout('warn', html`<p>${jobsMessage(ctx.actions.jobsOff(), { isAdmin, hosted })}</p>`, 'status')}
        ${hero}
        ${secondary}
        ${builtFooter}
      </div>`, session, active));
  });

  app.post('/runs', async c => {
    const session = c.get('session'), form = c.get('form'), day = formText(form, 'day'), step = formText(form, 'step');
    let run;
    try {
      validateDay(day);
      if (step && !STEPS.includes(step as StepName)) throw new Error('invalid step');
      run = await ctx.actions.requestRun(session, day, step ? [step as StepName] : STEPS, formText(form, 'refreshHn') === '1');
    } catch (error) {
      const [isAdmin, hosted] = await Promise.all([ctx.actions.isAdmin(session), ctx.actions.isHosted(session)]);
      await ctx.auth.flash(session, {
        message: error instanceof QuotaError || error instanceof EmailNotVerifiedError || error instanceof BillingRunError ? error.message :
          ctx.actions.jobsEnabled() ? 'Could not start. Check the date and try again.' :
          `Could not start. ${text(jobsMessage(ctx.actions.jobsOff(), { isAdmin, hosted }))}`,
      });
      return c.redirect('/today', 303);
    }
    if (run.existing) await ctx.auth.flash(session, { message: 'A run is already in progress. Here it is. Stop it first to start another.' });
    return c.redirect(`/today?run=${run.id}`, 303);
  });

  app.post('/runs/:id/stop', async c => {
    await ctx.actions.stopRun(c.get('session'), c.req.param('id'));
    await ctx.auth.flash(c.get('session'), { message: 'Stopping. The current item finishes first.' });
    return c.redirect(`/today?run=${encodeURIComponent(c.req.param('id'))}`, 303);
  });
}
