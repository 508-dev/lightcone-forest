import { AsyncLocalStorage } from 'node:async_hooks';
import type { Flash, Session } from '../../login-auth.ts';
import { stylesheetHref } from './assets.ts';
import { currentSourceUrl } from './source-url.ts';
const searchIndexing = new AsyncLocalStorage<boolean>();
const requestPath = new AsyncLocalStorage<string>();
const pageBanner = new AsyncLocalStorage<Html>();
/** Run a request with the instance's search-indexing setting visible to page(). */
export function withSearchIndexing<T>(allowed: boolean, fn: () => T): T { return searchIndexing.run(allowed, fn); }
/** The effective indexing value for the current request; demo pages emit the robots meta at send time. */
export function searchIndexingAllowed(): boolean { return searchIndexing.getStore() === true; }
/** Run a request with its path visible to page(), so the navigation can mark the current page. */
export function withRequestPath<T>(path: string, fn: () => T): T { return requestPath.run(path, fn); }
/** Run a request with a banner rendered under the page title (used for admins who owe acceptance). */
export function withPageBanner<T>(banner: Html, fn: () => T): T { return pageBanner.run(banner, fn); }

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
/** The form's default submit button: first in the form so Enter takes the main action, hidden from view, focus and assistive technology. */
export function defaultSubmit(name?: string, value?: string): Html {
  return html`<button type="submit" hidden${name ? html` name="${name}"` : html``}${value !== undefined ? html` value="${value}"` : html``}>Save</button>`;
}
export const LOGO = '<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 1.5 6.2 9h3L4.6 15h4.1L5.2 20.2h5.6V23h2.4v-2.8h5.6L15.3 15h4.1L14.8 9h3z"/></svg>';

interface NavItem { href: string; label: string; admin?: boolean; match: RegExp }
/** The destinations and their order. `match` says which paths count as being "in" that destination. */
const NAV: readonly NavItem[] = [
  { href: '/today', label: 'Today', match: /^\/(today|runs|start)(\/|$)/ },
  { href: '/editions', label: 'Editions', match: /^\/editions(\/|$)/ },
  { href: '/sources', label: 'Sources', match: /^\/(sources|social|newsletters)(\/|$)/ },
  { href: '/settings', label: 'Settings', match: /^(?:\/admin(?:\/|$)|\/settings(?!\/(account|export|billing)(?:\/|$))(?:\/|$)|\/feed-reader(?:\/|$))/ },
  { href: '/account', label: 'Account', match: /^\/(account|devices|settings\/(export|account|billing))(\/|$)/ },
];

/** A second-level index of the pages inside one top-level destination. */
export interface SubnavItem { href: string; label: string; current?: boolean }
export function subnav(label: string, items: readonly SubnavItem[]): Html {
  return html`<nav class="subnav manage-subnav" aria-label="${label}"><ul>${join(items.map(item =>
    html`<li><a href="${item.href}"${item.current ? raw(' aria-current="page"') : raw('')}>${item.label}</a></li>`))}</ul></nav>`;
}
export function sourcesSubnav(current: 'sources' | 'social' | 'newsletters'): Html {
  return subnav('Sources', [
    { href: '/sources', label: 'Feeds', current: current === 'sources' },
    { href: '/sources/social', label: 'Social', current: current === 'social' },
    { href: '/sources/newsletters', label: 'Newsletters', current: current === 'newsletters' },
  ]);
}
export function settingsSubnav(session: Session, current: 'settings' | 'edition' | 'interests' | 'delivery' | 'usage' | 'models' | 'schedule' | 'instance', options: { readerSchedules?: boolean; usage?: boolean } = {}): Html {
  const readerItems: SubnavItem[] = [
    { href: '/settings/edition', label: 'Edition', current: current === 'edition' },
    { href: '/settings/interests', label: 'Interests', current: current === 'interests' },
    { href: '/settings/delivery', label: 'Delivery', current: current === 'delivery' },
  ];
  if (options.usage) readerItems.push({ href: '/settings/usage', label: 'Usage', current: current === 'usage' });
  const adminItems: SubnavItem[] = session.isAdmin ? [
    { href: '/settings/models', label: 'Models', current: current === 'models' },
    { href: '/settings/schedule', label: 'Instance schedule', current: current === 'schedule' },
    { href: '/settings/instance', label: 'Instance', current: current === 'instance' },
    { href: '/admin', label: 'Operator console', current: false },
  ] : [];
  const link = (item: SubnavItem): Html => html`<li><a href="${item.href}"${item.current ? raw(' aria-current="page"') : raw('')}>${item.label}</a></li>`;
  const group = (label: string, items: SubnavItem[], extra = ''): Html => html`<div class="subnav__group${extra}">
    <p class="subnav__group-label">${label}</p>
    <ul class="subnav__group-list" aria-label="${label}">${join(items.map(link))}</ul>
  </div>`;
  if (!adminItems.length) {
    return html`<nav class="subnav manage-subnav subnav--inline" aria-label="Settings"><ul>${join(readerItems.map(link))}</ul></nav>`;
  }
  const currentLabel = [...readerItems, ...adminItems].find(item => item.current)?.label;
  const summary = currentLabel
    ? html`<span class="subnav-menu__title">Settings:</span> <span class="subnav-menu__current">${currentLabel}</span>`
    : html`<span class="subnav-menu__title">Settings</span>`;
  return html`<nav class="subnav manage-subnav subnav--grouped subnav--tabs" aria-label="Settings">
    <div class="subnav-menu__panel">${group('Your edition', readerItems)}${group('This instance', adminItems, ' subnav__group--instance')}</div>
  </nav><nav class="subnav manage-subnav subnav--grouped subnav--menu" aria-label="Settings">
    <details class="subnav-menu">
      <summary class="subnav-menu__summary">${summary}</summary>
      <div class="subnav-menu__panel">${group('Your edition', readerItems)}${group('This instance', adminItems, ' subnav__group--instance')}</div>
    </details>
  </nav>`;
}

