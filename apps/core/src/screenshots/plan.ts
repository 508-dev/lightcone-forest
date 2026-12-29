export type ColorScheme = 'light' | 'dark';
export type DemoAccountKey =
  | 'anon'
  | 'reader'
  | 'fresh'
  | 'sourced'
  | 'unverified'
  | 'partial'
  | 'stale'
  | 'running'
  | 'failed'
  | 'stopped'
  | 'hostedTimezone'
  | 'hostedExtras'
  | 'hostedReady'
  | 'hostedBuilding'
  | 'hostedEmpty'
  | 'hostedBlocked'
  | 'thin'
  | 'consentPending'
  | 'admin';

export const DEFAULT_WIDTHS: readonly number[] = [360, 768, 1280];
export const DEFAULT_SCHEMES: readonly ColorScheme[] = ['light', 'dark'];
/** The wide tablet width the Settings pages are also captured at. */
const SETTINGS_WIDTHS: readonly number[] = [360, 768, 1280];
/** Open the "Tune themes" disclosure with the longest theme, so the rows are on screen. */
const OPEN_LONGEST_TUNE = `(() => {
  let best = null;
  let longest = 0;
  for (const tune of document.querySelectorAll('details.tune')) {
    let length = 0;
    for (const theme of tune.querySelectorAll('.theme')) length = Math.max(length, (theme.textContent || '').length);
    if (length > longest) { longest = length; best = tune; }
  }
  if (best) { best.open = true; best.scrollIntoView({ block: 'center' }); }
  return true;
})()`;

export interface DynamicRoutes {
  latestEditionId: string;
  /** An edition with no stories, one stored by the older renderer, one from before the phone iteration, and a thin edition from one quiet source. */
  emptyEditionId: string;
  legacyEditionId: string;
  olderEditionId: string;
  thinEditionId: string;
  /** The `?why=…#why-…` href of the first "Why is this here?" link in the latest edition. */
  whyHref: string;
  /** Public demo paths: a past day, a "Why?" entry, the latest left-out page, and the many-stories day. */
  demoPastPath: string;
  demoWhyHref: string;
  demoLeftOutPath: string;
  demoManyPath: string;
  feedbackPath: string;
  runningRunProgressPath: string;
  doneRunProgressPath: string;
  failedRunProgressPath: string;
  sourceUnsubscribePath: string;
  socialDisconnectPath: string;
  deviceRevokePath: string;
  feedReaderRevokePath: string;
  setupFirstRunPath: string;
  setupInvitePath: string;
  signupInvitePath: string;
  resetPath: string;
  adminAccountPath: string;
  consentAccountPath: string;
  editionUnsubscribeConfirmPath: string;
  editionUnsubscribeDonePath: string;
}

export interface ScreenshotTarget {
  /** Short group slug used in filenames (`page--state--width--scheme.png`) and `--only`. */
  page: string;
  /** Variant or state slug (e.g. `default`, `never-run`, `running`, `failed`, `trace-open`). */
  state: string;
  /** The exact Hono GET route pattern this target covers (checked by the coverage test). */
  route: string;
  /** Which demo account session to use (`anon` = signed out). */
  account: DemoAccountKey;
  /** Human-readable label shown on the contact sheet. */
  label: string;
  /** Resolve the concrete URL path for this target. */
  resolvePath: (routes: DynamicRoutes) => string;
  /** Also capture this target in the JavaScript-off pass. */
  jsOff?: boolean;
  /** Captured against a fresh empty database before demo seeding (e.g. `/setup`). */
  preSeed?: boolean;
  /** Optional browser expression evaluated after navigation (JS-on pass only) to open a UI state. */
  prepareJs?: string;
  /** Skip the in-page audit for this state (a page shown with its stylesheet removed breaks the layout rules on purpose). */
  audit?: false;
  /** A selector that must be inside the first screen once the state is set up (a link that has to scroll to its target). */
  expectInView?: string;
  /** Optional form POST made before navigating, so a flash error or saved confirmation is visible. */
  preparePost?: { path?: (routes: DynamicRoutes) => string; values: Record<string, string>; mergeForm?: boolean };
  /** Workspace settings applied in the scratch database for this shot only (restored afterwards). */
  settings?: Record<string, unknown>;
  /** Exact widths for this target, overriding the run's widths (used to always cover 768 px Settings and one 1280 no-JS state). */
  widths?: readonly number[];
}

/**
 * Every UI GET route that should be captured in a full screenshot run.
 * Order here is the order shown on the contact sheet.
 */
