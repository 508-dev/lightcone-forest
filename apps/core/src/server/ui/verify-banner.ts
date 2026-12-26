import type { Session } from '../../login-auth.ts';
import { hiddenCsrf } from './context.ts';
import { html, type Html } from './html.ts';

/** A slim verification banner for a reader whose email address is not verified yet. */
export function verifyBanner(session: Session): Html {
  if (session.emailVerified !== false) return html``;
  return html`<section class="verify-banner" id="verify-email" role="status">
    <p><strong>Verify your email address.</strong> Editions start once it’s verified.</p>
    <form method="post" action="/verify/resend">${hiddenCsrf(session)}<button class="btn btn--sm">Resend verification email</button></form>
  </section>`;
}