function nav(session: Session): Html {
  const path = requestPath.getStore() ?? '';
  const items = NAV.filter(item => !item.admin || session.isAdmin).map(item =>
    html`<li><a href="${item.href}"${item.match.test(path) ? raw(' aria-current="page"') : raw('')}>${item.label}</a></li>`);
  return html`<nav class="nav" aria-label="Main"><ul>${join(items)}</ul></nav>`;
}

/**
 * The page shell. `layout: 'narrow'` is for sign-in, confirmations and errors: one short column.
 * `layout: 'edition'` is for the edition: the strip holds only the navigation, and the body brings its
 * own masthead (the nameplate links to Today, and the dateline holds the page's one h1).
 * The wordmark always links to Today (signed-out readers land on sign-in from there).
 */
export function page(title: string, body: Html, session?: Session, refresh = false, layout: 'wide' | 'narrow' | 'edition' = 'wide', titleMarkup?: Html, homeHref = '/today', canonical?: string): string {
  const own = layout === 'edition';
  const robots = searchIndexing.getStore() === true ? '' : '<meta name="robots" content="noindex, nofollow">';
  const path = requestPath.getStore() ?? '';
  const back = session && (path === '/settings/billing' || path === '/account/devices')
    ? html`<nav aria-label="Account"><a href="/account">Back to Account</a></nav>`
    : session && /^\/settings\/(?!account(?:\/|$)|export(?:\/|$)|billing(?:\/|$))[^/]+\/.+/.test(path)
      ? html`<nav aria-label="Settings"><a href="/settings">All settings</a></nav>`
      : html``;
  const banner = pageBanner.getStore() ?? html``;
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">${raw(robots)}<script type="module" src="/static/app.js"></script><meta name="viewport" content="width=device-width, initial-scale=1">${refresh?html`<noscript><meta http-equiv="refresh" content="5"></noscript>`:html``}<title>${title} · Lightcone Forest</title><link rel="icon" href="/favicon.ico" type="image/x-icon">${canonical ? html`<link rel="canonical" href="${canonical}">` : html``}<link rel="stylesheet" href="${stylesheetHref}"></head><body><a class="skip" href="#main">Skip to content</a><div class="sheet"><header class="top${own ? ' top--bare' : ''}">${own ? html`` : html`<a class="brand" href="${homeHref}">${raw(LOGO)}<span>Lightcone Forest</span></a>`}${session ? nav(session) : html``}</header><p id="live-status" class="sr" role="status" aria-live="polite" aria-atomic="true"></p><main id="main" tabindex="-1"${layout === 'narrow' ? raw(' class="page--narrow"') : raw('')}>${own ? html`` : html`<h1 class="page-title">${titleMarkup ?? title}</h1>`}${back}${banner}${body}</main><footer class="foot"><p>Your sources. Your edition. · <a href="${currentSourceUrl()}" rel="noopener noreferrer">Source code</a></p></footer></div></body></html>`.value;
}

const NOTICE_KINDS = { info: 'info', ok: 'ok', warn: 'warn', err: 'err' } as const;
/** A notice: a glyph (drawn by CSS), a left bar and words. `role` is only for notices that appear after an action. */
export function callout(kind: keyof typeof NOTICE_KINDS, body: Html, role?: 'status' | 'alert'): Html {
  return html`<div class="notice notice--${NOTICE_KINDS[kind]}"${role ? raw(` role="${role}"`) : raw('')}>${body}</div>`;
}
/** Saved confirmation and the form-level error summary, from the flash. Pass the section id to place a redirected notice inside that section. */
export function notices(flash: Flash, section?: string): Html {
  const errors = section === undefined ? Object.entries(flash.errors ?? {}) : [];
  const showMessage = Boolean(flash.message) && (section === undefined ? !flash.section : flash.section === section);
  return html`${showMessage ? html`<div class="notice notice--ok" data-announce="${flash.message}"><p>${flash.message}</p></div>` : html``}
    ${errors.length ? html`<section class="notice notice--err" role="alert" aria-labelledby="error-heading"><h2 id="error-heading">Please check the form</h2><ul>${join(errors.map(([field, message]) => html`<li><a href="#${field}">${message}</a></li>`))}</ul></section>` : html``}`;
}
/** aria-invalid and aria-describedby for a control. Pass the hint's id or ids so one attribute lists the error and every hint. */
export function invalid(id: string, errors: Record<string, string> = {}, hintIds?: string | readonly string[]): Html {
  const hints = hintIds === undefined ? [] : (typeof hintIds === 'string' ? [hintIds] : [...hintIds]);
  const ids = errors[id] ? [`${id}-error`, ...hints] : hints;
  const invalidAttr = errors[id] ? html`aria-invalid="true"` : html``;
  return html`${invalidAttr}${ids.length ? html`${invalidAttr.value ? ' ' : ''}aria-describedby="${ids.join(' ')}"` : html``}`;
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