export const SCREENSHOT_TARGETS: readonly ScreenshotTarget[] = [
    { page: 'settings-index', state: 'reader', route: '/settings', account: 'reader', label: 'Settings index — reader', resolvePath: () => '/settings', widths: SETTINGS_WIDTHS },
    { page: 'settings-index', state: 'admin', route: '/settings', account: 'admin', label: 'Settings index — admin', resolvePath: () => '/settings', widths: SETTINGS_WIDTHS },
  {
    page: 'login',
    state: 'default',
    route: '/login',
    account: 'anon',
    label: 'Sign in',
    resolvePath: () => '/login',
  },
  {
    page: 'setup',
    state: 'first-run',
    route: '/setup',
    account: 'anon',
    label: 'First run — step 1: create workspace & admin account',
    resolvePath: (r) => r.setupFirstRunPath,
    preSeed: true,
  },
  {
    page: 'setup',
    state: 'invite',
    route: '/setup/:token',
    account: 'anon',
    label: 'Set password (invite link)',
    resolvePath: (r) => r.setupInvitePath,
  },
  {
    page: 'signup',
    state: 'invite',
    route: '/signup',
    account: 'anon',
    label: 'Create an account (invitation)',
    resolvePath: (r) => r.signupInvitePath,
  },
  {
    page: 'signup',
    state: 'legal',
    route: '/signup',
    account: 'anon',
    label: 'Create an account — terms and privacy policy linked',
    resolvePath: (r) => r.signupInvitePath,
  },
  {
    page: 'waitlist',
    state: 'default',
    route: '/waitlist',
    account: 'anon',
    label: 'Join the waitlist',
    resolvePath: () => '/waitlist',
  },
  {
    page: 'forgot-password',
    state: 'default',
    route: '/forgot-password',
    account: 'anon',
    label: 'Forgot password',
    resolvePath: () => '/forgot-password',
  },
  {
    page: 'reset',
    state: 'form',
    route: '/reset/:token',
    account: 'anon',
    label: 'Reset password',
    resolvePath: (r) => r.resetPath,
  },
  {
    page: 'today',
    state: 'done',
    route: '/today',
    account: 'reader',
    label: 'Today — ready (latest edition ready)',
    resolvePath: () => '/today',
    jsOff: true,
  },
  {
    page: 'today',
    state: 'partial',
    route: '/today',
    account: 'partial',
    label: 'Today — partial success (ready with warning)',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'stale',
    route: '/today',
    account: 'stale',
    label: 'Today — stale earlier edition (today not built yet)',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'never-run',
    route: '/today',
    account: 'fresh',
    label: 'Today — never run (no sources)',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'never-run-sources',
    route: '/today',
    account: 'sourced',
    label: 'Today — never run (with sources)',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'unverified',
    route: '/today',
    account: 'unverified',
    label: 'Today — unverified email address',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'running',
    route: '/today',
    account: 'running',
    label: 'Today — run in progress (with earlier edition)',
    resolvePath: () => '/today',
    jsOff: true,
  },
  {
    page: 'today',
    state: 'failed',
    route: '/today',
    account: 'failed',
    label: 'Today — failed enrichment step (reader, with earlier edition)',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'failed-log-open',
    route: '/today',
    account: 'failed',
    label: 'Today — failed build with the build log open',
    resolvePath: () => '/today',
    prepareJs: `(() => {
      const log = document.querySelector('details.today-failed-log');
      if (log) log.open = true;
      return true;
    })()`,
  },
  {
    page: 'today',
    state: 'failed-admin',
    route: '/today',
    account: 'admin',
    label: 'Today — failed step (admin)',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'stopped',
    route: '/today',
    account: 'stopped',
    label: 'Today — stopped (cancelled) run with earlier edition',
    resolvePath: () => '/today',
  },
  {
    page: 'today',
    state: 'empty-build',
    route: '/today',
    account: 'hostedEmpty',
    label: 'Today — first build found no stories yet (one quiet source)',
    resolvePath: () => '/today',
  },
  {
    page: 'hosted-onboarding',
    state: 'sources',
    route: '/start/sources',
    account: 'fresh',
    label: 'Hosted onboarding — step 1: choose your sources',
    resolvePath: () => '/start/sources',
  },
  {
    page: 'hosted-onboarding',
    state: 'timezone',
    route: '/start/timezone',
    account: 'hostedTimezone',
    label: 'Hosted onboarding — step 2: your time zone',
    resolvePath: () => '/start/timezone',
    jsOff: true,
  },
  {
    page: 'hosted-onboarding',
    state: 'extras',
    route: '/start/extras',
    account: 'hostedExtras',
    label: 'Hosted onboarding — step 3: optional extras (folded cards)',
    resolvePath: () => '/start/extras',
  },
  {
    page: 'hosted-onboarding',
    state: 'reentry',
    route: '/start',
    account: 'hostedExtras',
    label: 'Hosted onboarding — re-entry mid-way (/start lands on the next incomplete step)',
    resolvePath: () => '/start',
  },
  {
    page: 'hosted-onboarding',
    state: 'first-edition',
    route: '/start/first-edition',
    account: 'hostedReady',
    label: 'Hosted onboarding — step 4: ready for the first edition',
    resolvePath: () => '/start/first-edition',
  },
  {
    page: 'hosted-onboarding',
    state: 'billing-blocked',
    route: '/start/first-edition',
    account: 'hostedBlocked',
    label: 'Hosted onboarding — first edition blocked by billing',
    resolvePath: () => '/start/first-edition',
  },
  {
    page: 'hosted-onboarding',
    state: 'building',
    route: '/start/first-edition',
    account: 'hostedBuilding',
    label: 'Hosted onboarding — first edition building',
    resolvePath: () => '/start/first-edition',
  },
  {
    page: 'first-run',
    state: 'models',
    route: '/start/models',
    account: 'admin',
    label: 'First run — step 2: connect models (admin)',
    resolvePath: () => '/start/models',
  },
  {
    page: 'first-run',
    state: 'sources',
    route: '/start/sources',
    account: 'admin',
    label: 'First run — step 3: add sources (admin)',
    resolvePath: () => '/start/sources',
  },
  {
    page: 'first-run',
    state: 'schedule',
    route: '/start/schedule',
    account: 'admin',
    label: 'First run — step 4: set schedule (admin)',
    resolvePath: () => '/start/schedule',
  },
  {
    page: 'first-run',
    state: 'first-edition',
    route: '/start/first-edition',
    account: 'admin',
    label: 'First run — final step: make first edition (admin)',
    resolvePath: () => '/start/first-edition',
  },
  {
    page: 'run-progress',
    state: 'running',
    route: '/runs/:id/progress',
    account: 'running',
    label: 'Run progress (running fragment)',
    resolvePath: (r) => r.runningRunProgressPath,
  },
  {
    page: 'run-progress',
    state: 'done',
    route: '/runs/:id/progress',
    account: 'reader',
    label: 'Run progress (finished ready hero)',
    resolvePath: (r) => r.doneRunProgressPath,
  },
  {
    page: 'run-progress',
    state: 'failed',
    route: '/runs/:id/progress',
    account: 'failed',
    label: 'Run progress (finished failed hero)',
    resolvePath: (r) => r.failedRunProgressPath,
  },
  {
    page: 'editions',
    state: 'populated',
    route: '/editions',
    account: 'reader',
    label: 'All editions',
    resolvePath: () => '/editions',
  },
  {
    page: 'demo',
    state: 'latest',
    route: '/demo',
    account: 'anon',
    label: 'Public demo edition — latest',
    resolvePath: () => '/demo',
    jsOff: true,
  },
  {
    page: 'demo',
    state: 'past-day',
    route: '/demo/:day',
    account: 'anon',
    label: 'Public demo edition — a past day',
    resolvePath: (r) => r.demoPastPath,
  },
  {
    page: 'demo',
    state: 'tune-open',
    route: '/demo',
    account: 'anon',
    label: 'Public demo edition — "Tune themes" open on a long theme',
    resolvePath: () => '/demo',
    prepareJs: OPEN_LONGEST_TUNE,
  },
  {
    page: 'demo',
    state: 'many-stories',
    route: '/demo/:day',
    account: 'anon',
    label: 'Public demo edition — about 50 stories',
    resolvePath: (r) => r.demoManyPath,
  },
  {
    page: 'demo',
    state: 'why',
    route: '/demo',
    account: 'anon',
    label: 'Public demo edition — "Why?" entry followed',
    resolvePath: (r) => `/demo${r.demoWhyHref}`,
    expectInView: 'details.entry:target',
  },
  {
    page: 'demo',
    state: 'left-out',
    route: '/demo/:day/left-out',
    account: 'anon',
    label: 'Public demo — What was left out',
    resolvePath: (r) => r.demoLeftOutPath,
  },
  {
    page: 'demo',
    state: 'feedback-open',
    route: '/demo',
    account: 'anon',
    label: 'Public demo edition — a feedback explanation open',
    resolvePath: () => '/demo',
    prepareJs: `(() => {
      const details = document.querySelector('#edition details.vote-explain');
      if (details) { details.open = true; details.scrollIntoView({block: 'center'}); }
      return true;
    })()`,
  },
  {
    page: 'editions',
    state: 'empty',
    route: '/editions',
    account: 'fresh',
    label: 'All editions (empty)',
    resolvePath: () => '/editions',
  },
  {
    page: 'edition',
    state: 'default',
    route: '/editions/:id',
    account: 'reader',
    label: 'Daily edition (latest)',
    resolvePath: (r) => `/editions/${r.latestEditionId}`,
    jsOff: true,
  },
  {
    page: 'edition',
    state: 'tune-open',
    route: '/editions/:id',
    account: 'reader',
    label: 'Daily edition — "Tune themes" open on a long theme',
    resolvePath: (r) => `/editions/${r.latestEditionId}`,
    prepareJs: OPEN_LONGEST_TUNE,
  },
  {
    page: 'edition',
    state: 'why-open',
    route: '/editions/:id',
    account: 'reader',
    label: 'Daily edition — "Why is this here?" open on the first lead',
    resolvePath: (r) => `/editions/${r.latestEditionId}`,
    prepareJs: `(() => {
      const why = document.querySelector('article.lead details.why');
      if (why) { why.open = true; why.scrollIntoView({block: 'start'}); }
      return true;
    })()`,
  },
  {
    page: 'edition',
    state: 'why-target',
    route: '/editions/:id',
    account: 'reader',
    label: 'Daily edition — a "Why is this here?" link followed to its index entry',
    resolvePath: (r) => `/editions/${r.latestEditionId}`,
    expectInView: 'details.entry:target',
    prepareJs: `(() => {
      const link = document.querySelector('a.why-link');
      if (link) link.click();
      return true;
    })()`,
  },
  {
    page: 'edition',
    state: 'why-link',
    route: '/editions/:id',
    account: 'reader',
    label: 'Daily edition — a "Why is this here?" link without scripts: the entry is rendered open',
    resolvePath: (r) => `/editions/${r.latestEditionId}${r.whyHref}`,
    expectInView: 'details.entry:target',
    jsOff: true,
  },
  {
    page: 'edition',
    state: 'plain',
    route: '/editions/:id',
    account: 'reader',
    label: 'Daily edition with every stylesheet removed (what a feed reader sees)',
    resolvePath: (r) => `/editions/${r.latestEditionId}`,
    audit: false,
    prepareJs: `(() => {
      for (const node of document.querySelectorAll('link[rel="stylesheet"], style')) node.remove();
      return true;
    })()`,
  },
  {
    page: 'edition',
    state: 'trace-open',
    route: '/editions/:id',
    account: 'reader',
    label: 'Daily edition — build notes open',
    resolvePath: (r) => `/editions/${r.latestEditionId}`,
    prepareJs: `(() => {
      const trace = document.querySelector('details.trace');
      if (trace) {
        trace.open = true;
        for (const extra of trace.querySelectorAll(':scope > section > details')) {
          if (extra.querySelector('summary')?.textContent?.match(/^(Grouping|Social signals)/)) extra.open = true;
        }
      }
      return true;
    })()`,
  },
  {
    page: 'edition',
    state: 'empty',
    route: '/editions/:id',
    account: 'reader',
    label: 'An edition with no stories',
    resolvePath: (r) => `/editions/${r.emptyEditionId}`,
  },
  {
    page: 'edition',
    state: 'legacy',
    route: '/editions/:id',
    account: 'reader',
    label: 'An edition stored by the older renderer',
    resolvePath: (r) => `/editions/${r.legacyEditionId}`,
  },
  {
    page: 'edition',
    state: 'older',
    route: '/editions/:id',
    account: 'stale',
    label: 'An edition stored before the phone iteration (adapted at serve time)',
    resolvePath: (r) => `/editions/${r.olderEditionId}`,
  },
  {
    page: 'edition',
    state: 'thin',
    route: '/editions/:id',
    account: 'thin',
    label: 'Thin edition — one quiet source, one story',
    resolvePath: (r) => `/editions/${r.thinEditionId}`,
  },
  {
    page: 'left-out',
    state: 'default',
    route: '/editions/:id/left-out',
    account: 'reader',
    label: 'What was left out',
    resolvePath: (r) => `/editions/${r.latestEditionId}/left-out`,
  },
  {
    page: 'left-out',
    state: 'empty',
    route: '/editions/:id/left-out',
    account: 'reader',
    label: 'What was left out — nothing was',
    resolvePath: (r) => `/editions/${r.emptyEditionId}/left-out`,
  },
  {
    page: 'feedback',
    state: 'confirm',
    route: '/f/:token',
    account: 'anon',
    label: 'Feedback confirmation (signed link)',
    resolvePath: (r) => r.feedbackPath,
    jsOff: true,
  },
  {
    page: 'unsubscribe-edition',
    state: 'confirm',
    route: '/unsubscribe/edition/:token',
    account: 'anon',
    label: 'Turn off editions by email (confirmation)',
    resolvePath: (r) => r.editionUnsubscribeConfirmPath,
  },
  {
    page: 'unsubscribe-edition',
    state: 'done',
    route: '/unsubscribe/edition/:token',
    account: 'anon',
    label: 'Editions by email are off (result)',
    resolvePath: (r) => r.editionUnsubscribeDonePath,
  },
  {
    page: 'sources',
    state: 'populated',
    route: '/sources',
    account: 'reader',
    label: 'Sources (full)',
    resolvePath: () => '/sources',
  },
  {
    page: 'sources',
    state: 'empty',
    route: '/sources',
    account: 'fresh',
    label: 'Sources (empty)',
    resolvePath: () => '/sources',
  },
  {
    page: 'sources',
    state: 'folders-open',
    route: '/sources',
    account: 'reader',
    label: 'Sources — manage folders open',
    resolvePath: () => '/sources',
    prepareJs: `(()=>{const d=document.querySelector('.folder-manager'); if(d) d.open=true; return true})()`,
  },
  {
    page: 'social',
    state: 'populated',
    route: '/sources/social',
    account: 'reader',
    label: 'Social accounts',
    resolvePath: () => '/sources/social',
  },
  {
    page: 'social',
    state: 'empty',
    route: '/sources/social',
    account: 'fresh',
    label: 'Social accounts (empty)',
    resolvePath: () => '/sources/social',
  },
  {
    page: 'newsletters',
    state: 'populated',
    route: '/sources/newsletters',
    account: 'reader',
    label: 'Newsletters and forwarding',
    resolvePath: () => '/sources/newsletters',
  },
  {
    page: 'newsletters',
    state: 'empty',
    route: '/sources/newsletters',
    account: 'fresh',
    label: 'Newsletters (empty)',
    resolvePath: () => '/sources/newsletters',
  },
  // Newsletter forwarding. The harness gives the instance an inbound domain and seeds an address for two accounts:
  // `reader` has one with a received newsletter and a Gmail confirmation, `running` has one with nothing received.
  {
    page: 'forwarding',
    state: 'none',
    route: '/sources/newsletters',
    account: 'fresh',
    label: 'Forwarding: no address yet',
    resolvePath: () => '/sources/newsletters',
  },
  {
    page: 'forwarding',
    state: 'address',
    route: '/sources/newsletters',
    account: 'running',
    label: 'Forwarding: an address, nothing received',
    resolvePath: () => '/sources/newsletters',
  },
  {
    page: 'forwarding',
    state: 'confirmation',
    route: '/sources/newsletters',
    account: 'reader',
    label: 'Forwarding: recent messages and a confirmation message',
    resolvePath: () => '/sources/newsletters',
  },
  {
    page: 'forwarding-rotate',
    state: 'confirm',
    route: '/newsletters/forwarding/rotate',
    account: 'reader',
    label: 'Replace the forwarding address (confirmation)',
    resolvePath: () => '/newsletters/forwarding/rotate',
  },
  {
    page: 'forwarding-disable',
    state: 'confirm',
    route: '/newsletters/forwarding/disable',
    account: 'reader',
    label: 'Turn off forwarding (confirmation)',
    resolvePath: () => '/newsletters/forwarding/disable',
  },
  {
    page: 'source-unsubscribe',
    state: 'confirm',
    route: '/sources/:id/unsubscribe',
    account: 'reader',
    label: 'Unsubscribe confirmation',
    resolvePath: (r) => r.sourceUnsubscribePath,
  },
  {
    page: 'social-disconnect',
    state: 'confirm',
    route: '/social/:id/disconnect',
    account: 'reader',
    label: 'Disconnect social account confirmation',
    resolvePath: (r) => r.socialDisconnectPath,
  },
  {
    page: 'settings-edition',
    state: 'default',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition',
    resolvePath: () => '/settings/edition',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-edition',
    state: 'menu-open',
    route: '/settings/edition',
    account: 'admin',
    label: 'Settings — admin menu open on phones',
    resolvePath: () => '/settings/edition',
    prepareJs: `(()=>{const m=document.querySelector('.subnav--menu .subnav-menu'); if(m) m.open=true; return true})()`,
    widths: [360],
  },
  {
    page: 'settings-edition',
    state: 'preview-open',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition — preview open',
    resolvePath: () => '/settings/edition',
    prepareJs: `(()=>{const d=[...document.querySelectorAll('details.disclosure')].find(x=>x.querySelector('summary')?.textContent?.includes('Preview an edition')); if(d) d.open=true; return true})()`,
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-edition',
    state: 'preview-result',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition — preview result',
    resolvePath: () => '/settings/edition',
    preparePost: { path: () => '/settings/edition/preview', values: { day: '2026-12-18' } },
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-edition',
    state: 'empty',
    route: '/settings/edition',
    account: 'fresh',
    label: 'Edition (empty workspace)',
    resolvePath: () => '/settings/edition',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-edition',
    state: 'admin',
    route: '/settings/edition',
    account: 'admin',
    label: 'Settings — admin sees both groups (menu closed on phones)',
    resolvePath: () => '/settings/edition',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-edition',
    state: 'tabs',
    route: '/settings/edition',
    account: 'admin',
    label: 'Settings — admin tabs at 1280 px',
    resolvePath: () => '/settings/edition',
    jsOff: true,
    widths: [1280],
  },
  {
    page: 'settings-edition',
    state: 'customised',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition — every section customised',
    resolvePath: () => '/settings/edition',
    widths: SETTINGS_WIDTHS,
    settings: { 'edition.section_weights': { 'Hacker News': 2, Science: 0.5, 'Open source': 2, Cities: 0.5, Policy: 2, Newsletters: 0.5, Reddit: 2 } },
  },
  {
    page: 'settings-edition',
    state: 'custom',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition — a custom section weight',
    resolvePath: () => '/settings/edition',
    widths: SETTINGS_WIDTHS,
    settings: { 'edition.section_weights': { Science: 2.5 } },
  },
  {
    page: 'settings-edition',
    state: 'error',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition — exact weight error',
    resolvePath: () => '/settings/edition',
    preparePost: { path: () => '/settings/edition', values: { 'weight:Science': '-1' }, mergeForm: true },
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-edition',
    state: 'advanced-open',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition — exact weights open',
    resolvePath: () => '/settings/edition',
    prepareJs: `(()=>{const d=[...document.querySelectorAll('details.disclosure')].find(x=>x.querySelector('summary')?.textContent?.includes('Exact weights')); if(d) d.open=true; return true})()`,
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-edition',
    state: 'reader',
    route: '/settings/edition',
    account: 'reader',
    label: 'Edition — reader',
    resolvePath: () => '/settings/edition',
    jsOff: true,
    widths: [360, 1280],
  },
  {
    page: 'settings-interests',
    state: 'default',
    route: '/settings/interests',
    account: 'reader',
    label: 'Interests & filter file',
    resolvePath: () => '/settings/interests',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-interests',
    state: 'empty',
    route: '/settings/interests',
    account: 'fresh',
    label: 'Interests & filter file (empty)',
    resolvePath: () => '/settings/interests',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-interests',
    state: 'reader',
    route: '/settings/interests',
    account: 'reader',
    label: 'Interests — reader',
    resolvePath: () => '/settings/interests',
    jsOff: true,
    widths: [360, 1280],
  },
  {
    page: 'settings-models',
    state: 'admin',
    route: '/settings/models',
    account: 'admin',
    label: 'Models (instance admin)',
    resolvePath: () => '/settings/models',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-instance',
    state: 'admin',
    route: '/settings/instance',
    account: 'admin',
    label: 'Instance settings (instance admin)',
    resolvePath: () => '/settings/instance',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-instance',
    state: 'legal',
    route: '/settings/instance',
    account: 'admin',
    label: 'Instance settings — Legal section',
    resolvePath: () => '/settings/instance#legal',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'consent-notice',
    state: 'default',
    route: '/consent',
    account: 'consentPending',
    label: 'Version-change notice — terms and privacy policy',
    resolvePath: () => '/consent',
  },
  {
    page: 'admin-waitlist',
    state: 'admin',
    route: '/admin/waitlist',
    account: 'admin',
    label: 'Waitlist (instance admin)',
    resolvePath: () => '/admin/waitlist',
  },
  {
    page: 'settings-delivery',
    state: 'default',
    route: '/settings/delivery',
    account: 'reader',
    label: 'Delivery: when your edition is built, editions by email and feed reader',
    resolvePath: () => '/settings/delivery',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-delivery',
    state: 'email-on',
    route: '/settings/delivery',
    account: 'running',
    label: 'Delivery — editions by email on',
    resolvePath: () => '/settings/delivery#edition-mail',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-delivery',
    state: 'email-disabled',
    route: '/settings/delivery',
    account: 'unverified',
    label: 'Delivery — editions by email unavailable with reason',
    resolvePath: () => '/settings/delivery#edition-mail',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-delivery',
    state: 'email-notice',
    route: '/settings/delivery',
    account: 'failed',
    label: 'Delivery — edition email turned off notice',
    resolvePath: () => '/settings/delivery#edition-mail',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-delivery',
    state: 'empty',
    route: '/settings/delivery',
    account: 'fresh',
    label: 'Delivery (fresh workspace)',
    resolvePath: () => '/settings/delivery',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-delivery',
    state: 'errors',
    route: '/settings/delivery',
    account: 'reader',
    label: 'Delivery — schedule form with an error',
    resolvePath: () => '/settings/delivery#my-schedule',
    preparePost: { path: () => '/settings/delivery/schedule', values: { enabled: '1', time: '25:99' } },
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-delivery',
    state: 'saved',
    route: '/settings/delivery',
    account: 'reader',
    label: 'Delivery — saved confirmation',
    resolvePath: () => '/settings/delivery#my-schedule',
    preparePost: { path: () => '/settings/delivery/schedule', values: { enabled: '1', time: '06:30' } },
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-usage',
    state: 'populated',
    route: '/settings/usage',
    account: 'reader',
    label: 'Usage (hosted plan limits)',
    resolvePath: () => '/settings/usage',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-usage',
    state: 'empty',
    route: '/settings/usage',
    account: 'fresh',
    label: 'Usage (fresh workspace)',
    resolvePath: () => '/settings/usage',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'settings-schedule',
    state: 'admin',
    route: '/settings/schedule',
    account: 'admin',
    label: 'Instance schedule (instance admin)',
    resolvePath: () => '/settings/schedule',
    widths: SETTINGS_WIDTHS,
  },
  {
    page: 'devices',
    state: 'default',
    route: '/account/devices',
    account: 'reader',
    label: 'Devices (under Account)',
    resolvePath: () => '/account/devices',
  },
  {
    page: 'devices',
    state: 'empty',
    route: '/account/devices',
    account: 'fresh',
    label: 'Devices (empty, under Account)',
    resolvePath: () => '/account/devices',
  },
  {
    page: 'device-revoke',
    state: 'confirm',
    route: '/account/devices/:id/revoke',
    account: 'reader',
    label: 'Revoke device confirmation',
    resolvePath: (r) => r.deviceRevokePath,
  },
  {
    page: 'feed-reader-revoke',
    state: 'confirm',
    route: '/feed-reader/:id/revoke',
    account: 'reader',
    label: 'Revoke feed reader confirmation',
    resolvePath: (r) => r.feedReaderRevokePath,
  },
  {
    page: 'account',
    state: 'default',
    route: '/account',
    account: 'reader',
    label: 'Account (change password)',
    resolvePath: () => '/account',
  },
  {
    page: 'billing',
    state: 'active',
    route: '/settings/billing',
    account: 'reader',
    label: 'Billing — active subscription',
    resolvePath: () => '/settings/billing',
  },
  {
    page: 'billing',
    state: 'subscribe',
    route: '/settings/billing',
    account: 'unverified',
    label: 'Billing — subscribe',
    resolvePath: () => '/settings/billing',
  },
  {
    page: 'console-billing',
    state: 'account',
    route: '/admin/accounts/:id',
    account: 'admin',
    label: 'Operator console — billing state and comp action',
    resolvePath: (r) => r.adminAccountPath,
  },
  {
    page: 'account',
    state: 'empty',
    route: '/account',
    account: 'fresh',
    label: 'Account (fresh)',
    resolvePath: () => '/account',
  },
  {
    page: 'console',
    state: 'overview',
    route: '/admin',
    account: 'admin',
    label: 'Operator console (overview, including the legal consent count)',
    resolvePath: () => '/admin',
  },
  {
    page: 'console',
    state: 'consent',
    route: '/admin/accounts/:id',
    account: 'admin',
    label: 'Operator console — accepted legal versions and dates',
    resolvePath: (r) => r.consentAccountPath,
  },
  {
    page: 'console',
    state: 'accounts',
    route: '/admin/accounts',
    account: 'admin',
    label: 'Operator console (accounts)',
    resolvePath: () => '/admin/accounts',
  },
  {
    page: 'console',
    state: 'account',
    route: '/admin/accounts/:id',
    account: 'admin',
    label: 'Operator console (one account)',
    resolvePath: (r) => r.adminAccountPath,
  },
  {
    page: 'components',
    state: 'default',
    route: '/admin/components',
    account: 'admin',
    label: 'Components (every component, every state)',
    resolvePath: () => '/admin/components',
  },
  {
    page: 'account-delete',
    state: 'default',
    route: '/settings/account/delete',
    account: 'reader',
    label: 'Delete account',
    resolvePath: () => '/settings/account/delete',
  },
];

