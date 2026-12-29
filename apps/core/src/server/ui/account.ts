import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Session } from '../../login-auth.ts';
import type { UiContext } from './context.ts';
import { Readable } from 'node:stream';
import { type UiEnv, formText, hiddenCsrf } from './context.ts';
import { html, page, notices, invalid, fieldError } from './html.ts';
import { AddressLimiter, clientAddress, sessionCookie } from './protection.ts';


/** The signed-in account's email address and current workspace name. */
export async function accountProfile(ctx: UiContext, session: Session): Promise<{ email: string; workspace: string }> {
  return (await sql<{ email: string; workspace: string }>`
    select l.email, w.name as workspace from login_identity l join workspace w on w.id = ${session.workspaceId}
    where l.user_id = ${session.userId} limit 1`.execute(ctx.systemDb)).rows[0] ?? { email: '', workspace: '' };
}

/** Settings → Delete account (#28). One page of its own, with the password and CSRF confirmation. */
export function accountDataRoutes(app: Hono<UiEnv>, ctx: UiContext, limiter: AddressLimiter): void {
  // Deliberately no billing or feature gate here: export stays available after a subscription lapses (#34).
  app.get('/settings/export', async c => {
    const session = c.get('session');
    const archive = await ctx.actions.exportAccountData(session);
    const stream = Readable.toWeb(Readable.from(archive.chunks));
    return c.body(stream as ReadableStream, 200, {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${archive.fileName}"`,
      'cache-control': 'no-store',
    });
  });

  app.get('/settings/account/delete', async c => {
    const session = c.get('session');
    const flash = await ctx.auth.takeFlash(session);
    const status = await ctx.actions.accountDeletionStatus(session);
    if (status.lastAdmin) {
      return c.html(page('Delete account', html`${notices(flash)}
        <p>This account is the last instance admin, so it cannot be deleted: the instance would have no admin.</p>
        <p>Make another account the instance admin first, then come back. On a self-hosted instance the operator can
          run <code>lf users promote --email &lt;email&gt;</code> for another account.</p>
        <p><a href="/account">Back to Account</a></p>`, session, false, 'narrow'));
    }
    const errors = flash.errors ?? {};
    const profile = await accountProfile(ctx, session);
    return c.html(page('Delete your account?', html`${notices(flash)}<div class="confirm">
      <dl class="kv" id="delete-account-target"><div><dt>Account</dt><dd>${profile.email}</dd></div><div><dt>Workspace</dt><dd>${profile.workspace}</dd></div></dl>
      <h2>What gets deleted</h2>
      <ul>
        <li>Your account and sign-in, including which versions of the terms and privacy policy you accepted and when.</li>
        <li>Your sessions, connected devices, API tokens, and connected social and newsletter credentials.</li>
        <li>Your mail delivery records (recipient address, kind, status, and time; no message content).</li>
        <li>Any workspace where you are the only member: its personal sources and items, newsletters, captures, votes,
          interests, editions, settings, and schedule.</li>
      </ul>
      <h2>What stays</h2>
      <ul>
        <li>Shared items and their enrichments, which belong to no one.</li>
        <li>Usage counts, with no link to your account.</li>
        <li>In a workspace with other members, the workspace and its content stay for them. Your own votes are deleted,
          and history that named you is anonymised.</li>
      </ul>
      <p><strong>This cannot be undone, not even by the operator.</strong></p>
      <form method="post" action="/settings/account/delete">${hiddenCsrf(session)}
        <div class="field"><label for="password">Confirm with your password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256" ${invalid('password', errors)}>
        ${fieldError('password', errors)}</div>
        <button class="btn btn--danger">Delete my account</button>
      </form>
      <p><a class="btn btn--text" href="/account">Cancel</a></p></div>`, session, false, 'narrow'));
  });

  app.post('/settings/account/delete', async c => {
    const session = c.get('session');
    if (!limiter.allow(clientAddress(c))) {
      await ctx.auth.flash(session, { errors: { password: 'Too many attempts. Try again in a minute.' } });
      return c.redirect('/settings/account/delete', 303);
    }
    const result = await ctx.actions.deleteAccount(session, formText(c.get('form'), 'password'));
    if (result.ok) {
      sessionCookie(c, ctx.config, '');
      return c.html(page('Account deleted', html`<p>Your account and its data have been deleted. Every session has been signed out.</p>
        <p><a href="/">Done</a></p>`));
    }
    if (result.error === 'last-admin') {
      await ctx.auth.flash(session, { errors: { password: 'This is the last instance admin account, so it cannot be deleted.' } });
    } else if (result.error === 'not-found') {
      sessionCookie(c, ctx.config, '');
      return c.html(page('Account deleted', html`<p>This account no longer exists.</p>`));
    } else {
      await ctx.auth.flash(session, { errors: { password: 'Password is incorrect.' } });
    }
    return c.redirect('/settings/account/delete', 303);
  });
}
