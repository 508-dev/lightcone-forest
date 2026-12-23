import type { Context, Hono } from 'hono';
import type { UiContext, UiEnv } from './context.ts';
import { formText } from './context.ts';
import { html, notices, invalid, fieldError, page } from './html.ts';
import { getCookie } from 'hono/cookie';
import { type AddressLimiter, anonymousCsrf, clientAddress, cookieName, csrfToken, equal, sameOrigin, sessionCookie } from './protection.ts';
import { validMailAddress, resolveMailSettings } from '../../mail/settings.ts';
import { MailNotConfiguredError } from '../../mail/send.ts';
import { signupAvailability, signupLegal, type SignupLegal } from '../../signup/settings.ts';
import {
  RESET_RESPONSE, SIGNUP_RESPONSE, WAITLIST_RESPONSE, SignupFieldError, SignupLimitError,
  requestPasswordReset, requestVerificationByEmail, resendVerificationEmail, signUpAccount,
} from '../../signup/accounts.ts';
import {
  WaitlistInputError, finishWaitlistConfirm, joinWaitlist, removeWaitlistByToken,
  waitlistConfirmInfo, waitlistInviteInfo, waitlistRemovalInfo,
} from '../../signup/waitlist.ts';

export interface SignupLimiters { signup: AddressLimiter; waitlist: AddressLimiter; reset: AddressLimiter }

const notFound = () => page('Not found', html`<p>This page is not available.</p>`);
const mailUnavailable = () => page('Signup unavailable', html`<p>Signup and the waitlist are not available because mail is not set up on this instance.</p>
  <p>An administrator needs to configure mail under Settings → Instance before signup can be opened.</p>`);
const linkUnavailable = (title: string, message: string) => page(title, html`<p>${message}</p>`);
const INVALID_LINK = 'This link is invalid, expired or used.';

