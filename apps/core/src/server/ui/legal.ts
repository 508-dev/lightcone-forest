import type { Hono } from 'hono';
import type { Session } from '../../login-auth.ts';
import { acceptCurrentLegalBound, missingConsents, type MissingConsent } from '../../legal/consent.ts';
import { activeLegalDocuments, type LegalSettings } from '../../legal/settings.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { callout, fieldError, html, invalid, join, page, withPageBanner, type Html } from './html.ts';

/** The hidden versions bind an acceptance POST to the versions the reader was shown. */
export function legalHiddenVersions(settings: LegalSettings): Html {
  if (!activeLegalDocuments(settings).length) return html``;
  return html`<input type="hidden" name="terms_version" value="${settings.terms.version}"><input type="hidden" name="privacy_version" value="${settings.privacy.version}">`;
}

/** The required checkbox on any form that creates or claims an account while consent is configured. */
export function legalCheckbox(settings: LegalSettings, errors: Record<string, string> = {}, legend = 'Before you continue'): Html {
  const documents = activeLegalDocuments(settings);
  if (!documents.length) return html``;
  const named = documents.map((document, index) => html`${index ? html` and ` : html``}<a href="${document.url}" rel="noopener">${document.noun}</a> (version ${document.version})`);
  return html`<fieldset id="legal"><legend>${legend}</legend>
    ${legalHiddenVersions(settings)}
    <div class="choices"><label class="choice" for="accept"><input id="accept" name="accept" type="checkbox" value="1" required ${invalid('accept', errors)}><span class="choice__title">I accept the ${join(named)}</span></label></div>
    ${fieldError('accept', errors)}
  </fieldset>`;
}

function documentLinks(missing: readonly MissingConsent[]): Html {
  return html`<ul>${join(missing.map(document => html`<li><a href="${document.url}" rel="noopener">${document.title} (version ${document.version})</a>${document.previousVersion && document.previousVersion !== document.version ? html` <span class="muted">— previously ${document.previousVersion}</span>` : html``}</li>`))}</ul>`;
}

function missingDescription(missing: readonly MissingConsent[]): Html {
  const withPrevious = missing.filter(document => document.previousVersion && document.previousVersion !== document.version);
  if (withPrevious.length === missing.length) {
    if (missing.length === 1) return html`The ${missing[0]!.noun} has changed since you last accepted it. Read the updated document and accept the new version to continue.`;
    const names = missing.map(document => document.noun);
    return html`The ${names.slice(0, -1).join(', ')} and ${names.at(-1)} have changed since you last accepted them. Read the updated documents and accept the new versions to continue.`;
  }
  if (missing.length === 1) return html`Please read and accept the current ${missing[0]!.noun} to continue.`;
  return html`Please read and accept the current terms of use and privacy policy to continue.`;
}

/** Full-page notice that blocks an ordinary reader until the current versions are accepted. */
export function renderConsentNotice(
  session: Session, settings: LegalSettings, missing: readonly MissingConsent[], options: { changed?: boolean } = {},
): string {
  const title = missing.length === 1 ? `${missing[0]!.title} updated` : 'Updated terms and privacy policy';
  return page(title, html`<div class="confirm">
    ${options.changed ? callout('warn', html`<p>The documents changed while you were reading. Please review the new versions and accept them.</p>`, 'alert') : html``}
    <p>${missingDescription(missing)}</p>
    ${documentLinks(missing)}
    <form method="post" action="/consent">${hiddenCsrf(session)}${legalHiddenVersions(settings)}
      <button class="btn btn--primary">Accept and continue</button>
    </form>
    <p class="small muted">You can also <a href="/settings/export">export your data</a> or <a href="/settings/account/delete">delete your account</a> without accepting.</p>
    <form method="post" action="/logout">${hiddenCsrf(session)}<button class="btn btn--text">Sign out</button></form>
  </div>`, undefined, false, 'narrow');
}

/** The same notice for an admin, as a banner above whatever page they opened. */
export function adminConsentBanner(session: Session, missing: readonly MissingConsent[]): Html {
  return callout('warn', html`<h2>${missing.length === 1 ? `${missing[0]!.title} updated` : 'Updated terms and privacy policy'}</h2>
    <p>${missingDescription(missing)}</p>
    ${documentLinks(missing)}
    <p class="actions"><a class="btn btn--sm" href="/consent">Review and accept</a></p>`);
}

const CONSENT_FREE_PATHS = new Set(['/consent', '/logout', '/settings/export', '/settings/account/delete']);

/**
 * Runs after the session is resolved and (for POST) the form is parsed. Readers who have not
 * accepted the current versions see the notice instead of the app; export, deletion, sign-out and
 * the documents stay reachable. Admins are not blocked, but see the banner.
 */
export function consentGuard(app: Hono<UiEnv>, ctx: UiContext): void {
  app.use('*', async (c, next) => {
    const session = c.get('session');
    if (!session) return next();
    const state = await missingConsents(ctx.systemDb, session.userId);
    if (!state.active || !state.missing.length) return next();
    const path = c.req.path;
    if (CONSENT_FREE_PATHS.has(path)) return next();
    if (session.isAdmin) {
      return withPageBanner(adminConsentBanner(session, state.missing), () => next());
    }
    const notice = renderConsentNotice(session, state.settings, state.missing);
    return c.html(notice, c.req.method === 'POST' ? 403 : 200);
  });
}

export function legalRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/consent', async c => {
    const session = c.get('session');
    const state = await missingConsents(ctx.systemDb, session.userId);
    if (!state.active || !state.missing.length) return c.redirect('/today', 303);
    return c.html(renderConsentNotice(session, state.settings, state.missing));
  });

  app.post('/consent', async c => {
    const session = c.get('session');
    const form = c.get('form');
    const outcome = await acceptCurrentLegalBound(ctx.systemDb, session.userId, {
      termsVersion: formText(form, 'terms_version'), privacyVersion: formText(form, 'privacy_version'),
    });
    if (outcome.status === 'stale') {
      if (!outcome.missing.length) return c.redirect('/today', 303);
      return c.html(renderConsentNotice(session, outcome.settings, outcome.missing, { changed: true }));
    }
    if (outcome.status === 'accepted' && outcome.count > 0) {
      await ctx.auth.flash(session, { message: 'Terms and privacy policy accepted.' });
    }
    return c.redirect('/today', 303);
  });
}
