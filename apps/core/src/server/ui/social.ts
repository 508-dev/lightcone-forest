import { localTimeShort } from './time.ts';
import type { Hono, Context } from 'hono';
import type { Session } from '../../login-auth.ts';
import type { AccountSummary, FeedSummary } from '../../social/list.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, page, notices, invalid, fieldError, sourcesSubnav, type Html } from './html.ts';
import { AddressLimiter, clientAddress } from './protection.ts';
import { UiNotFound } from './system-actions.ts';
import { SocialInputError, mastodonConnectError } from '../../social/http.ts';
import { QuotaError } from '../../quotas.ts';
import { workspaceZone } from './time.ts';

export function socialSection(accounts:AccountSummary[],feeds:FeedSummary[],session:Session,available:boolean,errors?:Record<string,string>,zone = 'UTC'):Html {
  const networkName = (network: string) => network === 'bluesky' ? 'Bluesky' : 'Mastodon';
  const accountRows = accounts.map(a => {
    const network = networkName(a.network);
    const accountFeeds = feeds.filter(f => f.credential_id === a.id);
    const status = a.disconnected_at ? html`<span class="badge badge--skip">Disconnected</span>` : html`<span class="badge badge--done">Connected</span>`;
    return html`<li class="manage-row social-account">
      <div class="manage-row__main">
        <div class="manage-row__title"><span class="manage-row__name">${network}</span>${status}</div>
        <div class="manage-row__value"><span>@${a.handle}</span><span>${a.server}</span><span>${a.posts} posts in the last 7 days</span><span>Last used ${localTimeShort(a.last_used_at,zone)}</span>${a.last_error ? html`<span>Last error: ${a.last_error}</span>` : html``}</div>
      </div>
      <div class="manage-row__actions">${!a.disconnected_at ? html`<form data-swap="#main" method="post" action="/social/${a.id}/fetch">${hiddenCsrf(session)}<button class="btn btn--text btn--sm" aria-label="Fetch now ${network} @${a.handle}">Fetch now</button></form>` : html``}</div>
      <details class="manage-row__more" ${errors?.[`input-${a.id}`] || errors?.[`kind-${a.id}`] ? html`open` : html``}><summary aria-label="Manage ${network} @${a.handle}">Manage ${network}</summary>
        <p>${a.disconnected_at ? 'Disconnected' : 'Connected'} as @${a.handle} on ${a.server}. Fetched posts remain after disconnecting.</p>
        ${!a.disconnected_at ? html`<div class="actions">
          <a class="btn btn--danger btn--sm" aria-label="Disconnect @${a.handle}" data-confirm href="/social/${a.id}/disconnect">Disconnect</a>
          <a class="btn btn--text btn--sm" href="/social/${a.id}/lists">Choose a list</a>
        </div>` : html``}
        ${accountFeeds.length ? html`<ul class="manage-list social-feeds">${join(accountFeeds.map(f => html`<li class="manage-row">
          <div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${f.title}</span>${f.enabled ? html`<span class="badge badge--done">Enabled</span>` : html`<span class="badge badge--skip">Disabled</span>`}</div>
          <div class="manage-row__value"><span>${f.kind}</span><span>${f.posts} posts in the last 7 days</span><span>Last fetched: ${localTimeShort(f.last_fetch_at,zone)}</span>${f.last_error ? html`<span>Last error: ${f.last_error}</span>` : html``}</div></div>
          ${!a.disconnected_at ? html`<div class="manage-row__actions"><form data-swap="#main" method="post" action="/social/feeds/${f.id}/toggle">${hiddenCsrf(session)}<button class="btn btn--text btn--sm" name="enabled" value="${f.enabled?'0':'1'}" aria-label="${f.enabled?'Disable':'Enable'} ${f.title}">${f.enabled?'Disable':'Enable'}</button></form></div>` : html``}
        </li>`))}</ul>` : html`<div class="notice"><p>No feeds for this account yet. Add one below.</p><p class="actions"><a class="btn btn--text btn--sm" href="#add-social-feed-${a.id}">Add a feed</a></p></div>`}
        ${!a.disconnected_at ? html`<form class="stack" id="add-social-feed-${a.id}" data-swap="#main" method="post" action="/social/${a.id}/add">${hiddenCsrf(session)}
        <h3>Add a feed</h3>
        <div class="field"><label for="kind-${a.id}">Feed kind</label><select id="kind-${a.id}" name="kind">${a.network==='bluesky'?html`<option value="custom">Custom feed</option><option value="list">List link or AT-URI</option>`:html`<option value="hashtag">Hashtag</option>`}</select></div>
        <div class="field"><label for="input-${a.id}">${a.network==='bluesky'?'Feed or list link / AT-URI':'Hashtag'}</label><input id="input-${a.id}" name="input" required maxlength="4096" ${invalid(`input-${a.id}`,errors)}>${fieldError(`input-${a.id}`,errors)}</div><button class="btn btn--sm">Add feed</button></form>` : html``}
      </details></li>`;
  });
  const empty = html`<div class="notice"><p>No social accounts yet. Connect Bluesky or Mastodon to use posts as signals in your edition.</p><p class="actions"><a class="btn btn--primary" href="#connect-social">Connect an account</a></p></div>`;
  return html`<section class="section" id="social" aria-labelledby="social-heading"><h2 id="social-heading">Social accounts</h2><p>Social posts are saved as signals for a future edition summary. They do not appear as edition stories.</p>
    ${accounts.length ? html`<ul class="manage-list social-accounts">${join(accountRows)}</ul>` : empty}
    ${available?html`
      <details class="disclosure" id="connect-social" ${accounts.length ? html`` : html`open`}><summary>Connect an account</summary>
      <form data-swap="#main" method="post" action="/social/connect/bluesky">${hiddenCsrf(session)}<fieldset class="stack"><legend>Connect Bluesky</legend>
      <p>In Bluesky Settings, create an app password without direct-message access.</p>
      <div class="field"><label for="bluesky-handle">Handle</label><input id="bluesky-handle" name="identity" required maxlength="253" placeholder="alice.example.test" autocomplete="off" ${invalid('bluesky-handle',errors)}>${fieldError('bluesky-handle',errors)}</div>
      <div class="field"><label for="bluesky-password">App password</label><input id="bluesky-password" type="password" name="secret" required maxlength="1024" autocomplete="new-password"></div>
      <button class="btn">Connect Bluesky</button></fieldset></form>
      <form data-swap="#main" method="post" action="/social/connect/mastodon">${hiddenCsrf(session)}<fieldset class="stack"><legend>Connect Mastodon</legend>
      <p>On your server, open Preferences → Development, create an application with only read:statuses, read:lists and read:accounts, then copy its access token.</p>
      <div class="field"><label for="mastodon-server">Your Mastodon server</label><input id="mastodon-server" type="text" inputmode="url" autocomplete="off" spellcheck="false" name="identity" required maxlength="4096" placeholder="mastodon.social" ${invalid('mastodon-server',errors,'mastodon-server-hint')}>${fieldError('mastodon-server',errors)}<p class="hint" id="mastodon-server-hint">The part after the second @ in your handle, for example mastodon.social for @alice@mastodon.social.</p></div>
      <div class="field"><label for="mastodon-token">Access token</label><input id="mastodon-token" type="password" name="secret" required maxlength="4096" autocomplete="new-password"></div>
      <button class="btn">Connect Mastodon</button></fieldset></form></details>`:html`<p>Set LF_SECRETS_KEY to connect accounts</p>`}</section>`;
}
export function socialRoutes(app:Hono<UiEnv>,ctx:UiContext):void {
  app.get('/social', c => c.redirect('/sources/social', 303));
  app.get('/sources/social', async c => {
    const session = c.get('session'); const flash = await ctx.auth.takeFlash(session);
    const [list, zone] = await Promise.all([ctx.actions.socialList(session), workspaceZone(ctx, session)]);
    return c.html(page('Social', html`${sourcesSubnav('social')}${notices(flash)}
      ${socialSection(list.accounts, list.feeds, session, ctx.actions.socialAvailable(), flash.errors, zone)}`, session));
  });
  const limiter=new AddressLimiter();
  const limited=(c:Context<UiEnv>,account?:string)=> {
    const allowed=[limiter.allow(`user:${c.get('session').userId}`),limiter.allow(`address:${clientAddress(c)}`),account?limiter.allow(`account:${account}`):true];
    if(allowed.every(Boolean)) return null;
    c.header('Retry-After','60');return c.html(page('Too many requests',html`<p>Try again in a minute.</p>`,c.get('session')),429);
  };
  app.post('/social/connect/:network',async c=> {
    const limit=limited(c);if(limit)return limit;
    const session=c.get('session'),form=c.get('form'),network=c.req.param('network');
    try {
      await ctx.actions.socialConnect(session,network,formText(form,'identity'),formText(form,'secret'));
      await ctx.auth.flash(session,{message:'Account connected. Choose feeds, then Fetch now.'});
    } catch(error) {
      if (error instanceof QuotaError) await ctx.auth.flash(session,{message:error.message});
      else await ctx.auth.flash(session,{errors:{[network==='bluesky'?'bluesky-handle':'mastodon-server']:
        ctx.actions.socialAvailable()?(network==='mastodon'?mastodonConnectError(error):'Could not connect. Check the account, credentials and public HTTPS server, or try again later.'):'Set LF_SECRETS_KEY to connect accounts'}});
    }
    return c.redirect('/sources/social',303);
  });
  app.get('/social/:id/disconnect',async c=> {
    const session=c.get('session');await ctx.actions.authorizeAccount(session,c.req.param('id'));
    const account=(await ctx.actions.socialList(session)).accounts.find(a=>a.id===c.req.param('id'));
    const network = account?.network === 'bluesky' ? 'Bluesky' : 'Mastodon';
    return c.html(page(`Disconnect this ${network} account?`, html`<div class="confirm"><p>This clears the saved credentials and stops fetching. Fetched posts remain.</p>
      <dl class="kv"><div><dt>${network} account</dt><dd>@${account?.handle ?? 'unknown'}</dd></div></dl>
      <form data-swap="#main" method="post">${hiddenCsrf(session)}<button class="btn btn--danger">Confirm disconnect</button></form><a class="btn btn--text" href="/sources/social">Keep connected</a></div>`, session, false, 'narrow'));
  });
  app.post('/social/:id/disconnect',async c=> {
    await ctx.actions.socialDisconnect(c.get('session'),c.req.param('id'));
    await ctx.auth.flash(c.get('session'),{message:'Account disconnected. Saved credentials cleared.'});return c.redirect('/sources/social',303);
  });
  app.post('/social/:id/fetch',async c=> {
    const limit=limited(c,c.req.param('id'));if(limit)return limit;
    const results=await ctx.actions.socialFetch(c.get('session'),c.req.param('id'));
    const error=results.find(r=>r.error)?.error;
    await ctx.auth.flash(c.get('session'),{message:error??(results.every(r=>r.skipped)?
      'Fetch deferred. Enable a feed, wait five minutes between fetches, and respect server backoff.':
      `Fetch complete: ${results.reduce((n,r)=>n+r.stored,0)} post appearances stored or updated.`)});
    return c.redirect('/sources/social',303);
  });
  app.post('/social/feeds/:id/toggle',async c=> {
    await ctx.actions.socialToggle(c.get('session'),c.req.param('id'),formText(c.get('form'),'enabled')==='1');
    await ctx.auth.flash(c.get('session'),{message:'Social feed updated.'});return c.redirect('/sources/social',303);
  });
  app.get('/social/:id/lists',async c=> {
    const limit=limited(c,c.req.param('id'));if(limit)return limit;
    const session=c.get('session');
    try {
      const lists=await ctx.actions.socialLists(session,c.req.param('id'));
      return c.html(page('Choose a list',html`<p>Bluesky shows your own lists here. Paste a followed list’s link on Social.</p>
        ${join(lists.map(l=>html`<form data-swap="#main" method="post" action="/social/${c.req.param('id')}/add">${hiddenCsrf(session)}<input type="hidden" name="kind" value="list"><input type="hidden" name="input" value="${l.id}"><button>Add ${l.title}</button></form>`))}<a href="/sources/social">Back to Social</a>`,session));
    } catch(error) {
      if(error instanceof UiNotFound) throw error;
      await ctx.auth.flash(session,{message:'Could not load lists. Check the account or try again later.'});return c.redirect('/sources/social',303);
    }
  });
  app.post('/social/:id/add',async c=> {
    const limit=limited(c,c.req.param('id'));if(limit)return limit;
    const session=c.get('session'),form=c.get('form');
    try {
      await ctx.actions.socialAdd(session,c.req.param('id'),formText(form,'input'),formText(form,'kind'));
      await ctx.auth.flash(session,{message:'Social feed added. Fetch now to load posts.'});
    } catch(error) {
      if(error instanceof UiNotFound) throw error;
      await ctx.auth.flash(session,{errors:{[`input-${c.req.param('id')}`]:error instanceof SocialInputError?
        'That isn’t a feed link, list link or hashtag Lightcone Forest recognises. For Bluesky, paste the link from the feed’s Share button (https://bsky.app/profile/…/feed/…).':
        'Could not add this feed. The server didn’t accept it; check the link, list or hashtag, or try again later.'}});
    }
    return c.redirect('/sources/social',303);
  });
}