/**
 * GET routes registered on the Hono app that are deliberately excluded from screenshots,
 * each with an explicit reason verified by `screenshots-coverage.test.ts`.
 */
export const EXCLUDED_ROUTES: Readonly<Record<string, string>> = {
  '/': 'Redirects immediately to /today (303).',
  '/healthz': 'JSON liveness probe, not an HTML UI page.',
  '/readyz': 'JSON readiness probe, not an HTML UI page.',
  '/metrics': 'Prometheus text metrics endpoint, not an HTML UI page.',
  '/robots.txt': 'Plain-text crawler opt-out (or a 404 when indexing is allowed), not an HTML UI page.',
  '/favicon.ico': 'Static icon asset, not an HTML UI page.',
  '/static/app.css': 'Static CSS asset, not an HTML UI page.',
  '/static/app.js': 'Static client script asset, not an HTML UI page.',
  '/static/fonts/:file': 'Self-hosted font file (woff2), not an HTML UI page.',
  '/feeds/:token/editions.atom': 'Atom XML feed for feed readers, not an HTML UI page.',
  '/feeds/:token/editions.json': 'JSON Feed document for feed readers, not an HTML UI page.',
  '/sources/export-opml': 'OPML file download attachment, not an HTML UI page.',
  '/settings/interests/export': 'JSON filter file download attachment, not an HTML UI page.',
  '/settings/export': 'ZIP export download attachment, not an HTML UI page.',
  '/sources/add': 'Transient feed-discovery draft page that redirects to /sources without a live external fetch.',
  '/sources/import': 'Transient post-upload OPML import results page that requires a prior POST upload.',
  '/devices': 'Legacy connected-devices URL redirects to /account/devices.',
  '/sources/devices': 'Moved Sources devices URL redirects to /account/devices.',
  '/social': 'Legacy social URL redirects to /sources/social.',
  '/newsletters': 'Legacy newsletters URL redirects to /sources/newsletters.',
  '/feed-reader': 'Legacy feed-reader URL redirects to /settings/delivery#feed-reader.',
  '/sources/feed-reader': 'Moved feed-reader URL redirects to /settings/delivery#feed-reader.',
  '/settings/my-schedule': 'Moved my-schedule URL redirects to /settings/delivery#my-schedule.',
  '/devices/:id/revoke': 'Moved device revoke confirmation redirects to /account/devices/:id/revoke.',
  '/social/:id/lists': 'Queries a live Bluesky or Mastodon API endpoint, which is blocked in the offline harness.',
  '/verify/:token': 'Email verification page requires a live one-time token sent by mail; not part of the seeded demo.',
  '/verify/resend': 'Public resend-verification form needs mail configured and an unverified account; not in the demo.',
  '/waitlist/confirm/:token': 'Waitlist confirmation page requires a live one-time token sent by mail; not part of the seeded demo.',
  '/waitlist/remove/:token': 'Waitlist removal page requires a live removal token from a waitlist mail; not part of the seeded demo.',
  '/api/v1/stripe/webhook': 'Stripe webhook endpoint (POST only), not an HTML UI page.',
  '/demo/*': 'Catch-all 404 for unknown paths under /demo, not an HTML UI page.',
};

