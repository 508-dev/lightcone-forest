import type { Context } from 'hono';
import type { AppContext } from './context.ts';
import { verifyEditionMailToken } from '../mail/edition-tokens.ts';
import { editionMailAccount, unsubscribeEditionMail } from '../mail/edition-state.ts';
import { callout, html, page as uiPage, type Html } from './ui/html.ts';
import { CSP } from './ui/protection.ts';

function page(title: string, body: Html, status = 200): Response {
  const pageHtml = uiPage(title, body, undefined, false, 'narrow');
  return new Response(pageHtml, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

const invalid = () => page('Unsubscribe link not valid', html`<div class="confirm">
  <p>This unsubscribe link is invalid or no longer applies to an account.</p>
  <a class="btn btn--text" href="/">Go to Today</a></div>`, 400);

function resultPage(): Response {
  return page('Editions by email are off', html`<div class="confirm">
    ${callout('ok', html`<p>You won’t receive future editions by email for this account. You can turn them back on later under Settings → Edition settings.</p>`, 'status')}
    <a class="btn btn--primary" href="/">Go to Today</a></div>`);
}

/**
 * One-click unsubscribe for edition mail (#22). The signed link is the authority, so no sign-in is
 * needed. GET only shows a confirmation button (or the already-off result); the setting changes only
 * on POST. Works without JavaScript (and accepts RFC 8058 one-click POSTs without a CSRF token or
 * Origin header).
 */
export async function editionUnsubscribeHandler(
  c: Context, ctx: AppContext, method: 'get' | 'post',
): Promise<Response> {
  const token = c.req.param('token') ?? '';
  const userId = verifyEditionMailToken(ctx.config.linkSecret, token);
  if (!userId) return invalid();
  const account = await editionMailAccount(ctx.systemDb, userId);
  if (!account) return invalid();
  if (method === 'get') {
    if (!account.edition_mail_enabled) return resultPage();
    return page('Turn off editions by email?', html`<div class="confirm">
      <p>This turns off editions by email for this account. You can turn them back on later under Settings → Edition settings.</p>
      <form method="post" action="/unsubscribe/edition/${token}"><button class="btn btn--primary" type="submit">Turn off edition emails</button></form>
      <a class="btn btn--text" href="/">Keep edition emails</a></div>`);
  }
  const ok = await unsubscribeEditionMail(ctx.systemDb, userId);
  if (!ok) return invalid();
  return resultPage();
}
