import type { Context, Hono } from 'hono';
import type { Session } from '../../login-auth.ts';
import type { RecentMessage } from '../../forwarding/messages.ts';
import { MESSAGE_RETENTION_DAYS } from '../../forwarding/messages.ts';
import { escape, html, join, page, raw, type Html } from './html.ts';
import { hiddenCsrf, type UiEnv, type UiContext } from './context.ts';
import { localTimeShort } from './time.ts';

export interface ForwardingView {
  /** The full address, or null before one is made. */
  address: string | null;
  messages: RecentMessage[];
}

/** Each provider's own help page, and nothing else is linked from the setup steps. */
export const HELP_LINKS = {
  gmail: 'https://support.google.com/mail/answer/10957',
  outlook: 'https://support.microsoft.com/en-us/office/use-rules-to-automatically-forward-messages-45aa9664-4911-4f96-9663-ece42816d746',
  fastmail: 'https://www.fastmail.help/',
  proton: 'https://proton.me/support/email-forwarding',
} as const;

const helpLink = (href: string, label: string) => html`<a href="${href}" rel="noopener noreferrer">${label}</a>`;

function setupHelp(): Html {
  return html`<details class="disclosure" id="forwarding-help"><summary>How to set up forwarding in your mail</summary>
    <p>Do this once in your own mail account. The steps differ a little between services, so each one links to its own help page.</p>
    <h4>Gmail</h4>
    <ol>
      <li>Open Settings, then See all settings, then Forwarding and POP/IMAP, and choose Add a forwarding address. Paste your address above.</li>
      <li>Gmail sends a confirmation message to that address. It appears under Recent messages below; open it there, copy the code, and enter it in Gmail.</li>
      <li>Then create a filter for your newsletters (Settings, Filters and Blocked Addresses, Create a new filter) and choose Forward it to your address.</li>
    </ol>
    <p>${helpLink(HELP_LINKS.gmail, 'Gmail help: forward messages automatically')}</p>
    <h4>Outlook</h4>
    <ol>
      <li>Open Settings, then Mail, then Rules, and add a new rule.</li>
      <li>Choose a condition that picks your newsletters, such as From, then the action Forward to, and enter your address.</li>
      <li>Some work and school accounts do not allow forwarding to outside addresses. If so, ask your administrator or use a mailbox you control.</li>
    </ol>
    <p>${helpLink(HELP_LINKS.outlook, 'Outlook help: use rules to forward messages')}</p>
    <h4>Fastmail</h4>
    <ol>
      <li>Open Settings, then Filters &amp; Rules, and make a new rule that matches your newsletters.</li>
      <li>Add the action Forward to and enter your address. Fastmail may send a confirmation message; it appears under Recent messages below.</li>
    </ol>
    <p>${helpLink(HELP_LINKS.fastmail, 'Fastmail help centre')} (search for rules and forwarding)</p>
    <h4>Proton Mail</h4>
    <ol>
      <li>Open Settings, then Filters, and add a filter that matches your newsletters.</li>
      <li>For the action, choose to forward the message to your address. Forwarding may need a paid plan, and Proton may send a confirmation message that appears under Recent messages below.</li>
    </ol>
    <p>${helpLink(HELP_LINKS.proton, 'Proton help: email forwarding')}</p>
    <h4>Other services</h4>
    <p>Most mail services can forward messages that match a rule. Make a rule that picks your newsletters (by sender, for example), choose the action to forward them to your address, and keep a copy in your own inbox if you like. If the service asks you to confirm the address, the confirmation arrives here and shows under Recent messages below.</p>
    <p>Forward each message as it is. A service that forwards a message as an attachment or adds its own text works less well.</p>
  </details>`;
}

function messageList(messages: RecentMessage[], zone: string): Html {
  if (!messages.length) return html`<div class="notice"><p>Nothing has arrived yet. Send a newsletter to the address above, or use the forwarding steps.</p><p class="actions"><a class="btn btn--text btn--sm" href="#forwarding-help">Set up forwarding in your mail</a></p></div>`;
  return html`<ul class="manage-list forwarding-messages">
    ${join(messages.map(m => html`<li class="manage-row"><div class="manage-row__main">
      <div class="manage-row__title"><span class="manage-row__name">${m.subject || '(no subject)'}</span></div>
      <div class="manage-row__value"><span>From ${m.sender || 'Unknown'}</span><span>Received ${localTimeShort(m.receivedAt, zone)}</span></div>
    </div></li>`))}</ul>
    ${join(messages.filter(m => m.confirmationText).map(m => html`<details class="disclosure" open><summary>Forwarding confirmation: ${m.subject || '(no subject)'}</summary>
      <p>This message came from ${m.sender || 'an unknown sender'}. Find the code or link in it and use it in your mail service. Nothing in it is opened for you; copy any link yourself if you trust it.</p>
      <pre>${m.confirmationText}</pre></details>`))}`;
}

