import type { Hono } from 'hono';
import { statfs } from 'node:fs/promises';
import type { Session } from '../../login-auth.ts';
import {
  ACCOUNT_SORTS, accountView, actionLog, databaseSize, errorSummary24h, feedHealthCounts, limitHits24h,
  listAccounts, listWaitlistEntries, modelErrors24h, queueDepth, runsLast24h, sharedFeedHosts, type AccountSort,
} from '../../console/queries.ts';
import { accountsCsv, assignAccountPlan, logAdminAction, suspendAccount, unsuspendAccount } from '../../console/actions.ts';
import { blockedHosts } from '../../enrich/host-limit.ts';
import { listPlans } from '../../quotas.ts';
import { UiForbidden, UiNotFound } from './system-actions.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, notices, page, type Html } from './html.ts';
import { localTime } from './time.ts';

const PAGE_SIZE = 25;
const SORT_LABELS: Record<AccountSort, string> = {
  email: 'Email', created: 'Created', plan: 'Plan', last_edition: 'Last edition',
  workspaces: 'Workspaces', suspended: 'Status', last_sign_in: 'Last sign-in',
};
const ACTION_WORDS: Record<string, string> = {
  suspend: 'Suspended account', unsuspend: 'Unsuspended account', plan_assign: 'Assigned plan', export: 'Exported accounts CSV',
  waitlist_invite: 'Invited waitlist entries', waitlist_remove: 'Removed waitlist entry',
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
  return html`<nav aria-label="Operator console">${active === 'overview' ? html`<strong>Overview</strong>` : html`<a href="/admin">Overview</a>`}
    ${active === 'accounts' ? html`<strong>Accounts</strong>` : html`<a href="/admin/accounts">Accounts</a>`}
    ${active === 'waitlist' ? html`<strong>Waitlist</strong>` : html`<a href="/admin/waitlist">Waitlist</a>`}</nav>`;
}

function formatBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'Unavailable';
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(2)} TB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} bytes`;
}

async function diskFree(): Promise<{ freeBytes: number | null; totalBytes: number | null }> {
  try {
    const stats = await statfs('/');
    return { freeBytes: Number(stats.bavail) * Number(stats.bsize), totalBytes: Number(stats.blocks) * Number(stats.bsize) };
  } catch {
    return { freeBytes: null, totalBytes: null };
  }
}

async function requireAdmin(ctx: UiContext, session: Session): Promise<void> {
  if (!await ctx.actions.isAdmin(session)) throw new UiForbidden();
}

function sortHeader(q: ListQuery, sort: AccountSort, label: string): Html {
  const nextDir = q.sort === sort && q.dir === 'asc' ? 'desc' : 'asc';
  const current = q.sort === sort ? (q.dir === 'asc' ? ' ↑' : ' ↓') : '';
  return html`<a href="${listPath({ search: q.search, sort, dir: nextDir })}">${label}${current}</a>`;
}

export function consoleRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const db = ctx.systemDb;

  app.get('/admin', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const flash = await ctx.auth.takeFlash(session);
    const [queue, runs, feeds, hostRows, errors, errorGroups, dbBytes, actions, disk, limitHits] = await Promise.all([
      queueDepth(db), runsLast24h(db), feedHealthCounts(db), sharedFeedHosts(db),
      modelErrors24h(db), errorSummary24h(db), databaseSize(db), actionLog(db, { limit: 50 }), diskFree(),
      limitHits24h(db),
    ]);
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
      return html`<tr><td>${localTime(row.created_at, 'UTC')}</td><td>${who}</td><td>${what}${details}</td><td>${account}</td><td>${row.note ?? ''}</td></tr>`;
    });
    return c.html(page('Operator console', html`${consoleNav('overview')}${notices(flash)}
      <p>One place for accounts, plan usage and instance health. It shows counts, dates, statuses and account emails only,
        never what readers read. Times are UTC. <a href="/admin/accounts">Manage accounts</a>.</p>
      <section id="health-queue"><h2>Queue</h2>
        ${queue.rows.length ? html`<div class="table-wrap"><table><caption>Waiting jobs by task</caption>
          <thead><tr><th scope="col">Task</th><th scope="col">Waiting</th><th scope="col">Oldest waiting</th></tr></thead>
          <tbody>${join(queue.rows.map(row => html`<tr><th scope="row">${row.task}</th><td>${row.waiting}</td><td>${localTime(row.oldest_at, 'UTC')}</td></tr>`))}</tbody>
        </table></div>` : html`<p>No waiting jobs.</p>`}
        <p>Oldest waiting job: ${queue.oldest ? html`${queue.oldest.task}, waiting since ${localTime(queue.oldest.at, 'UTC')}` : html`none`}.</p>
      </section>
      <section id="health-runs"><h2>Runs in the last 24 hours</h2>
        ${runs.length ? html`<div class="table-wrap"><table><caption>Pipeline runs by status</caption>
          <thead><tr><th scope="col">Status</th><th scope="col">Runs</th></tr></thead>
          <tbody>${join(runs.map(row => html`<tr><th scope="row">${row.status}</th><td>${row.count}</td></tr>`))}</tbody>
        </table></div>` : html`<p>No runs in the last 24 hours.</p>`}
      </section>
      <section id="health-feeds"><h2>Feeds</h2>
        <p>${feeds.failing} failing, ${feeds.paused} paused.</p>
        <p>Shared feed hosts (personal feed URLs and hosts are never shown). A host is named only when at least 3 workspaces
          follow a source on it, or when it was reached through Hacker News; other hosts are counted only:</p>
        ${namedHosts.length ? html`<ul>${join(namedHosts.map(host => html`<li>${host.host}</li>`))}</ul>` : hostRows.length ? html`<p>No named shared feed hosts.</p>` : html`<p>No shared feed hosts.</p>`}
        ${otherHostCount ? html`<p>${otherHostCount} other host${otherHostCount === 1 ? '' : 's'}.</p>` : html``}
      </section>
      <section id="health-models"><h2>Model errors in the last 24 hours</h2>
        ${errors.length ? html`<div class="table-wrap"><table><caption>Model errors by code</caption>
          <thead><tr><th scope="col">Code</th><th scope="col">Errors</th></tr></thead>
          <tbody>${join(errors.map(row => html`<tr><th scope="row">${row.code}</th><td>${row.count}</td></tr>`))}</tbody>
        </table></div>` : html`<p>No model errors in the last 24 hours.</p>`}
      </section>
      <section id="health-blocked"><h2>Blocked hosts</h2>
        <p>Blocked hosts are remembered only by this core process; the list can be empty with the job runner off or before any
          request is made. A host is named only when shared-source evidence (never a personal source) crosses the threshold and
          at least 3 workspaces follow a source on the host, or it was reached through Hacker News; other shared hosts are
          counted only, and hosts known only from personal sources are neither named nor counted.</p>
        ${namedBlocked.length ? html`<div class="table-wrap"><table><caption>Hosts currently blocked or refused</caption>
          <thead><tr><th scope="col">Host</th><th scope="col">Reason</th><th scope="col">Until</th></tr></thead>
          <tbody>${join(namedBlocked.map(host => html`<tr><th scope="row">${host.host}</th><td>${host.reason}</td><td>${localTime(new Date(host.until), 'UTC')}</td></tr>`))}</tbody>
        </table></div>` : blocked.length ? html`<p>No named blocked hosts.</p>` : html`<p>No hosts are currently blocked.</p>`}
        ${otherBlockedCount ? html`<p>${otherBlockedCount} other host${otherBlockedCount === 1 ? '' : 's'}.</p>` : html``}
      </section>
      <section id="health-limits"><h2>Signup and global mail caps in the last 24 hours</h2>
        <p>Counts of requests refused by the global signup cap and by each mail kind's global hourly cap. No addresses are stored.</p>
        ${limitHits.length ? html`<div class="table-wrap"><table><caption>Cap hits in the last 24 hours</caption>
          <thead><tr><th scope="col">Cap</th><th scope="col">Hits</th><th scope="col">Last hit</th></tr></thead>
          <tbody>${join(limitHits.map(row => html`<tr><th scope="row">${row.kind === 'signup-cap' ? 'Signup cap' : row.kind.startsWith('mail-cap:') ? `Global mail cap: ${row.kind.slice('mail-cap:'.length)}` : row.kind}</th><td>${row.count}</td><td>${localTime(row.last_at, 'UTC')}</td></tr>`))}</tbody>
        </table></div>` : html`<p>No signup or global mail caps were hit in the last 24 hours.</p>`}
      </section>
      <section id="health-storage"><h2>Storage</h2>
        <p>Disk free: ${formatBytes(disk.freeBytes)}${disk.totalBytes !== null ? html` of ${formatBytes(disk.totalBytes)}` : html``}. Database size: ${formatBytes(dbBytes)}.</p>
      </section>
      <section id="health-errors"><h2>Recorded errors in the last 24 hours</h2>
        <p>Unexpected errors with a time, a place, a sanitised code and stack frames only; no message text or reader data is stored. Kept for 14 days.</p>
        ${errorGroups.length ? html`<div class="table-wrap"><table><caption>Recorded errors by code</caption>
          <thead><tr><th scope="col">Code</th><th scope="col">Count</th><th scope="col">Last</th></tr></thead>
          <tbody>${join(errorGroups.map(row => html`<tr><th scope="row">${row.code}</th><td>${row.count}</td><td>${localTime(row.last_at, 'UTC')}</td></tr>`))}</tbody>
        </table></div>` : html`<p>No recorded errors in the last 24 hours.</p>`}
      </section>
      <section id="action-log"><h2>Action log</h2>
        <p>The 50 most recent operator actions.</p>
        ${actions.length ? html`<div class="table-wrap"><table><caption>Operator actions</caption>
          <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Account</th><th scope="col">Note</th></tr></thead>
          <tbody>${join(actionRows)}</tbody></table></div>` : html`<p>No operator actions yet.</p>`}
      </section>`, session));
  });

  app.get('/admin/accounts', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const flash = await ctx.auth.takeFlash(session);
    const q = parseListQuery(c.req.query());
    const result = await listAccounts(db, { search: q.search, sort: q.sort, dir: q.dir, limit: PAGE_SIZE, offset: (q.page - 1) * PAGE_SIZE });
    const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
    const rows = result.rows.map(row => html`<tr>
      <th scope="row"><a href="/admin/accounts/${row.id}">${row.email}</a></th>
      <td>${localTime(row.created_at, 'UTC')}</td>
      <td>${localTime(row.verified_at, 'UTC')}</td>
      <td>${row.plan}</td>
      <td>${row.billing_status ?? 'Not available yet'}</td>
      <td>${localTime(row.last_edition_at, 'UTC')}</td>
      <td>${row.workspaces}</td>
      <td>${row.suspended_at ? html`Suspended ${localTime(row.suspended_at, 'UTC')}` : html`Active`}</td>
      <td>${localTime(row.last_sign_in_at, 'UTC')}</td>
    </tr>`);
    return c.html(page('Accounts', html`${consoleNav('accounts')}${notices(flash)}
      ${q.pageError ? html`<p class="errors" role="alert">${q.pageError}</p>` : html``}
      <p>One row per account. Times are UTC.</p>
      <form method="get" action="/admin/accounts">
        <label for="q">Search by email</label><input id="q" name="q" type="search" value="${q.search}" maxlength="320">
        <label for="sort">Sort by</label><select id="sort" name="sort">${join(ACCOUNT_SORTS.map(sort => html`<option value="${sort}" ${sort === q.sort ? html`selected` : html``}>${SORT_LABELS[sort]}</option>`))}</select>
        <label for="dir">Direction</label><select id="dir" name="dir">
          <option value="asc" ${q.dir === 'asc' ? html`selected` : html``}>Ascending</option>
          <option value="desc" ${q.dir === 'desc' ? html`selected` : html``}>Descending</option></select>
        <button>Search</button>
      </form>
      <form method="post" action="/admin/accounts.csv">${hiddenCsrf(session)}
        ${q.search ? html`<input type="hidden" name="q" value="${q.search}">` : html``}
        <input type="hidden" name="sort" value="${q.sort}"><input type="hidden" name="dir" value="${q.dir}">
        <button>Export CSV</button>
      </form>
      ${result.rows.length ? html`<div class="table-wrap"><table><caption>Accounts</caption>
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
        </tr></thead><tbody>${join(rows)}</tbody></table></div>`
        : html`<p>No accounts match that search.</p>`}
      <p>Page ${q.page} of ${totalPages} · ${result.total} account${result.total === 1 ? '' : 's'}.
        ${q.page > 1 ? html`<a href="${listPath({ ...q, page: q.page - 1 })}">Previous page</a>` : html``}
        ${q.page < totalPages ? html`<a href="${listPath({ ...q, page: q.page + 1 })}">Next page</a>` : html``}</p>`, session));
  });

  app.post('/admin/accounts.csv', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const form = c.get('form');
    const q = parseListQuery({ q: formText(form, 'q'), sort: formText(form, 'sort'), dir: formText(form, 'dir') });
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await listAccounts(db, { search: q.search, sort: q.sort, dir: q.dir, limit: 1000, offset });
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
    const view = await accountView(db, c.req.param('id'));
    if (!view) throw new UiNotFound('This account is not available.');
    const account = view.account;
    const plans = await listPlans(db);
    const usageRows = view.usage.entries.map(entry => {
      const used = entry.limit === null
        ? `${entry.used} used ${entry.daily ? 'today' : 'now'} · No limit on this plan`
        : `${entry.used} of ${entry.limit} used ${entry.daily ? 'today' : 'now'}`;
      return html`<tr><th scope="row">${entry.label}</th><td>${used}</td><td>${entry.daily ? 'Daily' : 'Not daily'}</td></tr>`;
    });
    const runRows = view.runs.map(run => html`<tr>
      <td>${localTime(run.created_at, 'UTC')}</td><td>${run.status}</td><td>${run.steps.length ? run.steps.join(', ') : '—'}</td>
    </tr>`);
    return c.html(page(`Account ${account.email}`, html`${consoleNav('accounts')}${notices(flash)}
      <p><a href="/admin/accounts">Back to accounts</a></p>
      <section id="account-facts"><h2>Account</h2>
        <dl>
          <dt>Email</dt><dd>${account.email}</dd>
          <dt>Created</dt><dd>${localTime(account.created_at, 'UTC')}</dd>
          <dt>Verified</dt><dd>${account.verified_at ? localTime(account.verified_at, 'UTC') : 'Not verified'}</dd>
          <dt>Plan</dt><dd>${account.plan}</dd>
          <dt>Billing status</dt><dd>${account.billing_status ?? 'Not available yet'}</dd>
          <dt>Last edition</dt><dd>${localTime(account.last_edition_at, 'UTC')}</dd>
          <dt>Workspaces</dt><dd>${account.workspaces}</dd>
          <dt>Status</dt><dd>${account.suspended_at ? html`Suspended since ${localTime(account.suspended_at, 'UTC')}` : html`Active`}</dd>
          <dt>Last sign-in</dt><dd>${localTime(account.last_sign_in_at, 'UTC')}</dd>
        </dl>
      </section>
      <section id="suspend"><h2>${account.suspended_at ? 'Unsuspend' : 'Suspend'}</h2>
        ${account.suspended_at ? html`<p>This account is suspended. Sign-in, API tokens and ingest are refused, and scheduled runs for
          workspaces where it is the only member are paused. Nothing was deleted; unsuspending restores access.</p>
          <form method="post" action="/admin/accounts/${account.id}/unsuspend">${hiddenCsrf(session)}
            <label for="unsuspend-note">Note (optional)</label><input id="unsuspend-note" name="note" maxlength="1000">
            <small>Cleared if this account is deleted.</small>
            <button>Unsuspend account</button></form>`
          : html`<p>Suspending signs the account out everywhere, refuses sign-in, its API tokens and ingest, pauses scheduled
          runs and cancels queued or running runs for workspaces where it is the only member. Nothing is deleted. Shared
          workspaces keep working for their other members, and the last active instance admin cannot be suspended.</p>
          <form method="post" action="/admin/accounts/${account.id}/suspend">${hiddenCsrf(session)}
            <label for="suspend-note">Note (optional)</label><input id="suspend-note" name="note" maxlength="1000">
            <small>Cleared if this account is deleted.</small>
            <button>Suspend account</button></form>`}
      </section>
      <section id="plan"><h2>Plan</h2>
        <form method="post" action="/admin/accounts/${account.id}/plan">${hiddenCsrf(session)}
          <label for="plan-name">Plan for this account's home workspace</label>
          <select id="plan-name" name="plan">${join(plans.map(plan => html`<option value="${plan.name}" ${plan.name === account.plan ? html`selected` : html``}>${plan.name}</option>`))}</select>
          <button>Assign plan</button>
        </form>
      </section>
      <section id="usage"><h2>Usage</h2>
        <p>Plan <strong>${view.usage.plan}</strong>. Today is ${view.usage.day} in ${view.usage.timezone}.
          Daily limits reset ${localTime(view.usage.dayEnd, view.usage.timezone)}.</p>
        <div class="table-wrap"><table id="usage"><caption>Plan limits and usage</caption>
          <thead><tr><th scope="col">Limit</th><th scope="col">Used</th><th scope="col">Resets</th></tr></thead>
          <tbody>${join(usageRows)}</tbody></table></div>
      </section>
      <section id="runs"><h2>Recent runs</h2>
        ${runRows.length ? html`<div class="table-wrap"><table><caption>Recent pipeline runs (status, date and step names only)</caption>
          <thead><tr><th scope="col">Date</th><th scope="col">Status</th><th scope="col">Steps</th></tr></thead>
          <tbody>${join(runRows)}</tbody></table></div>` : html`<p>No runs yet.</p>`}
      </section>`, session));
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

  app.get('/admin/waitlist', async c => {
    const session = c.get('session');
    await requireAdmin(ctx, session);
    const flash = await ctx.auth.takeFlash(session);
    const entries = await listWaitlistEntries(db);
    const rows = entries.map(entry => html`<tr>
      <td data-label="Select"><input type="checkbox" form="invite-selected" name="entry[]" value="${entry.id}" aria-label="Select ${entry.email}" ${entry.confirmed_at ? html`` : html`disabled`}></td>
      <th scope="row">${entry.email}</th>
      <td data-label="Added">${localTime(entry.created_at, 'UTC')}</td>
      <td data-label="Confirmed">${entry.confirmed_at ? localTime(entry.confirmed_at, 'UTC') : 'Not confirmed'}</td>
      <td data-label="Invited">${entry.invited_at ? localTime(entry.invited_at, 'UTC') : '—'}</td>
      <td data-label="Remove"><form method="post" action="/admin/waitlist/remove">${hiddenCsrf(session)}
        <input type="hidden" name="id" value="${entry.id}">
        <button>Remove</button></form></td>
    </tr>`);
    return c.html(page('Waitlist', html`${consoleNav('waitlist')}${notices(flash)}
      <p>Waitlist entries with their email address and dates only. Only confirmed entries can be invited. Unconfirmed entries are deleted after 7 days; confirmed entries are deleted after an invitation is used, after 12 months, or when removed.</p>
      ${entries.length ? html`<form id="invite-selected" method="post" action="/admin/waitlist/invite">${hiddenCsrf(session)}
        <button name="mode" value="selected">Invite selected</button>
      </form>
      <div class="table-wrap"><table class="waitlist-table"><caption>Waitlist entries</caption>
        <thead><tr><th scope="col">Select</th><th scope="col">Email</th><th scope="col">Added</th><th scope="col">Confirmed</th><th scope="col">Invited</th><th scope="col">Remove</th></tr></thead>
        <tbody>${join(rows)}</tbody></table></div>
      <form method="post" action="/admin/waitlist/invite">${hiddenCsrf(session)}
        <label for="waitlist-oldest">Invite the oldest confirmed entries</label>
        <input id="waitlist-oldest" name="oldest" type="number" min="1" max="1000" value="10" required>
        <button name="mode" value="oldest">Invite oldest</button>
      </form>` : html`<p>The waitlist is empty.</p>`}`, session));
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
