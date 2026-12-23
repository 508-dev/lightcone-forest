import type { Hono } from 'hono';
import type { Session } from '../../login-auth.ts';
import type { MailSettings } from '../../newsletters/store.ts';
import { StepFailure } from '../../pipeline/runner.ts';
import { html, page, notices, invalid, fieldError, sourcesSubnav, type Html } from './html.ts';
import { formText, hiddenCsrf, type UiEnv, type UiContext } from './context.ts';
import { AddressLimiter, clientAddress } from './protection.ts';
import { forwardingBlock } from './forwarding.ts';
import { workspaceZone } from './time.ts';
export function newsletterSection(settings:MailSettings|null,session:Session,secrets:boolean,python:boolean,errors?:Record<string,string>,forwarding?:Html) {
  const connectionTitle = forwarding ? 'Or connect a mailbox' : 'Mailbox connection';
  return html`<section class="section" id="newsletters" aria-labelledby="newsletters-heading"><h2 id="newsletters-heading">Delivery methods</h2>
    ${forwarding??html``}
    <h3>${connectionTitle}</h3>
    <p>${settings?'Connected. Fetch newsletters from Today.':'Connect a mailbox or a folder for your newsletters.'} Nothing is fetched until you ask.</p>
    ${!python?html`<p>Python 3 is not available. Install Python 3 to fetch newsletters.</p>`:html``}
    ${!secrets?html`<p>Set LF_SECRETS_KEY to connect newsletters.</p>`:html`
    <details class="disclosure" ${errors?.['imap-host'] ? html`open` : html``}><summary>${settings ? 'Change mailbox connection' : 'Connect a mailbox'}</summary>
    <form data-swap="#main" method="post" action="/newsletters">${hiddenCsrf(session)}<fieldset class="stack"><legend>Mailbox connection</legend>
    <div class="field"><label for="imap-host">IMAP host</label><input id="imap-host" name="host" required maxlength="253" value="${settings?.host??''}" ${invalid('imap-host',errors)}>${fieldError('imap-host',errors)}</div>
    <div class="field"><label for="imap-port">Port</label><select id="imap-port" name="port"><option value="993">993 — TLS</option><option value="143" ${settings?.port===143?html`selected`:html``}>143 — STARTTLS</option></select></div>
    <div class="field"><label for="imap-user">User</label><input id="imap-user" name="user" required maxlength="320" autocomplete="off" value="${settings?.user??''}"></div>
    <div class="field"><label for="imap-password">Password (enter to save)</label><input type="password" id="imap-password" name="password" required maxlength="4096" autocomplete="new-password"></div>
    <div class="field"><label for="imap-folder">Folder</label><input id="imap-folder" name="folder" required maxlength="200" value="${settings?.folder??'INBOX'}"></div>
    <label class="choice" for="imap-seen"><input id="imap-seen" type="checkbox" name="markSeen" value="1" ${settings?.markSeen!==false?html`checked`:html``}><span class="choice__title">Mark imported mail as read</span></label>
    <button class="${forwarding ? 'btn' : 'btn btn--primary'}">Save newsletter connection</button></fieldset></form>
    ${settings&&python?html`<form data-swap="#main" method="post" action="/newsletters/test">${hiddenCsrf(session)}<p>Test connection logs in and counts messages. It does not fetch or mark mail.</p><button class="btn">Test connection</button></form>`:html``}
    </details>`}
  </section>`;
}
export function newsletterRoutes(app:Hono<UiEnv>,ctx:UiContext):void {
  const limiter=new AddressLimiter();
  app.get('/newsletters', c => c.redirect('/sources/newsletters', 303));
  app.get('/sources/newsletters', async c => {
    const session = c.get('session'); const flash = await ctx.auth.takeFlash(session);
    const [mailbox, forwarding, zone] = await Promise.all([ctx.actions.mailboxInfo(session), ctx.actions.forwardingView(session), workspaceZone(ctx, session)]);
    return c.html(page('Newsletters', html`${sourcesSubnav('newsletters')}${notices(flash)}
      ${newsletterSection(mailbox, session, ctx.actions.socialAvailable(), await ctx.actions.pythonAvailable(), flash.errors, forwarding ? forwardingBlock(forwarding, session, zone, notices(flash, 'forwarding')) : undefined)}`, session));
  });
  app.post('/newsletters',async c=> {
    const session=c.get('session'),form=c.get('form');
    try {
      await ctx.actions.saveMailbox(session,{host:formText(form,'host').trim(),port:Number(formText(form,'port')) as 143|993,
        user:formText(form,'user').trim(),folder:formText(form,'folder'),markSeen:formText(form,'markSeen')==='1'},formText(form,'password'));
      await ctx.auth.flash(session,{message:'Newsletter connection saved. Test it, then fetch from Today.'});
    } catch {
      await ctx.auth.flash(session,{errors:{'imap-host':ctx.actions.socialAvailable()?
        'Check the mailbox fields. Use port 993 or 143 with STARTTLS.':'Set LF_SECRETS_KEY to connect newsletters.'}});
    }
    return c.redirect('/sources/newsletters',303);
  });
  app.post('/newsletters/test',async c=> {
    const session=c.get('session');
    const allowed=[limiter.allow(`user:${session.userId}`),limiter.allow(`address:${clientAddress(c)}`)];
    if(!allowed.every(Boolean))return c.html(page('Too many requests',html`<p>Try again in a minute.</p>`,session),429);
    try {
      const result=await ctx.actions.testMailbox(session);
      await ctx.auth.flash(session,{message:`Connection works. The folder has ${result.messages} messages. Nothing was fetched or marked.`});
    } catch(error) {
      await ctx.auth.flash(session,{message:error instanceof StepFailure?error.message:'Could not test the mailbox. Check its settings and LF_SECRETS_KEY.'});
    }
    return c.redirect('/sources/newsletters',303);
  });
}