/** The forwarding block of the Newsletters page. Shown only when the instance has an inbound domain. */
export function forwardingBlock(view: ForwardingView, session: Session, zone: string, notice?: Html): Html {
  return html`<div id="forwarding"><h3>Forward newsletters to a private address</h3>${notice ?? html``}
    <p>This needs no mailbox password. You get a private address, and a filter in your own mail forwards newsletters to it. They appear in your next edition like any other newsletter.</p>
    ${view.address === null ? html`
    <div class="actions"><form data-swap="#main" method="post" action="/newsletters/forwarding/create">${hiddenCsrf(session)}<button class="btn btn--primary">Create a forwarding address</button></form></div>` : html`
    <dl class="kv forwarding-address"><div><dt>Your forwarding address</dt><dd><code id="forwarding-address">${raw(escape(view.address).replace(/(@)/g, '$1<wbr>'))}</code> <button class="btn btn--text btn--sm" type="button" data-copy="#forwarding-address" data-copy-announce="Forwarding address copied." aria-label="Copy forwarding address" hidden>Copy</button></dd></div></dl>
    <p class="small muted">Anyone who has this address can send mail into your workspace, so keep it private. If it leaks, make a new one.</p>
    <div class="actions">
    <a class="btn btn--text btn--sm" href="/newsletters/forwarding/rotate" data-confirm>Make a new address</a>
    <a class="btn btn--danger btn--sm" href="/newsletters/forwarding/disable" data-confirm>Turn off forwarding</a>
    </div>
    <p class="small muted">A new address stops the old one at once, so update your forwarding filter. Turning forwarding off deletes the address and its recent messages.</p>
    <h4>Recent messages</h4>
    <p>The sender, subject, and time of the last messages sent to this address are kept for ${MESSAGE_RETENTION_DAYS} days. Mail services send a confirmation message when you add a forwarding address; it shows here.</p>
    ${messageList(view.messages, zone)}`}
    ${setupHelp()}</div>`;
}

export function forwardingRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const off = 'Forwarding is not set up on this instance.';
  const back = async (c: Context<UiEnv>, message: string) => {
    await ctx.auth.flash(c.get('session'), { message, ...(message === off ? {} : { section: 'forwarding' }) });
    return c.redirect('/sources/newsletters#forwarding', 303);
  };
  // The two actions that cannot be taken back ask first, on a page of their own (a dialog when scripts run).
  const confirmPage = (c: Context<UiEnv>, view: ForwardingView, title: string, consequence: Html, action: string, danger: string, keep: string) =>
    c.html(page(title, html`<div class="confirm">
      <dl class="kv"><div><dt>Address</dt><dd><code>${view.address}</code></dd></div></dl>
      <p>${consequence}</p>
      <form method="post" action="${action}">${hiddenCsrf(c.get('session'))}<button class="btn btn--danger">${danger}</button></form>
      <a class="btn btn--text" href="/sources/newsletters#forwarding">${keep}</a></div>`, c.get('session'), false, 'narrow'));
  app.get('/newsletters/forwarding/rotate', async c => {
    const view = await ctx.actions.forwardingView(c.get('session'));
    if (!view?.address) return c.redirect('/sources/newsletters#forwarding', 303);
    return confirmPage(c, view, 'Replace your forwarding address?',
      html`The new address works at once and this one stops at once. Update the forwarding filter in your mail, or newsletters will not arrive.`,
      '/newsletters/forwarding/rotate', 'Make a new address', 'Keep this address');
  });
  app.get('/newsletters/forwarding/disable', async c => {
    const view = await ctx.actions.forwardingView(c.get('session'));
    if (!view?.address) return c.redirect('/sources/newsletters#forwarding', 303);
    return confirmPage(c, view, 'Turn off forwarding?',
      html`This deletes the address and its recent messages, and it stops working at once. Newsletters already in your editions stay.`,
      '/newsletters/forwarding/disable', 'Turn off forwarding', 'Keep forwarding on');
  });
  app.post('/newsletters/forwarding/create', async c =>
    back(c, await ctx.actions.createForwarding(c.get('session')) ? 'Forwarding address created. Set up a filter in your mail to use it.' : off));
  app.post('/newsletters/forwarding/rotate', async c =>
    back(c, await ctx.actions.rotateForwarding(c.get('session')) ? 'New forwarding address made. The old one no longer works, so update your filter.' : off));
  app.post('/newsletters/forwarding/disable', async c => {
    await ctx.actions.disableForwarding(c.get('session'));
    return back(c, 'Forwarding turned off. The address no longer works.');
  });
}