function retryText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return `Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

function redirectMessage(c: Context<UiEnv>, location: string, message: string): Response {
  return c.body(message, 303, { Location: location, 'content-type': 'text/plain; charset=utf-8' });
}

function tooMany(c: Context<UiEnv>, message: string, limiter: AddressLimiter): Response {
  const retry = limiter.retryAfterMs(clientAddress(c));
  const seconds = Math.max(1, Math.ceil(retry / 1000));
  c.header('Retry-After', String(seconds));
  return c.html(page('Too many requests', html`<p>${message}</p><p>${retryText(retry || 60_000)}</p>`), 429);
}

function legalBlock(legal: SignupLegal, errors: Record<string, string>) {
  if (!legal.termsUrl && !legal.privacyUrl) return html``;
  const terms = legal.termsUrl ? html`<a href="${legal.termsUrl}" rel="noopener">Terms of use</a>` : html``;
  const privacy = legal.privacyUrl ? html`<a href="${legal.privacyUrl}" rel="noopener">Privacy policy</a>` : html``;
  const joined = legal.termsUrl && legal.privacyUrl ? html`${terms} and ${privacy}` : html`${terms}${privacy}`;
  // #32 owns the fuller terms/privacy configuration; this is the one marked place on the signup page.
  return html`<fieldset id="legal"><legend>Before you sign up</legend>
    <label for="accept"><input id="accept" name="accept" type="checkbox" value="1" required ${invalid('accept', errors)}> I accept the ${joined}</label>
    ${fieldError('accept', errors)}
  </fieldset>`;
}

function signupFormPage(opts: {
  csrf: string; legal: SignupLegal; errors?: Record<string, string>; values?: Record<string, string>;
  message?: string; inviteToken?: string; title?: string;
}) {
  const errors = opts.errors ?? {};
  return page(opts.title ?? 'Create an account', html`
    ${notices({ message: opts.message, errors })}
    <form method="post" action="/signup">
      <input type="hidden" name="csrf" value="${opts.csrf}">
      ${opts.inviteToken ? html`<input type="hidden" name="invite" value="${opts.inviteToken}">` : html``}
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" required maxlength="320" value="${opts.values?.email ?? ''}" ${invalid('email', errors)}>
      ${fieldError('email', errors)}
      <label for="password">Password (12–256 characters)</label>
      <input id="password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="256" ${invalid('password', errors)}>
      ${fieldError('password', errors)}
      ${legalBlock(opts.legal, errors)}
      <button>Create account</button>
    </form>
    <p>You can sign in right away. Editions start once your email address is verified.</p>
    <p>Already have an account? <a href="/login">Sign in</a>.</p>`);
}

function waitlistFormPage(opts: { csrf: string; errors?: Record<string, string>; values?: Record<string, string>; message?: string }) {
  const errors = opts.errors ?? {};
  return page('Join the waitlist', html`
    ${notices({ message: opts.message, errors })}
    <p>Leave your email address and we’ll send a link to confirm it. We’ll email you when an invitation is available.</p>
    <form method="post" action="/waitlist">
      <input type="hidden" name="csrf" value="${opts.csrf}">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required maxlength="320" value="${opts.values?.email ?? ''}" ${invalid('email', errors)}>
      ${fieldError('email', errors)}
      <button>Join the waitlist</button>
    </form>
    <p>Every waitlist email has a link to remove your address. Unconfirmed entries are deleted after 7 days.</p>
    <p>Already have an account? <a href="/login">Sign in</a>.</p>`);
}

function passwordFormPage(opts: { title: string; csrf: string; action: string; email?: string; errors?: Record<string, string>; intro?: string; button?: string }) {
  const errors = opts.errors ?? {};
  return page(opts.title, html`
    ${notices({ errors })}
    ${opts.intro ? html`<p>${opts.intro}</p>` : html``}
    ${opts.email ? html`<p>For ${opts.email}.</p>` : html``}
    <form method="post" action="${opts.action}">
      <input type="hidden" name="csrf" value="${opts.csrf}">
      <label for="password">New password (12–256 characters)</label>
      <input id="password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="256" ${invalid('password', errors)}>
      ${fieldError('password', errors)}
      <button>${opts.button ?? 'Set new password'}</button>
    </form>`);
}

export function publicSignupRoutes(app: Hono<UiEnv>, ctx: UiContext, scryptLimiter: AddressLimiter, limiters: SignupLimiters): void {
  const db = ctx.systemDb;
  const config = ctx.config;

  const joinWaitlistRequest = async (c: Context<UiEnv>, form: Record<string, string | File>) => {
    const address = clientAddress(c);
    if (!limiters.waitlist.allow(address)) return tooMany(c, 'Too many waitlist requests from this address in the last hour.', limiters.waitlist);
    try {
      await joinWaitlist(db, formText(form, 'email'));
    } catch (error) {
      if (error instanceof WaitlistInputError) {
        const fresh = anonymousCsrf(c, config, true);
        const errors = { email: error.message };
        return c.html(waitlistFormPage({ csrf: fresh, errors, values: { email: formText(form, 'email').slice(0, 320) } }));
      }
      if (error instanceof MailNotConfiguredError) return c.html(mailUnavailable(), 403);
      throw error;
    }
    return redirectMessage(c, '/waitlist?sent=1', WAITLIST_RESPONSE);
  };

  app.get('/signup', async c => {
    const availability = await signupAvailability(db);
    if (availability.unavailableReason === 'closed') return c.html(notFound(), 404);
    if (availability.unavailableReason === 'mail') return c.html(mailUnavailable());
    const sent = c.req.query('sent');
    const invite = c.req.query('invite')?.trim() ?? '';
    if (invite) {
      const info = await waitlistInviteInfo(db, invite);
      if (!info) return c.html(linkUnavailable('Invitation unavailable', 'This invitation link is invalid, expired or already used.'), 400);
      const csrf = anonymousCsrf(c, config, true);
      return c.html(signupFormPage({ csrf, legal: signupLegal(), inviteToken: invite,
        values: { email: info.email }, message: sent === 'account' ? SIGNUP_RESPONSE : undefined }));
    }
    if (availability.mode === 'waitlist') {
      const csrf = anonymousCsrf(c, config, true);
      const message = sent === 'account' ? SIGNUP_RESPONSE : (sent === 'waitlist' || sent === '1' ? WAITLIST_RESPONSE : undefined);
      return c.html(waitlistFormPage({ csrf, message }));
    }
    const csrf = anonymousCsrf(c, config, true);
    return c.html(signupFormPage({ csrf, legal: signupLegal(), message: sent === 'account' || sent === '1' ? SIGNUP_RESPONSE : undefined }));
  });

  app.get('/waitlist', async c => {
    const availability = await signupAvailability(db);
    if (availability.unavailableReason === 'closed' || availability.mode !== 'waitlist') return c.html(notFound(), 404);
    if (availability.unavailableReason === 'mail') return c.html(mailUnavailable());
    const csrf = anonymousCsrf(c, config, true);
    return c.html(waitlistFormPage({ csrf, message: c.req.query('sent') === '1' ? WAITLIST_RESPONSE : undefined }));
  });

  app.post('/waitlist', async c => {
    const availability = await signupAvailability(db);
    if (availability.unavailableReason === 'closed' || availability.mode !== 'waitlist') return c.html(notFound(), 404);
    if (availability.unavailableReason === 'mail') return c.html(mailUnavailable(), 403);
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    return joinWaitlistRequest(c, form);
  });

  app.post('/signup', async c => {
    const availability = await signupAvailability(db);
    if (availability.unavailableReason === 'closed') return c.html(notFound(), 404);
    if (availability.unavailableReason === 'mail') return c.html(mailUnavailable(), 403);
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    const inviteToken = (formText(form, 'invite') || c.req.query('invite') || '').trim();
    if (availability.mode === 'waitlist' && !inviteToken) return joinWaitlistRequest(c, form);
    const address = clientAddress(c);
    if (!limiters.signup.allow(address)) return tooMany(c, 'Too many signup attempts from this address in the last hour.', limiters.signup);
    if (!scryptLimiter.allow(address)) {
      c.header('Retry-After', '60');
      return c.html(page('Too many requests', html`<p>Too many requests, try again in a minute.</p>`), 429);
    }
    const legal = signupLegal();
    try {
      await signUpAccount(db, {
        email: formText(form, 'email'), password: formText(form, 'password'), inviteToken,
        accept: formText(form, 'accept') === '1', legalRequired: !!(legal.termsUrl || legal.privacyUrl),
      });
    } catch (error) {
      if (error instanceof SignupLimitError) {
        c.header('Retry-After', '3600');
        return c.html(page('Signup temporarily limited', html`<p>${error.message}</p>`), 429);
      }
      if (error instanceof SignupFieldError) {
        if (error.field === 'invite') return c.html(linkUnavailable('Invitation unavailable', error.message), 400);
        const fresh = anonymousCsrf(c, config, true);
        const errors = { [error.field]: error.message };
        const values = { email: formText(form, 'email').slice(0, 320) };
        if (inviteToken) {
          const info = await waitlistInviteInfo(db, inviteToken);
          if (info) return c.html(signupFormPage({ csrf: fresh, legal, errors, values: { email: info.email }, inviteToken }));
        }
        return c.html(signupFormPage({ csrf: fresh, legal, errors, values }));
      }
      if (error instanceof MailNotConfiguredError) return c.html(mailUnavailable(), 403);
      throw error;
    }
    return redirectMessage(c, '/signup?sent=account', SIGNUP_RESPONSE);
  });

  app.get('/forgot-password', async c => {
    const mail = await resolveMailSettings(db);
    if (!mail.config) return c.html(page('Forgot password', html`<p>Password reset by email is not available because mail is not set up on this instance.</p><p><a href="/login">Back to sign in</a></p>`));
    const csrf = anonymousCsrf(c, config, true);
    return c.html(page('Forgot password', html`
      ${notices({ message: c.req.query('sent') === '1' ? RESET_RESPONSE : undefined })}
      <p>Enter the email address for your account and we’ll send a link to set a new password.</p>
      <form method="post" action="/forgot-password">
        <input type="hidden" name="csrf" value="${csrf}">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" autocomplete="username" required maxlength="320">
        <button>Send reset link</button>
      </form>
      <p><a href="/login">Back to sign in</a></p>`));
  });

  app.post('/forgot-password', async c => {
    const mail = await resolveMailSettings(db);
    if (!mail.config) return c.html(page('Forgot password', html`<p>Password reset by email is not available because mail is not set up on this instance.</p>`), 403);
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    const address = clientAddress(c);
    if (!limiters.reset.allow(address)) return tooMany(c, 'Too many password reset requests from this address in the last hour.', limiters.reset);
    const email = formText(form, 'email').trim();
    if (!validMailAddress(email)) {
      const fresh = anonymousCsrf(c, config, true);
      const errors = { email: 'Enter a valid email address.' };
      return c.html(page('Forgot password', html`${notices({ errors })}
        <form method="post" action="/forgot-password"><input type="hidden" name="csrf" value="${fresh}">
        <label for="email">Email</label><input id="email" name="email" type="email" required maxlength="320" value="${email.slice(0, 320)}">
        ${fieldError('email', errors)}<button>Send reset link</button></form>`));
    }
    try { await requestPasswordReset(db, email); }
    catch (error) { if (error instanceof MailNotConfiguredError) return c.html(page('Forgot password', html`<p>Password reset by email is not available because mail is not set up on this instance.</p>`), 403); throw error; }
    return redirectMessage(c, '/forgot-password?sent=1', RESET_RESPONSE);
  });

  app.get('/reset/:token', async c => {
    const token = c.req.param('token');
    const info = await ctx.auth.passwordResetInfo(token);
    if (!info) return c.html(linkUnavailable('Reset link unavailable', INVALID_LINK), 400);
    const csrf = anonymousCsrf(c, config, true);
    return c.html(passwordFormPage({ title: 'Reset your password', csrf, action: `/reset/${encodeURIComponent(token)}`,
      email: info.email, intro: 'Choose a new password. Setting it signs out every other session.' }));
  });

  app.post('/reset/:token', async c => {
    const token = c.req.param('token');
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    const info = await ctx.auth.passwordResetInfo(token);
    if (!info) return c.html(linkUnavailable('Reset link unavailable', INVALID_LINK), 400);
    if (!scryptLimiter.allow(clientAddress(c))) {
      c.header('Retry-After', '60');
      return c.html(page('Too many requests', html`<p>Too many requests, try again in a minute.</p><p><a href="${c.req.path}">Back to the form</a></p>`), 429);
    }
    const result = await ctx.auth.finishPasswordReset(token, formText(form, 'password'));
    if (typeof result !== 'string') {
      sessionCookie(c, config, result.token);
      return c.redirect('/today', 303);
    }
    if (/invalid, expired/.test(result)) return c.html(linkUnavailable('Reset link unavailable', INVALID_LINK), 400);
    const fresh = anonymousCsrf(c, config, true);
    return c.html(passwordFormPage({ title: 'Reset your password', csrf: fresh, action: `/reset/${encodeURIComponent(token)}`,
      email: info.email, errors: { password: result }, intro: 'Choose a new password. Setting it signs out every other session.' }));
  });

  const sessionFor = async (c: Context<UiEnv>) => {
    const token = getCookie(c, cookieName(config));
    return token ? await ctx.auth.resolve(token) : null;
  };

  app.get('/verify/resend', async c => {
    const mail = await resolveMailSettings(db);
    if (!mail.config) return c.html(page('Resend verification email', html`<p>Mail is not set up on this instance, so verification emails can’t be sent.</p>`));
    const session = await sessionFor(c);
    if (session) {
      const csrf = csrfToken(session);
      return c.html(page('Resend verification email', html`
        ${notices({ message: c.req.query('sent') === '1' ? 'If that address has an unverified account, we’ve sent a new link.' : undefined })}
        ${session.emailVerified ? html`<p>Your email address is already verified.</p>` : html`
        <p>We’ll send a new verification link to the address for your account.</p>
        <form method="post" action="/verify/resend">
          <input type="hidden" name="csrf" value="${csrf}">
          <button>Resend verification email</button>
        </form>`}`));
    }
    const csrf = anonymousCsrf(c, config, true);
    return c.html(page('Resend verification email', html`
      ${notices({ message: c.req.query('sent') === '1' ? 'If that address has an unverified account, we’ve sent a new link.' : undefined })}
      <p>Enter your email address and we’ll send a new verification link if the account is unverified.</p>
      <form method="post" action="/verify/resend">
        <input type="hidden" name="csrf" value="${csrf}">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" autocomplete="username" required maxlength="320">
        <button>Resend verification email</button>
      </form>
      <p><a href="/login">Back to sign in</a></p>`));
  });

  app.post('/verify/resend', async c => {
    const form = await c.req.parseBody();
    const session = await sessionFor(c);
    if (session) {
      if (!sameOrigin(c, config) || !equal(formText(form, 'csrf'), csrfToken(session))) {
        return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
      }
      const outcome = await resendVerificationEmail(db, session.userId);
      const message = outcome === 'sent' ? 'Verification email sent. Check your inbox.'
        : outcome === 'already-verified' ? 'Your email address is already verified.'
        : outcome === 'cooldown' ? 'Please wait a minute before asking for another verification email.'
        : outcome === 'rate-limited' ? 'Too many verification messages in the last hour. Try again in an hour.'
        : 'Could not send a verification email right now.';
      await ctx.auth.flash(session, { message });
      return c.redirect('/today', 303);
    }
    const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    const mail = await resolveMailSettings(db);
    if (!mail.config) return c.html(page('Resend verification email', html`<p>Mail is not set up on this instance, so verification emails can’t be sent.</p>`), 403);
    const email = formText(form, 'email').trim();
    if (!validMailAddress(email)) {
      const fresh = anonymousCsrf(c, config, true);
      const errors = { email: 'Enter a valid email address.' };
      return c.html(page('Resend verification email', html`${notices({ errors })}
        <form method="post" action="/verify/resend"><input type="hidden" name="csrf" value="${fresh}">
        <label for="email">Email</label><input id="email" name="email" type="email" required maxlength="320" value="${email.slice(0, 320)}">
        ${fieldError('email', errors)}<button>Resend verification email</button></form>`));
    }
    try { await requestVerificationByEmail(db, email); }
    catch (error) { if (error instanceof MailNotConfiguredError) return c.html(page('Resend verification email', html`<p>Mail is not set up on this instance, so verification emails can’t be sent.</p>`), 403); throw error; }
    return redirectMessage(c, '/verify/resend?sent=1', 'If that address has an unverified account, we’ve sent a new link.');
  });
  app.get('/verify/:token', async c => {
    const token = c.req.param('token');
    const info = await ctx.auth.verifyEmailInfo(token);
    if (!info) return c.html(linkUnavailable('Verification link unavailable', INVALID_LINK), 400);
    const csrf = anonymousCsrf(c, config, true);
    return c.html(page('Verify your email address', html`
      <p>Confirm that ${info.email} is your email address.</p>
      <form method="post" action="/verify/${encodeURIComponent(token)}">
        <input type="hidden" name="csrf" value="${csrf}">
        <button>Verify email address</button>
      </form>`));
  });

  app.post('/verify/:token', async c => {
    const token = c.req.param('token');
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    const result = await ctx.auth.finishEmailVerification(token);
    if (result !== 'ok') return c.html(linkUnavailable('Verification link unavailable', INVALID_LINK), 400);
    return c.html(page('Email verified', html`<p>Your email address is verified. You can now sign in and make editions.</p>
      <p><a href="/login">Sign in</a></p>`));
  });

  app.get('/waitlist/confirm/:token', async c => {
    const token = c.req.param('token');
    const info = await waitlistConfirmInfo(db, token);
    if (!info) return c.html(linkUnavailable('Waitlist link unavailable', INVALID_LINK), 400);
    const csrf = anonymousCsrf(c, config, true);
    return c.html(page('Confirm your waitlist email', html`
      <p>Confirm that ${info.email} should join the Lightcone Forest waitlist.</p>
      <form method="post" action="/waitlist/confirm/${encodeURIComponent(token)}">
        <input type="hidden" name="csrf" value="${csrf}">
        <button>Confirm my address</button>
      </form>`));
  });

  app.post('/waitlist/confirm/:token', async c => {
    const token = c.req.param('token');
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    const ok = await finishWaitlistConfirm(db, token);
    if (!ok) return c.html(linkUnavailable('Waitlist link unavailable', INVALID_LINK), 400);
    return c.html(page('Waitlist confirmed', html`<p>Your email address is confirmed on the waitlist. We’ll email you when an invitation is available.</p>`));
  });

  app.get('/waitlist/remove/:token', async c => {
    const token = c.req.param('token');
    const info = await waitlistRemovalInfo(db, token);
    if (!info) return c.html(linkUnavailable('Waitlist removal', 'This address is not on the waitlist.'), 400);
    const csrf = anonymousCsrf(c, config, true);
    return c.html(page('Remove from waitlist', html`
      <p>Remove ${info.email} from the Lightcone Forest waitlist? This deletes the entry and you will receive no more waitlist messages.</p>
      <form method="post" action="/waitlist/remove/${encodeURIComponent(token)}">
        <input type="hidden" name="csrf" value="${csrf}">
        <button>Remove this address</button>
      </form>`));
  });

  app.post('/waitlist/remove/:token', async c => {
    const token = c.req.param('token');
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) {
      return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    }
    const ok = await removeWaitlistByToken(db, token);
    if (!ok) return c.html(linkUnavailable('Waitlist removal', 'This address is not on the waitlist.'), 400);
    return c.html(page('Removed from waitlist', html`<p>This address has been removed from the waitlist.</p>`));
  });

}