/** The only states that skip the in-page audit, each with its reason. */
export const AUDIT_EXCEPTIONS: Readonly<Record<string, string>> = {
  'edition/plain': 'The state removes every stylesheet on purpose, so layout and style checks do not apply.',
};

/** Whether the in-page audit runs for this target; JavaScript-off passes never run it. */
export function shouldAudit(target: ScreenshotTarget, jsEnabled: boolean): boolean {
  if (!jsEnabled) return false;
  if (target.audit === false) {
    if (!AUDIT_EXCEPTIONS[`${target.page}/${target.state}`]) throw new Error(`Missing audit exception reason for ${target.page}/${target.state}`);
    return false;
  }
  return true;
}

/** Exact filename format required by #9: `page--state--width--scheme.png`. */
export function screenshotFilename(page: string, state: string, width: number, scheme: ColorScheme): string {
  return `${page}--${state}--${width}--${scheme}.png`;
}

export interface CoverageReport {
  missing: string[];
  unknownTargets: string[];
  unknownExcluded: string[];
  overlapping: string[];
}

/**
 * Known Hono `app.use(...)` middleware wildcard patterns (`method === 'ALL'`).
 * Any other `ALL` route (for example `app.all('/new-page', ...)` or a new wildcard)
 * is treated as GET-capable and must be either captured or explicitly excluded.
 */
