import { AsyncLocalStorage } from 'node:async_hooks';
import type { Flash, Session } from '../../login-auth.ts';
import { csrfToken } from './protection.ts';
import { stylesheetHref } from './assets.ts';
const searchIndexing = new AsyncLocalStorage<boolean>();
const requestPath = new AsyncLocalStorage<string>();
/** Run a request with the instance's search-indexing setting visible to page(). */
export function withSearchIndexing<T>(allowed: boolean, fn: () => T): T { return searchIndexing.run(allowed, fn); }
/** Run a request with its path visible to page(), so the navigation can mark the current page. */
export function withRequestPath<T>(path: string, fn: () => T): T { return requestPath.run(path, fn); }

/** Only code-built fragments may use raw(). All other values escape by default. */
export class Html {
  readonly value: string;
  constructor(value: string) { this.value = value; }
  toString(): string { return this.value; }
}
export function raw(value: string): Html { return new Html(value); }
export function escape(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  return raw(strings.reduce((out, part, i) => out + part + (i < values.length ?
    values[i] instanceof Html ? values[i].value : escape(values[i]) : ''), ''));
}
export function join(parts: Html[]): Html { return raw(parts.map(p => p.value).join('')); }
export const LOGO = '<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 1.5 6.2 9h3L4.6 15h4.1L5.2 20.2h5.6V23h2.4v-2.8h5.6L15.3 15h4.1L14.8 9h3z"/></svg>';

interface NavItem { href: string; label: string; admin?: boolean; match: RegExp }
/** The destinations and their order. `match` says which paths count as being "in" that destination. */
const NAV: readonly NavItem[] = [
  { href: '/today', label: 'Today', match: /^\/(today|runs|start)(\/|$)/ },
  { href: '/editions', label: 'Editions', match: /^\/(editions|feed-reader)(\/|$)/ },
  { href: '/sources', label: 'Sources & feeds', match: /^\/(sources|social|newsletters)(\/|$)/ },
  { href: '/settings/edition', label: 'Edition settings', match: /^\/settings\/(edition|interests|my-schedule)(\/|$)/ },
  { href: '/settings/models', label: 'Models', admin: true, match: /^\/settings\/models(\/|$)/ },
  { href: '/settings/schedule', label: 'Schedule', admin: true, match: /^\/settings\/schedule(\/|$)/ },
  { href: '/settings/instance', label: 'Instance', admin: true, match: /^\/settings\/instance(\/|$)/ },
  { href: '/devices', label: 'Connected devices', match: /^\/devices(\/|$)/ },
  { href: '/account', label: 'Account', match: /^\/(account|settings\/(export|account|usage))(\/|$)/ },
  { href: '/settings/billing', label: 'Billing', match: /^\/settings\/billing(\/|$)/ },
];

function nav(session: Session): Html {
  const path = requestPath.getStore() ?? '';
  const items = NAV.filter(item => (!item.admin || session.isAdmin) && (item.href !== '/settings/billing' || session.billing === true)).map(item =>
    html`<li><a href="${item.href}"${item.match.test(path) ? raw(' aria-current="page"') : raw('')}>${item.label}</a></li>`);
  return html`<nav class="nav" aria-label="Main"><ul>${join(items)}<li><form method="post" action="/logout"><input type="hidden" name="csrf" value="${csrfToken(session)}"><button>Sign out</button></form></li></ul></nav>`;
}

/**
 * The page shell. `layout: 'narrow'` is for sign-in, confirmations and errors: one short column.
 * `layout: 'edition'` is for the edition: the strip holds only the navigation, and the body brings its
 * own masthead (the nameplate links to Today, and the dateline holds the page's one h1).
 * The wordmark always links to Today (signed-out readers land on sign-in from there).
 */
export function page(title: string, body: Html, session?: Session, refresh = false, layout: 'wide' | 'narrow' | 'edition' = 'wide'): string {
  const own = layout === 'edition';
  const robots = searchIndexing.getStore() === true ? '' : '<meta name="robots" content="noindex, nofollow">';
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">${raw(robots)}<script type="module" src="/static/app.js"></script><meta name="viewport" content="width=device-width, initial-scale=1">${refresh?html`<noscript><meta http-equiv="refresh" content="5"></noscript>`:html``}<title>${title} · Lightcone Forest</title><link rel="stylesheet" href="${stylesheetHref}"></head><body><a class="skip" href="#main">Skip to content</a><div class="sheet"><header class="top${own ? ' top--bare' : ''}">${own ? html`` : html`<a class="brand" href="/today">${raw(LOGO)}<span>Lightcone Forest</span></a>`}${session ? nav(session) : html``}</header><p id="live-status" class="sr" role="status" aria-live="polite" aria-atomic="true"></p><main id="main" tabindex="-1"${layout === 'narrow' ? raw(' class="page--narrow"') : raw('')}>${own ? html`` : html`<h1 class="page-title">${title}</h1>`}${body}</main><footer class="foot"><p>Your sources. Your edition.</p></footer></div></body></html>`.value;
}

const NOTICE_KINDS = { info: 'info', ok: 'ok', warn: 'warn', err: 'err' } as const;
/** A notice: a glyph (drawn by CSS), a left bar and words. `role` is only for notices that appear after an action. */
export function callout(kind: keyof typeof NOTICE_KINDS, body: Html, role?: 'status' | 'alert'): Html {
  return html`<div class="notice notice--${NOTICE_KINDS[kind]}"${role ? raw(` role="${role}"`) : raw('')}>${body}</div>`;
}
/** Saved confirmation and the form-level error summary, from the flash. */
export function notices(flash: Flash): Html {
  const errors = Object.entries(flash.errors ?? {});
  return html`${flash.message ? callout('ok', html`<p>${flash.message}</p>`, 'status') : html``}
    ${errors.length ? html`<section class="notice notice--err" role="alert" aria-labelledby="error-heading"><h2 id="error-heading">Please check the form</h2><ul>${join(errors.map(([field, message]) => html`<li><a href="#${field}">${message}</a></li>`))}</ul></section>` : html``}`;
}
/** aria-invalid and aria-describedby for a control. Pass the hint's id so one attribute lists the error and the hint. */
export function invalid(id: string, errors: Record<string, string> = {}, hintId?: string): Html {
  if (errors[id]) return html`aria-invalid="true" aria-describedby="${id}-error${hintId ? ` ${hintId}` : ''}"`;
  return hintId ? html`aria-describedby="${hintId}"` : html``;
}
export function fieldError(id: string, errors: Record<string, string> = {}): Html {
  return errors[id] ? html`<p class="field__error" id="${id}-error">${errors[id]}</p>` : html``;
}

/** The five states a step or run can show. Each is a glyph and a word. */
const BADGES: Record<string, { cls: string; word: string }> = {
  queued: { cls: 'wait', word: 'Waiting' }, running: { cls: 'run', word: 'Running' }, cancelling: { cls: 'run', word: 'Stopping' },
  done: { cls: 'done', word: 'Done' }, warn: { cls: 'warn', word: 'Warning' }, skipped: { cls: 'skip', word: 'Skipped' },
  failed: { cls: 'fail', word: 'Failed' }, cancelled: { cls: 'skip', word: 'Stopped' },
};
export function statusBadge(status: string): Html {
  const badge = BADGES[status] ?? { cls: 'wait', word: status };
  return html`<span class="badge badge--${badge.cls}">${badge.word}</span>`;
}
