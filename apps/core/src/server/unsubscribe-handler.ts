import type { Context } from 'hono';
import type { AppContext } from './context.ts';
import { verifyEditionMailToken } from '../mail/edition-tokens.ts';
import { editionMailAccount, unsubscribeEditionMail } from '../mail/edition-state.ts';
import { page as uiPage, raw } from './ui/html.ts';
import { CSP } from './ui/protection.ts';
import { escapeHtml } from '../edition/text.ts';

function page(title: string, body: string, status = 200): Response {
  const html = uiPage(title, raw(body));
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

const invalid = () => page('Lightcone Forest', '<p>This unsubscribe link is invalid or no longer applies to an account.</p>', 400);

/**
 * One-click unsubscribe for edition mail (#22). The signed link is the authority, so no sign-in is
 * needed. GET only shows a confirmation button; the setting changes only on POST. Works without
 * JavaScript (and accepts RFC 8058 one-click POSTs without a CSRF token or Origin header).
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
    return page('Turn off editions by email', `<p>Turn off editions by email for ${escapeHtml(account.email)}?</p>` +
      `<form method="post" action="/unsubscribe/edition/${escapeHtml(token)}"><button type="submit">Turn off edition emails</button></form>` +
      '<p>You can turn them back on later under Settings → Edition settings.</p>');
  }
  const ok = await unsubscribeEditionMail(ctx.systemDb, userId);
  if (!ok) return invalid();
  return page('Editions by email are off', '<p>You won’t receive future editions by email. You can turn them back on under Settings → Edition settings.</p>');
}