export const KNOWN_MIDDLEWARE_PATTERNS: ReadonlySet<string> = new Set(['/*', '/setup/*']);

/**
 * Extract every GET-capable route path from Hono's `app.routes`.
 *
 * Hono flattens sub-apps mounted via `app.route(...)` into `app.routes`, records
 * `app.get(...)` and `app.on(['GET', ...], ...)` with `method === 'GET'`, and
 * records `app.all(...)` with `method === 'ALL'`.
 *
 * Limitation: an HTML response dynamically dispatched solely from inside a `/*`
 * middleware or `app.notFound(...)` without registering a route path cannot be
 * enumerated statically from `app.routes`.
 */
export function extractGetCapableRoutes(
  routes: ReadonlyArray<{ method: string; path: string }>,
): string[] {
  return [
    ...new Set(
      routes
        .filter((r) => (r.method === 'GET' || r.method === 'ALL') && !KNOWN_MIDDLEWARE_PATTERNS.has(r.path))
        .map((r) => r.path),
    ),
  ].sort();
}

/** Verify every live GET-capable route is either in `SCREENSHOT_TARGETS` or in `EXCLUDED_ROUTES`. */
export function checkRouteCoverage(getRoutes: readonly string[]): CoverageReport {
  const live = new Set(getRoutes);
  const covered = new Set(SCREENSHOT_TARGETS.map((t) => t.route));
  const excluded = new Set(Object.keys(EXCLUDED_ROUTES));

  const missing = [...live].filter((r) => !covered.has(r) && !excluded.has(r)).sort();
  const unknownTargets = [...covered].filter((r) => !live.has(r)).sort();
  const unknownExcluded = [...excluded].filter((r) => !live.has(r)).sort();
  const overlapping = [...covered].filter((r) => excluded.has(r)).sort();

  return { missing, unknownTargets, unknownExcluded, overlapping };
}
