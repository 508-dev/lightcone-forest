import { AsyncLocalStorage } from 'node:async_hooks';
import type { Flash, Session } from '../../login-auth.ts';
import { csrfToken } from './protection.ts';
const searchIndexing = new AsyncLocalStorage<boolean>();
/** Run a request with the instance's search-indexing setting visible to page(). */
export function withSearchIndexing<T>(allowed: boolean, fn: () => T): T { return searchIndexing.run(allowed, fn); }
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
export function page(title: string, body: Html, session?: Session, refresh = false): string {
  const nav = session ? html`<nav aria-label="Main"><a href="/today">Today</a><a href="/editions">Editions</a><a href="/sources">Sources &amp; feeds</a><a href="/settings/edition">Edition settings</a>${session.isAdmin ? html`<a href="/settings/models">Models</a><a href="/settings/schedule">Schedule</a><a href="/settings/instance">Instance</a>` : html``}<a href="/devices">Connected devices</a><a href="/account">Account</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${csrfToken(session)}"><button>Sign out</button></form></nav>` : html``;
  const robots = searchIndexing.getStore() === true ? '' : '<meta name="robots" content="noindex, nofollow">';
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">${raw(robots)}<script type="module" src="/static/app.js"></script><meta name="viewport" content="width=device-width, initial-scale=1">${refresh?html`<noscript><meta http-equiv="refresh" content="5"></noscript>`:html``}<title>${title} · Lightcone Forest</title><link rel="stylesheet" href="/static/app.css"></head><body><a class="skip" href="#main">Skip to content</a><header><p class="brand">Lightcone Forest</p>${nav}</header><p id="live-status" role="status" aria-live="polite" aria-atomic="true"></p><main id="main" tabindex="-1"><h1>${title}</h1>${body}</main><footer><p>Your sources. Your edition.</p></footer></body></html>`.value;
}
export function notices(flash: Flash): Html {
  const errors = Object.entries(flash.errors ?? {});
  return html`${flash.message ? html`<p class="notice" role="status">${flash.message}</p>` : html``}
    ${errors.length ? html`<section class="errors" role="alert" aria-labelledby="error-heading"><h2 id="error-heading">Please check the form</h2><ul>${join(errors.map(([field, message]) => html`<li><a href="#${field}">${message}</a></li>`))}</ul></section>` : html``}`;
}
export function invalid(id: string, errors: Record<string, string> = {}): Html {
  return errors[id] ? html`aria-invalid="true" aria-describedby="${id}-error"` : html``;
}
export function fieldError(id: string, errors: Record<string, string> = {}): Html {
  return errors[id] ? html`<p class="field-error" id="${id}-error">${errors[id]}</p>` : html``;
}
