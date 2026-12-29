import type { Hono } from 'hono';
import type { Session } from '../../login-auth.ts';
import {
  ACCOUNT_SORTS, accountConsentRecords, accountView, actionLog, billingCleanupFailures, consentCounts, demoConsoleStatus, errorSummary24h, feedHealthCounts,
  getAccount, limitHits24h, listAccounts, listWaitlistEntries, modelErrors24h, queueDepth, runsLast24h, sharedFeedHosts,
  type AccountSort,
} from '../../console/queries.ts';
import { loadLegalSettings } from '../../legal/settings.ts';
import { accountsCsv, assignAccountPlan, logAdminAction, suspendAccount, unsuspendAccount } from '../../console/actions.ts';
import { blockedHosts } from '../../enrich/host-limit.ts';
import { listPlans } from '../../quotas.ts';
import { billingConfigSummary } from '../../billing/config.ts';
import { formatBillingDate, formatBillingDay, loadBillingSettings } from '../../billing/settings.ts';
import { demoSettingsView } from '../../instance/demo.ts';
import { setWorkspaceComp } from '../../billing/actions.ts';
import { UiForbidden, UiNotFound } from './system-actions.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { escape, fieldError, html, invalid, join, notices, page, raw, type Html } from './html.ts';
import { localTimeShort } from './time.ts';
import { dayInWords } from '../../edition/day.ts';
import { waitlistAddressMessage } from '../../signup/waitlist.ts';

const PAGE_SIZE = 25;
const number = (value: number) => new Intl.NumberFormat('en-GB').format(value);
const SORT_LABELS: Record<AccountSort, string> = {
  email: 'Email', created: 'Created', plan: 'Plan', last_edition: 'Last edition',
  workspaces: 'Workspaces', suspended: 'Status', last_sign_in: 'Last sign-in',
};
const ACTION_WORDS: Record<string, string> = {
  suspend: 'Suspended account', unsuspend: 'Unsuspended account', plan_assign: 'Assigned plan', export: 'Exported accounts CSV',
  waitlist_invite: 'Invited waitlist entries', waitlist_remove: 'Removed waitlist entry',
  billing_comp: 'Comped workspace', billing_uncomp: 'Uncomped workspace',
};

const MAX_PAGE = 1_000_000;
interface ListQuery { search: string; sort: AccountSort; dir: 'asc' | 'desc'; page: number; pageError?: string }

function parseListQuery(query: Record<string, string | undefined>): ListQuery {
  const search = (query.q ?? '').trim().slice(0, 320);
  const sort = (ACCOUNT_SORTS as readonly string[]).includes(query.sort ?? '') ? query.sort as AccountSort : 'email';
  const dir = query.dir === 'desc' ? 'desc' as const : 'asc' as const;
  const rawPage = query.page ?? '';
  let page = 1;
  let pageError: string | undefined;
  if (rawPage !== '') {
    if (!/^\d+$/.test(rawPage) || Number(rawPage) < 1 || Number(rawPage) > MAX_PAGE) {
      pageError = `Page must be a whole number from 1 to ${MAX_PAGE}.`;
    } else {
      page = Number(rawPage);
    }
  }
  return { search, sort, dir, page, ...(pageError ? { pageError } : {}) };
}

function listPath(q: Pick<ListQuery, 'search' | 'sort' | 'dir'> & { page?: number }): string {
  const params = new URLSearchParams();
  if (q.search) params.set('q', q.search);
  params.set('sort', q.sort);
  params.set('dir', q.dir);
  if (q.page && q.page > 1) params.set('page', String(q.page));
  return `/admin/accounts?${params.toString()}`;
}

function consoleNav(active: 'overview' | 'accounts' | 'waitlist'): Html {
  return html`<nav class="subnav" aria-label="Operator console"><ul>
    <li><a href="/admin" ${active === 'overview' ? html`aria-current="page"` : html``}>Overview</a></li>
    <li><a href="/admin/accounts" ${active === 'accounts' ? html`aria-current="page"` : html``}>Accounts</a></li>
    <li><a href="/admin/waitlist" ${active === 'waitlist' ? html`aria-current="page"` : html``}>Waitlist</a></li>
    <li><a href="/admin/components">Components</a></li>
  </ul></nav>`;
}

function formatBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'Unavailable';
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(2)} TB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} bytes`;
}


async function requireAdmin(ctx: UiContext, session: Session): Promise<void> {
  if (!await ctx.actions.isAdmin(session)) throw new UiForbidden();
}

function sortHeader(q: ListQuery, sort: AccountSort, label: string): Html {
  const nextDir = q.sort === sort && q.dir === 'asc' ? 'desc' : 'asc';
  const current = q.sort === sort ? (q.dir === 'asc' ? ' ↑' : ' ↓') : '';
  return html`<a href="${listPath({ search: q.search, sort, dir: nextDir })}">${label}${current}</a>`;
}

const emailBreaks = (email: string) => escape(email).replace(/([@.])/g, '$1<wbr>');

export function consoleRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const db = ctx.systemDb;

  app.get('/admin', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const flash = await ctx.auth.takeFlash(session);
    const legalSettings = await loadLegalSettings(db);
    const now = ctx.actions.now();
    const [queue, runs, feeds, hostRows, errors, errorGroups, dbBytes, actions, disk, limitHits, billingConfig, billingSettings, cleanupFailures, consents, demo] = await Promise.all([
      queueDepth(db), runsLast24h(db), feedHealthCounts(db), sharedFeedHosts(db),
      modelErrors24h(db), errorSummary24h(db, now), ctx.actions.consoleDatabaseSize(), actionLog(db, { limit: 50 }), ctx.actions.consoleDiskFree(),
      limitHits24h(db, now), billingConfigSummary(db), loadBillingSettings(db), billingCleanupFailures(db, now), consentCounts(db, legalSettings),
      demoConsoleStatus(db),
    ]);
    const demoBase = demo;
    const demoEnabled = demoBase ? (await demoSettingsView(db)).selected === demoBase.id : false;
    const demoView = demoBase ? { ...demoBase, enabled: demoEnabled } : null;
    const blocked = blockedHosts();
    // A host is named only with shared-source evidence and either at least 3 workspaces following
    // a shared source on it or evidence reached through Hacker News (public). Everything else is
    // only counted. Personal-source evidence never names a host.
    const hostWorkspaces = new Map(hostRows.map(row => [row.host, row.workspaces]));
    const hnHosts = new Set(blocked.filter(host => host.shared && host.hn).map(host => host.host));
    const namedHosts = hostRows.filter(row => row.workspaces >= 3 || hnHosts.has(row.host));
    const otherHostCount = hostRows.length - namedHosts.length;
    // Hosts known only from personal-source evidence are never named or counted.
    const sharedBlocked = blocked.filter(host => host.shared);
    const namedBlocked = sharedBlocked.filter(host => host.hn || (hostWorkspaces.get(host.host) ?? 0) >= 3);
    const otherBlockedCount = sharedBlocked.length - namedBlocked.length;
    const actionRows = actions.map(row => {
      const detail = row.detail && typeof row.detail === 'object' ? row.detail as { plan?: unknown; rows?: unknown; searched?: unknown; invited?: unknown; failed?: unknown; oldest?: unknown } : {};
      const what = ACTION_WORDS[row.action] ?? row.action;
      const details = row.action === 'plan_assign' && typeof detail.plan === 'string' ? html` plan ${detail.plan}`
        : row.action === 'export' ? html`${detail.searched === true ? ' (search used)' : ''}${typeof detail.rows === 'number' ? ` (${detail.rows} rows)` : ''}`
        : row.action === 'waitlist_invite' ? html`${typeof detail.invited === 'number' ? ` (${detail.invited} invited` : ''}${typeof detail.failed === 'number' && detail.failed > 0 ? `, ${detail.failed} failed` : ''}${typeof detail.invited === 'number' ? ')' : ''}`
        : row.action === 'waitlist_remove' ? html` (1 removed)` : html``;
      const who = row.actor_email ?? (row.source === 'cli' ? 'Operator (CLI)' : 'Former account');
      const account = row.action.startsWith('waitlist_') ? 'Waitlist'
        : row.target_email ?? (row.action === 'export' ? 'All accounts' : 'Deleted account');
      return html`<tr><td data-label="When">${localTimeShort(row.created_at, 'UTC')}</td><td data-label="Who">${who}</td><td data-label="What">${what}${details}</td><td data-label="Account">${account}</td><td data-label="Note">${row.note ?? ''}</td></tr>`;
    });
    return c.html(page('Operator console', html`${consoleNav('overview')}${notices(flash)}
      <p>One place for accounts, plan usage, and instance health. It shows counts, dates, statuses, and account emails only,
        never what readers read. Times are UTC. <a href="/admin/accounts">Manage accounts</a>.</p>
      <section class="section" id="demo-edition" aria-labelledby="demo-edition-heading"><h2 id="demo-edition-heading">Demo edition</h2>
        ${demoView ? html`<dl class="kv">
          <div><dt>Workspace</dt><dd>Demo — ${demoView.name} (<code>${demoView.slug}</code>)</dd></div>
          <div><dt>Public pages</dt><dd>${demoView.enabled ? 'On at /demo' : 'Off'}</dd></div>
          <div><dt>Latest edition</dt><dd>${demoView.latest_period ? dayInWords(demoView.latest_period) : 'None yet'}</dd></div>
          <div><dt>Last built</dt><dd>${localTimeShort(demoView.latest_edition_at, 'UTC')}</dd></div>
        </dl><p>The demo is a workspace built from shared sources only. Its database triggers refuse any sign-in account, session, setup token, extra user, or membership, so it has no sign-in; it is exempt from billing, quotas, and the signup cap, and is not counted as a reader or in pending consent.</p>`
        : html`<p>No demo workspace exists. Create one with <code>pnpm lf demo init</code>, then turn it on under <a href="/settings/instance#demo">Settings → Instance → Demo edition</a>.</p>`}
      </section>
      <section class="section" id="health-queue" aria-labelledby="health-queue-heading"><h2 id="health-queue-heading">Queue</h2>
        ${queue.rows.length ? html`<table class="table"><caption>Waiting jobs by task</caption>
          <thead><tr><th scope="col">Task</th><th scope="col">Waiting</th><th scope="col">Oldest waiting</th></tr></thead>
          <tbody>${join(queue.rows.map(row => html`<tr><th scope="row">${row.task}</th><td class="num" data-label="Waiting">${row.waiting}</td><td data-label="Oldest waiting">${localTimeShort(row.oldest_at, 'UTC')}</td></tr>`))}</tbody>
        </table>` : html`<div class="notice"><p>No waiting jobs.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Open accounts</a></p></div>`}
        <p>Oldest waiting job: ${queue.oldest ? html`${queue.oldest.task}, waiting since ${localTimeShort(queue.oldest.at, 'UTC')}` : html`none`}.</p>
      </section>
      <section class="section" id="health-runs" aria-labelledby="health-runs-heading"><h2 id="health-runs-heading">Runs in the last 24 hours</h2>
        ${runs.length ? html`<table class="table"><caption>Pipeline runs by status</caption>
          <thead><tr><th scope="col">Status</th><th scope="col">Runs</th></tr></thead>
          <tbody>${join(runs.map(row => html`<tr><th scope="row">${row.status}</th><td class="num" data-label="Runs">${row.count}</td></tr>`))}</tbody>
        </table>` : html`<div class="notice"><p>No runs in the last 24 hours.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Open accounts</a></p></div>`}
      </section>
      <section class="section" id="health-feeds" aria-labelledby="health-feeds-heading"><h2 id="health-feeds-heading">Feeds</h2>
        <p>${feeds.failing} failing, ${feeds.paused} paused.</p>
        <p>Shared feed hosts (personal feed URLs and hosts are never shown). A host is named only when at least 3 workspaces
          follow a source on it, or when it was reached through Hacker News; other hosts are counted only:</p>
        ${namedHosts.length ? html`<ul>${join(namedHosts.map(host => html`<li>${host.host}</li>`))}</ul>` : html`<div class="notice"><p>${hostRows.length ? 'No named shared feed hosts.' : 'No shared feed hosts.'}</p><p class="actions"><a class="btn btn--text btn--sm" href="/settings/instance">Open Instance settings</a></p></div>`}
        ${otherHostCount ? html`<p>${otherHostCount} other host${otherHostCount === 1 ? '' : 's'}.</p>` : html``}
      </section>
      <section class="section" id="health-models" aria-labelledby="health-models-heading"><h2 id="health-models-heading">Model errors in the last 24 hours</h2>
        ${errors.length ? html`<table class="table"><caption>Model errors by code</caption>
          <thead><tr><th scope="col">Code</th><th scope="col">Errors</th></tr></thead>
          <tbody>${join(errors.map(row => html`<tr><th scope="row">${row.code}</th><td class="num" data-label="Errors">${row.count}</td></tr>`))}</tbody>
        </table>` : html`<div class="notice"><p>No model errors in the last 24 hours.</p><p class="actions"><a class="btn btn--text btn--sm" href="/settings/models">Open Models</a></p></div>`}
      </section>
      <section class="section" id="health-blocked" aria-labelledby="health-blocked-heading"><h2 id="health-blocked-heading">Blocked hosts</h2>
        <p>Blocked hosts are remembered only by this core process; the list can be empty with the job runner off or before any
          request is made. A host is named only when shared-source evidence (never a personal source) crosses the threshold and
          at least 3 workspaces follow a source on the host, or it was reached through Hacker News; other shared hosts are
          counted only, and hosts known only from personal sources are neither named nor counted.</p>
        ${namedBlocked.length ? html`<table class="table"><caption>Hosts currently blocked or refused</caption>
          <thead><tr><th scope="col">Host</th><th scope="col">Reason</th><th scope="col">Until</th></tr></thead>
          <tbody>${join(namedBlocked.map(host => html`<tr><th scope="row">${host.host}</th><td data-label="Reason">${host.reason}</td><td data-label="Until">${localTimeShort(new Date(host.until), 'UTC')}</td></tr>`))}</tbody>
        </table>` : html`<div class="notice"><p>${blocked.length ? 'No named blocked hosts.' : 'No hosts are currently blocked.'}</p><p class="actions"><a class="btn btn--text btn--sm" href="/settings/instance">Open Instance settings</a></p></div>`}
        ${otherBlockedCount ? html`<p>${otherBlockedCount} other host${otherBlockedCount === 1 ? '' : 's'}.</p>` : html``}
      </section>
      <section class="section" id="health-limits" aria-labelledby="health-limits-heading"><h2 id="health-limits-heading">Signup and global mail caps in the last 24 hours</h2>
        <p>Counts of requests refused by the global signup cap and by each mail kind's global hourly cap. No addresses are stored.</p>
        ${limitHits.length ? html`<table class="table"><caption>Cap hits in the last 24 hours</caption>
          <thead><tr><th scope="col">Cap</th><th scope="col">Hits</th><th scope="col">Last hit</th></tr></thead>
          <tbody>${join(limitHits.map(row => html`<tr><th scope="row">${row.kind === 'signup-cap' ? 'Signup cap' : row.kind.startsWith('mail-cap:') ? `Global mail cap: ${row.kind.slice('mail-cap:'.length)}` : row.kind}</th><td>${row.count}</td><td>${localTimeShort(row.last_at, 'UTC')}</td></tr>`))}</tbody>
        </table>` : html`<div class="notice"><p>No signup or global mail caps were hit in the last 24 hours.</p><p class="actions"><a class="btn btn--text btn--sm" href="/settings/instance">Open Instance settings</a></p></div>`}
      </section>
      <section class="section" id="billing" aria-labelledby="billing-heading"><h2 id="billing-heading">Billing</h2>
        <p>Stripe billing is <strong>${billingConfig.configured ? 'on' : 'off'}</strong>${billingConfig.configured ? '' : billingConfig.featureOn ? ' (Stripe keys are missing from the environment or the API base URL is invalid)' : ' (the billing feature is off)'}.</p>
        <dl class="kv">
          <div><dt>Paid plan</dt><dd>${billingSettings.paidPlan}</dd></div>
          <div><dt>Grace period</dt><dd>${billingSettings.graceDays} days</dd></div>
          <div><dt>Paused period</dt><dd>${billingSettings.pausedDays} days</dd></div>
          <div><dt>Deletion warning</dt><dd>${billingSettings.deletionWarningDays} days before deletion</dd></div>
          <div><dt>Free beta</dt><dd>${billingSettings.freeUntil ? html`Until ${formatBillingDay(new Date(`${billingSettings.freeUntil}T00:00:00.000Z`))} (ends ${formatBillingDate(new Date(`${billingSettings.freeUntil}T00:00:00.000Z`))})` : 'Off'}</dd></div>
          <div><dt>Trial</dt><dd>${billingSettings.trialDays > 0 ? `${billingSettings.trialDays} days for new workspaces` : 'Off'}</dd></div>
          <div><dt>Failed cleanup jobs (24 hours)</dt><dd>${cleanupFailures}</dd></div>
        </dl>
        <p>Periods, the paid plan, the free beta date, and trial days are set under <a href="/settings/instance#billing-settings">Settings → Instance</a>. Each workspace's state is on its account page.</p>
      </section>
      <section class="section" id="health-consent" aria-labelledby="health-consent-heading"><h2 id="health-consent-heading">Legal consent</h2>
        ${consents.configured ? html`<dl class="kv">
          ${join(consents.documents.map(document => html`<div><dt>${document.document === 'terms' ? 'Terms of use' : 'Privacy policy'}</dt><dd>${document.version}</dd></div>`))}
          <div><dt>Readers who have not accepted the current versions</dt><dd>${consents.pending} of ${consents.total}</dd></div>
        </dl>
        <p>Admins are exempt from the block and are not counted here. Accepted versions and dates are on each account page.</p>`
        : html`<p>Legal documents are not configured, so no consent is shown or recorded.</p>`}
        <p>Versions and URLs are set under <a href="/settings/instance#legal">Settings → Instance → Legal</a>.</p>
      </section>
      <section class="section" id="health-storage" aria-labelledby="health-storage-heading"><h2 id="health-storage-heading">Storage</h2>
        <p>Disk free: ${formatBytes(disk.freeBytes)}${disk.totalBytes !== null ? html` of ${formatBytes(disk.totalBytes)}` : html``}. Database size: ${formatBytes(dbBytes)}.</p>
      </section>
      <section class="section" id="health-errors" aria-labelledby="health-errors-heading"><h2 id="health-errors-heading">Recorded errors in the last 24 hours</h2>
        <p>Unexpected errors with a time, a place, a sanitised code, and stack frames only; no message text or reader data is stored. Kept for 14 days.</p>
        ${errorGroups.length ? html`<table class="table"><caption>Recorded errors by code</caption>
          <thead><tr><th scope="col">Code</th><th scope="col">Count</th><th scope="col">Last</th></tr></thead>
          <tbody>${join(errorGroups.map(row => html`<tr><th scope="row">${row.code}</th><td class="num" data-label="Count">${row.count}</td><td data-label="Last">${localTimeShort(row.last_at, 'UTC')}</td></tr>`))}</tbody>
        </table>` : html`<div class="notice"><p>No recorded errors in the last 24 hours.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Open accounts</a></p></div>`}
      </section>
      <section class="section" id="action-log" aria-labelledby="action-log-heading"><h2 id="action-log-heading">Action log</h2>
        <p>The 50 most recent operator actions.</p>
        ${actions.length ? html`<table class="table"><caption>Operator actions</caption>
          <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Account</th><th scope="col">Note</th></tr></thead>
          <tbody>${join(actionRows)}</tbody></table>` : html`<div class="notice"><p>No operator actions yet.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Open accounts</a></p></div>`}
      </section>`, session));
  });

  app.get('/admin/accounts', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const flash = await ctx.auth.takeFlash(session);
    const q = parseListQuery(c.req.query());
    const result = await listAccounts(db, { search: q.search, sort: q.sort, dir: q.dir, limit: PAGE_SIZE, offset: (q.page - 1) * PAGE_SIZE, now: ctx.actions.now() });
    const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
    const rows = result.rows.map(row => html`<tr>
      <th scope="row"><a href="/admin/accounts/${row.id}">${row.email}</a></th>
      <td data-label="Created">${localTimeShort(row.created_at, 'UTC')}</td>
      <td data-label="Verified">${localTimeShort(row.verified_at, 'UTC')}</td>
      <td data-label="Plan">${row.plan}</td>
      <td data-label="Billing status">${row.billing_status ?? 'Billing off'}</td>
      <td data-label="Last edition">${localTimeShort(row.last_edition_at, 'UTC')}</td>
      <td class="num" data-label="Workspaces">${row.workspaces}</td>
      <td data-label="Status">${row.suspended_at ? html`Suspended ${localTimeShort(row.suspended_at, 'UTC')}` : html`Active`}</td>
      <td data-label="Last sign-in">${localTimeShort(row.last_sign_in_at, 'UTC')}</td>
    </tr>`);
    return c.html(page('Accounts', html`${consoleNav('accounts')}${notices(flash)}
      ${q.pageError ? html`<div class="notice notice--err" role="alert"><p>${q.pageError}</p></div>` : html``}
      <p>One row per account. Times are UTC.</p>
      <form method="get" action="/admin/accounts">
        <div class="field"><label for="q">Search by email</label><input id="q" name="q" type="search" value="${q.search}" maxlength="320"></div>
        <div class="field"><label for="sort">Sort by</label><select id="sort" name="sort">${join(ACCOUNT_SORTS.map(sort => html`<option value="${sort}" ${sort === q.sort ? html`selected` : html``}>${SORT_LABELS[sort]}</option>`))}</select></div>
        <div class="field"><label for="dir">Direction</label><select id="dir" name="dir">
          <option value="asc" ${q.dir === 'asc' ? html`selected` : html``}>Ascending</option>
          <option value="desc" ${q.dir === 'desc' ? html`selected` : html``}>Descending</option></select></div>
        <button class="btn btn--primary">Search</button>
      </form>
      <form method="post" action="/admin/accounts.csv">${hiddenCsrf(session)}
        ${q.search ? html`<input type="hidden" name="q" value="${q.search}">` : html``}
        <input type="hidden" name="sort" value="${q.sort}"><input type="hidden" name="dir" value="${q.dir}">
        <button class="btn btn--text">Export CSV</button>
      </form>
      ${result.rows.length ? html`<table class="table accounts-table"><caption>Accounts</caption>
        <thead><tr>
          <th scope="col">${sortHeader(q, 'email', 'Email')}</th>
          <th scope="col">${sortHeader(q, 'created', 'Created')}</th>
          <th scope="col">Verified</th>
          <th scope="col">${sortHeader(q, 'plan', 'Plan')}</th>
          <th scope="col">Billing status</th>
          <th scope="col">${sortHeader(q, 'last_edition', 'Last edition')}</th>
          <th scope="col">${sortHeader(q, 'workspaces', 'Workspaces')}</th>
          <th scope="col">${sortHeader(q, 'suspended', 'Status')}</th>
          <th scope="col">${sortHeader(q, 'last_sign_in', 'Last sign-in')}</th>
        </tr></thead><tbody>${join(rows)}</tbody></table>`
        : html`<div class="notice"><p>No accounts match that search.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Clear search</a></p></div>`}
      <p>Page ${q.page} of ${totalPages} · ${result.total} account${result.total === 1 ? '' : 's'}.
        ${q.page > 1 ? html`<a class="btn btn--text" href="${listPath({ ...q, page: q.page - 1 })}">Previous page</a>` : html``}
        ${q.page < totalPages ? html`<a class="btn btn--text" href="${listPath({ ...q, page: q.page + 1 })}">Next page</a>` : html``}</p>`, session));
  });

  app.post('/admin/accounts.csv', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const form = c.get('form');
    const q = parseListQuery({ q: formText(form, 'q'), sort: formText(form, 'sort'), dir: formText(form, 'dir') });
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await listAccounts(db, { search: q.search, sort: q.sort, dir: q.dir, limit: 1000, offset, now: ctx.actions.now() });
      rows.push(...page.rows);
      if (!page.rows.length || rows.length >= page.total) break;
    }
    await logAdminAction(db, {
      actorUserId: session.userId, targetUserId: null, source: 'console', action: 'export',
      // Never store the search text, which may be an account's email.
      detail: { searched: Boolean(q.search), sort: q.sort, dir: q.dir, rows: rows.length },
    });
    return c.body(accountsCsv(rows), 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="accounts.csv"',
      'cache-control': 'no-store',
    });
  });

  app.get('/admin/accounts/:id', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const flash = await ctx.auth.takeFlash(session);
    const view = await accountView(db, c.req.param('id'), ctx.actions.now());
    if (!view) throw new UiNotFound('This account is not available.');
    const account = view.account;
    const plans = await listPlans(db);
    const consents = await accountConsentRecords(db, account.id);
    const usageRows = view.usage.entries.map(entry => {
      const used = entry.limit === null
        ? `${number(entry.used)} used ${entry.daily ? 'today' : 'now'} · No limit on this plan`
        : `${number(entry.used)} of ${number(entry.limit)} used ${entry.daily ? 'today' : 'now'}`;
      return html`<tr><th scope="row">${entry.label}</th><td data-label="Used">${used}</td><td data-label="Resets">${entry.daily ? 'Resets daily' : 'No daily reset'}</td></tr>`;
    });
    const runRows = view.runs.map(run => html`<tr>
      <td data-label="Date">${localTimeShort(run.created_at, 'UTC')}</td><td data-label="Status">${run.status}</td><td data-label="Steps">${run.steps.length ? run.steps.join(', ') : '—'}</td>
    </tr>`);
    const heading = html`Account <span class="page-title__email">${raw(emailBreaks(account.email))}</span>`;
    return c.html(page(`Account ${account.email}`, html`${consoleNav('accounts')}${notices(flash)}
      <p><a href="/admin/accounts">Back to accounts</a></p>
      <section class="section" id="account-facts" aria-labelledby="account-facts-heading"><h2 id="account-facts-heading">Account</h2>
          <dl class="kv">
          <div><dt>Email</dt><dd>${account.email}</dd></div>
          <div><dt>Created</dt><dd>${localTimeShort(account.created_at, 'UTC')}</dd></div>
          <div><dt>Verified</dt><dd>${account.verified_at ? localTimeShort(account.verified_at, 'UTC') : 'Not verified'}</dd></div>
          <div><dt>Plan</dt><dd>${account.plan}</dd></div>
          <div><dt>Billing status</dt><dd>${account.billing_status ?? 'Billing off'}</dd></div>
          <div><dt>Last edition</dt><dd>${localTimeShort(account.last_edition_at, 'UTC')}</dd></div>
          <div><dt>Workspaces</dt><dd>${account.workspaces}</dd></div>
          <div><dt>Status</dt><dd>${account.suspended_at ? html`Suspended since ${localTimeShort(account.suspended_at, 'UTC')}` : html`Active`}</dd></div>
          <div><dt>Last sign-in</dt><dd>${localTimeShort(account.last_sign_in_at, 'UTC')}</dd></div>
        </dl>
      </section>
      <section class="section" id="consent" aria-labelledby="consent-heading"><h2 id="consent-heading">Legal consent</h2>
        ${consents.length ? html`<table class="table"><caption>Accepted document versions and dates</caption>
          <thead><tr><th scope="col">Document</th><th scope="col">Version</th><th scope="col">Accepted</th></tr></thead>
          <tbody>${join(consents.map(row => html`<tr><th scope="row">${row.document === 'terms' ? 'Terms of use' : 'Privacy policy'}</th><td data-label="Version">${row.version}</td><td data-label="Accepted">${localTimeShort(row.accepted_at, 'UTC')}</td></tr>`))}</tbody></table>`
          : html`<div class="notice"><p>No consent records.</p><p class="actions"><a class="btn btn--text btn--sm" href="/settings/instance#legal">Open Legal settings</a></p></div>`}
      </section>
      <section class="section" id="suspend" aria-labelledby="suspend-heading"><h2 id="suspend-heading">${account.suspended_at ? 'Unsuspend' : 'Suspend'}</h2>
        ${account.suspended_at ? html`<p>This account is suspended. Sign-in, API tokens, and ingest are refused, and scheduled runs for
          workspaces where it is the only member are paused. Nothing was deleted; unsuspending restores access.</p>
          <form method="post" action="/admin/accounts/${account.id}/unsuspend">${hiddenCsrf(session)}
             <div class="field"><label for="unsuspend-note">Note (optional)</label><input id="unsuspend-note" name="note" maxlength="1000" aria-describedby="unsuspend-note-hint">
             <p class="hint" id="unsuspend-note-hint">Cleared if this account is deleted.</p></div>
            <button>Unsuspend account</button></form>`
          : html`<p>Suspending signs the account out everywhere, refuses sign-in, its API tokens, and ingest, pauses scheduled
          runs, and cancels queued or running runs for workspaces where it is the only member. Nothing is deleted. Shared
          workspaces keep working for their other members, and the last active instance admin cannot be suspended.</p>
          <form method="post" action="/admin/accounts/${account.id}/suspend">${hiddenCsrf(session)}
             <div class="field"><label for="suspend-note">Note (optional)</label><input id="suspend-note" name="note" maxlength="1000" aria-describedby="suspend-note-hint">
             <p class="hint" id="suspend-note-hint">Cleared if this account is deleted.</p></div>
             <button class="btn btn--danger">Suspend account</button></form>`}
      </section>
      <section class="section" id="billing" aria-labelledby="billing-account-heading"><h2 id="billing-account-heading">Billing</h2>
        ${view.billing ? html`<dl class="kv">
          <div><dt>Status</dt><dd><span class="badge badge--${view.billing.summary.badge}">${view.billing.summary.word}</span></dd></div>
          <div><dt>Plan</dt><dd>${view.billing.plan}</dd></div>
          <div><dt>Subscription status</dt><dd>${view.billing.summary.subscriptionStatus ?? '—'}</dd></div>
          <div><dt>Current period ends</dt><dd>${formatBillingDate(view.billing.summary.currentPeriodEnd)}</dd></div>
          <div><dt>Grace ends</dt><dd>${formatBillingDate(view.billing.summary.graceEndsAt)}</dd></div>
          <div><dt>Paused</dt><dd>${formatBillingDate(view.billing.summary.pausedAt)}</dd></div>
          <div><dt>Deletion warning</dt><dd>${formatBillingDate(view.billing.summary.deletionWarnedAt)}</dd></div>
          <div><dt>Deletion due</dt><dd>${formatBillingDate(view.billing.summary.deletionDueAt)}</dd></div>
          <div><dt>Free period ends</dt><dd>${formatBillingDate(view.billing.summary.trialEndsAt ?? (view.billing.summary.freeUntilEnd && view.billing.createdAt.getTime() < view.billing.summary.freeUntilEnd.getTime() ? view.billing.summary.freeUntilEnd : null))}</dd></div>
          <div><dt>Comped</dt><dd>${view.billing.summary.comped ? 'Yes' : 'No'}</dd></div>
          <div><dt>Stripe customer</dt><dd class="mono">${view.billing.summary.customerId ?? '—'}</dd></div>
          <div><dt>Stripe subscription</dt><dd class="mono">${view.billing.summary.subscriptionId ?? '—'}</dd></div>
        </dl>
        <form method="post" action="/admin/accounts/${account.id}/billing">${hiddenCsrf(session)}
          <input type="hidden" name="action" value="${view.billing.summary.comped ? 'uncomp' : 'comp'}">
          <div class="field"><label for="billing-note">Note (optional)</label><input id="billing-note" name="note" maxlength="1000" aria-describedby="billing-note-hint">
          <p class="hint" id="billing-note-hint">Cleared if this account is deleted.</p></div>
          <button class="${view.billing.summary.comped ? '' : 'btn btn--primary'}">${view.billing.summary.comped ? 'Remove comp' : 'Comp workspace'}</button>
        </form>
        <p class="small muted">${view.billing.summary.comped ? 'This workspace is free and needs no Stripe subscription.' : 'Comping makes this workspace free with no Stripe subscription, cancelling any existing one.'}</p>`
        : html`<p>Billing is off.</p>`}
      </section>
      <section class="section" id="plan" aria-labelledby="plan-heading"><h2 id="plan-heading">Plan</h2>
        <form method="post" action="/admin/accounts/${account.id}/plan">${hiddenCsrf(session)}
          <div class="field"><label for="plan-name">Plan for this account's home workspace</label>
          <select id="plan-name" name="plan">${join(plans.map(plan => html`<option value="${plan.name}" ${plan.name === account.plan ? html`selected` : html``}>${plan.name}</option>`))}</select></div>
          <button class="btn btn--primary">Assign plan</button>
        </form>
      </section>
      <section class="section" id="usage" aria-labelledby="usage-heading"><h2 id="usage-heading">Usage</h2>
        <p>Plan <strong>${view.usage.plan}</strong>. Today is ${dayInWords(view.usage.day)} in ${view.usage.timezone}.
          Daily limits reset ${localTimeShort(view.usage.dayEnd, view.usage.timezone)}.</p>
        <table class="table"><caption>Plan limits and usage</caption>
          <thead><tr><th scope="col">Limit</th><th scope="col">Used</th><th scope="col">Resets</th></tr></thead>
          <tbody>${join(usageRows)}</tbody></table>
      </section>
      <section class="section" id="runs" aria-labelledby="runs-heading"><h2 id="runs-heading">Recent runs</h2>
        ${runRows.length ? html`<table class="table"><caption>Recent pipeline runs (status, date, and step names only)</caption>
          <thead><tr><th scope="col">Date</th><th scope="col">Status</th><th scope="col">Steps</th></tr></thead>
          <tbody>${join(runRows)}</tbody></table>` : html`<div class="notice"><p>No runs yet.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Back to accounts</a></p></div>`}
      </section>`, session, false, 'wide', heading));
  });

  app.post('/admin/accounts/:id/suspend', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const id = c.req.param('id');
    const note = formText(c.get('form'), 'note');
    let result;
    try {
      result = await suspendAccount(db, id, { actorUserId: session.userId, source: 'console', note });
    } catch (error) {
      if (error instanceof Error && /note must be/i.test(error.message)) {
        await ctx.auth.flash(session, { errors: { suspend: error.message } });
        return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
      }
      throw error;
    }
    if (!result.ok) {
      if (result.error === 'not-found') throw new UiNotFound('This account is not available.');
      await ctx.auth.flash(session, { errors: { suspend: result.error === 'last-admin'
        ? 'The last active instance admin cannot be suspended. Make another account the instance admin first.'
        : 'Could not suspend this account.' } });
      return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
    }
    await ctx.auth.flash(session, { message: result.changed ? 'Account suspended.' : 'Account was already suspended.' });
    return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
  });

  app.post('/admin/accounts/:id/unsuspend', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const id = c.req.param('id');
    const note = formText(c.get('form'), 'note');
    let result;
    try {
      result = await unsuspendAccount(db, id, { actorUserId: session.userId, source: 'console', note });
    } catch (error) {
      if (error instanceof Error && /note must be/i.test(error.message)) {
        await ctx.auth.flash(session, { errors: { suspend: error.message } });
        return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
      }
      throw error;
    }
    if (!result.ok) {
      if (result.error === 'not-found') throw new UiNotFound('This account is not available.');
      await ctx.auth.flash(session, { errors: { suspend: 'This account is not suspended.' } });
      return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
    }
    await ctx.auth.flash(session, { message: 'Account unsuspended.' });
    return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
  });

  app.post('/admin/accounts/:id/plan', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const id = c.req.param('id');
    const plan = formText(c.get('form'), 'plan').trim();
    if (!plan) {
      await ctx.auth.flash(session, { errors: { plan: 'Choose a plan.' } });
      return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
    }
    try {
      const result = await assignAccountPlan(db, { actorUserId: session.userId, targetUserId: id, planName: plan, source: 'console' });
      if (!result.ok) throw new UiNotFound('This account is not available.');
      await ctx.auth.flash(session, { message: `Plan changed to ${result.plan}.` });
    } catch (error) {
      if (error instanceof UiNotFound) throw error;
      await ctx.auth.flash(session, { errors: { plan: error instanceof Error ? error.message : 'Could not assign that plan.' } });
    }
    return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
  });

  app.post('/admin/accounts/:id/billing', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const id = c.req.param('id');
    const form = c.get('form');
    const action = formText(form, 'action');
    const note = formText(form, 'note');
    const account = await getAccount(db, id);
    if (!account) throw new UiNotFound('This account is not available.');
    if (action !== 'comp' && action !== 'uncomp') {
      await ctx.auth.flash(session, { errors: { billing: 'Choose comp or uncomp.' } });
      return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
    }
    try {
      const result = await setWorkspaceComp(db, account.workspace_id, action === 'comp', {
        actorUserId: session.userId, source: 'console', note,
      });
      if (!result.ok) throw new UiNotFound('This account is not available.');
      await ctx.auth.flash(session, { message: action === 'comp' ? 'Workspace comped.' : 'Comp removed.' });
    } catch (error) {
      if (error instanceof UiNotFound) throw error;
      await ctx.auth.flash(session, { errors: { billing: error instanceof Error ? error.message : 'Could not change the billing comp.' } });
    }
    return c.redirect(`/admin/accounts/${encodeURIComponent(id)}`, 303);
  });

  app.get('/admin/waitlist', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const flash = await ctx.auth.takeFlash(session);
    const entries = await listWaitlistEntries(db);
    const rows = entries.map(entry => html`<tr>
      <td data-label="Select"><label class="choice choice--plain"><input type="checkbox" form="invite-selected" name="entry[]" value="${entry.id}" aria-label="Select ${entry.email}" ${entry.confirmed_at ? html`` : html`disabled`}></label></td>
      <th scope="row">${entry.email}</th>
      <td data-label="Added">${localTimeShort(entry.created_at, 'UTC')}</td>
      <td data-label="Confirmed">${entry.confirmed_at ? localTimeShort(entry.confirmed_at, 'UTC') : 'Not confirmed'}</td>
      <td data-label="Invited">${entry.invited_at ? localTimeShort(entry.invited_at, 'UTC') : '—'}</td>
      <td data-label="Remove"><form method="post" action="/admin/waitlist/remove">${hiddenCsrf(session)}
        <input type="hidden" name="id" value="${entry.id}">
        <button class="btn btn--danger btn--sm" aria-label="Remove ${entry.email}">Remove</button></form></td>
    </tr>`);
    return c.html(page('Waitlist', html`${consoleNav('waitlist')}${notices(flash)}
      <p>Waitlist entries with their email address and dates only. Only confirmed entries can be invited from the list. Unconfirmed entries are deleted after 7 days; confirmed entries are deleted after an invitation is used, after 12 months, or when removed.</p>
      <section class="section" aria-labelledby="invite-address-heading"><h2 id="invite-address-heading">Invite by address</h2>
        <p>For someone who wrote to ask. This skips the confirmation mail and sends the invitation straight away. The link only works for that address.</p>
        <form method="post" action="/admin/waitlist/invite-address">${hiddenCsrf(session)}
          <div class="field"><label for="waitlist-invite-email">Email</label>
          <input id="waitlist-invite-email" name="email" type="email" autocomplete="off" required maxlength="320" ${invalid('waitlist-invite-email', flash.errors)}>
          ${fieldError('waitlist-invite-email', flash.errors)}</div>
          <div class="actions"><button class="btn btn--primary">Send invitation</button></div>
        </form></section>
      ${entries.length ? html`<section class="section" aria-labelledby="waitlist-heading"><h2 id="waitlist-heading">Entries</h2>
      <form id="invite-selected" method="post" action="/admin/waitlist/invite">${hiddenCsrf(session)}
        <div class="actions"><button class="btn btn--primary" name="mode" value="selected">Invite selected</button></div>
      </form>
      <table class="table"><caption>Waitlist entries</caption>
        <thead><tr><th scope="col">Select</th><th scope="col">Email</th><th scope="col">Added</th><th scope="col">Confirmed</th><th scope="col">Invited</th><th scope="col">Remove</th></tr></thead>
        <tbody>${join(rows)}</tbody></table></section>
      <section class="section" aria-labelledby="oldest-heading"><h2 id="oldest-heading">Invite in order</h2>
      <form method="post" action="/admin/waitlist/invite">${hiddenCsrf(session)}
        <div class="field"><label for="waitlist-oldest">Invite the oldest confirmed entries</label>
        <input id="waitlist-oldest" name="oldest" type="number" min="1" max="1000" value="10" required></div>
        <div class="actions"><button class="btn" name="mode" value="oldest">Invite oldest</button></div>
      </form></section>` : html`<div class="notice"><p>The waitlist is empty.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Open accounts</a></p></div>`}`, session));
  });

  app.post('/admin/waitlist/invite', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const form = c.get('form');
    const mode = formText(form, 'mode');
    try {
      let result;
      if (mode === 'oldest') {
        const raw = formText(form, 'oldest').trim();
        const oldest = /^\d+$/.test(raw) ? Number(raw) : NaN;
        result = await ctx.actions.inviteWaitlist(session, { oldest });
      } else {
        const raw = (form as unknown as Record<string, unknown>)['entry[]'] ?? (form as unknown as Record<string, unknown>)['entry'];
        const ids = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).map(String).filter(Boolean);
        result = await ctx.actions.inviteWaitlist(session, { ids });
      }
      await ctx.auth.flash(session, { message: `Invited ${result.invited} waitlist ${result.invited === 1 ? 'entry' : 'entries'}.${result.failed ? ` ${result.failed} could not be queued.` : ''}` });
    } catch (error) {
      await ctx.auth.flash(session, { message: error instanceof Error ? error.message : 'Could not invite waitlist entries.' });
    }
    return c.redirect('/admin/waitlist', 303);
  });

  app.post('/admin/waitlist/invite-address', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const email = formText(c.get('form'), 'email').trim();
    try {
      const result = await ctx.actions.inviteWaitlistAddress(session, email);
      if (result.failed) await ctx.auth.flash(session, { errors: { 'waitlist-invite-email': waitlistAddressMessage(result) } });
      else await ctx.auth.flash(session, { message: waitlistAddressMessage(result) });
    } catch (error) {
      await ctx.auth.flash(session, { errors: { 'waitlist-invite-email': error instanceof Error ? error.message : 'Could not invite that address.' } });
    }
    return c.redirect('/admin/waitlist', 303);
  });

  app.post('/admin/waitlist/remove', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const id = formText(c.get('form'), 'id').trim();
    try {
      await ctx.actions.removeWaitlist(session, { id });
      await ctx.auth.flash(session, { message: 'Waitlist entry removed.' });
    } catch (error) {
      await ctx.auth.flash(session, { message: error instanceof Error ? error.message : 'Could not remove that waitlist entry.' });
    }
    return c.redirect('/admin/waitlist', 303);
  });
}
