import { localTime } from './time.ts';
import type { Hono, Context } from 'hono';
import type { Session } from '../../login-auth.ts';
import type { AccountSummary, FeedSummary } from '../../social/list.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, page, notices, invalid, fieldError, sourcesSubnav, type Html } from './html.ts';
import { AddressLimiter, clientAddress } from './protection.ts';
import { UiNotFound } from './system-actions.ts';
import { SocialInputError } from '../../social/http.ts';
import { QuotaError } from '../../quotas.ts';
import { workspaceZone } from './time.ts';

export function socialSection(accounts:AccountSummary[],feeds:FeedSummary[],session:Session,available:boolean,errors?:Record<string,string>,zone = 'UTC'):Html {
  return html`<section class="section" id="social" aria-labelledby="social-heading"><h2 id="social-heading">Social accounts</h2><p>Social posts are saved as signals for a future edition summary. They do not appear as edition stories.</p>
    ${available?html`
      <form data-swap="#main" method="post" action="/social/connect/bluesky">${hiddenCsrf(session)}<fieldset class="stack"><legend>Connect Bluesky</legend>
      <p>In Bluesky Settings, create an app password without direct-message access.</p>
      <div class="field"><label for="bluesky-handle">Handle</label><input id="bluesky-handle" name="identity" required maxlength="253" placeholder="alice.example.test" autocomplete="off" ${invalid('bluesky-handle',errors)}>${fieldError('bluesky-handle',errors)}</div>
      <div class="field"><label for="bluesky-password">App password</label><input id="bluesky-password" type="password" name="secret" required maxlength="1024" autocomplete="new-password"></div>
      <button>Connect Bluesky</button></fieldset></form>
      <form data-swap="#main" method="post" action="/social/connect/mastodon">${hiddenCsrf(session)}<fieldset class="stack"><legend>Connect Mastodon</legend>
      <p>On your server, open Preferences → Development, create an application with only read:statuses, read:lists and read:accounts, then copy its access token.</p>
      <div class="field"><label for="mastodon-server">Server URL</label><input id="mastodon-server" type="url" name="identity" required maxlength="4096" placeholder="https://social.example.test" ${invalid('mastodon-server',errors)}>${fieldError('mastodon-server',errors)}</div>
      <div class="field"><label for="mastodon-token">Access token</label><input id="mastodon-token" type="password" name="secret" required maxlength="4096" autocomplete="new-password"></div>
      <button>Connect Mastodon</button></fieldset></form>`:html`<p>Set LF_SECRETS_KEY to connect accounts</p>`}
    ${join(accounts.map(a=>html`<article class="stack"><h3>${a.network==='bluesky'?'Bluesky':'Mastodon'}</h3>
      <p>${a.disconnected_at?'Disconnected':'Connected'} as @${a.handle} on ${a.server}</p>
      <p>Last fetched / used: ${localTime(a.last_used_at,zone)} · ${a.posts} posts in the last 7 days · Last error: ${a.last_error??'None'}</p>
      ${!a.disconnected_at?html`<div class="actions"><form data-swap="#main" method="post" action="/social/${a.id}/fetch">${hiddenCsrf(session)}<button>Fetch now</button></form>
      <a class="btn btn--danger btn--sm" aria-label="Disconnect @${a.handle}" data-confirm href="/social/${a.id}/disconnect">Disconnect</a><a href="/social/${a.id}/lists">Choose a list</a></div>
      <form data-swap="#main" method="post" action="/social/${a.id}/add">${hiddenCsrf(session)}
      <div class="field"><label for="kind-${a.id}">Feed kind</label><select id="kind-${a.id}" name="kind">${a.network==='bluesky'?html`<option value="custom">Custom feed</option><option value="list">List link or AT-URI</option>`:html`<option value="hashtag">Hashtag</option>`}</select></div>
      <div class="field"><label for="input-${a.id}">${a.network==='bluesky'?'Feed or list link / AT-URI':'Hashtag'}</label><input id="input-${a.id}" name="input" required maxlength="4096" ${invalid(`input-${a.id}`,errors)}>${fieldError(`input-${a.id}`,errors)}</div><button>Add feed</button></form>`:html``}
      ${join(feeds.filter(f=>f.credential_id===a.id).map(f=>html`<div class="stack"><h4>${f.title}</h4>
        <p>${f.kind} · ${f.enabled?'Enabled':'Disabled'} · Last fetched: ${localTime(f.last_fetch_at,zone)} · ${f.posts} posts in the last 7 days</p>
        ${f.last_error?html`<p>Last error: ${f.last_error}</p>`:html``}
        ${!a.disconnected_at?html`<form data-swap="#main" method="post" action="/social/feeds/${f.id}/toggle">${hiddenCsrf(session)}<button name="enabled" value="${f.enabled?'0':'1'}">${f.enabled?'Disable':'Enable'} ${f.title}</button></form>`:html``}</div>`))}</article>`))}</section>`;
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
        ctx.actions.socialAvailable()?'Could not connect. Check the account, credentials and public HTTPS server, or try again later.':'Set LF_SECRETS_KEY to connect accounts'}});
    }
    return c.redirect('/sources/social',303);
  });
  app.get('/social/:id/disconnect',async c=> {
    const session=c.get('session');await ctx.actions.authorizeAccount(session,c.req.param('id'));
    const account=(await ctx.actions.socialList(session)).accounts.find(a=>a.id===c.req.param('id'));
    return c.html(page(`Disconnect ${account ? `@${account.handle}` : 'account'}?`,html`<div class="confirm"><p>This clears the saved credentials and stops fetching. Fetched posts remain.</p><form data-swap="#main" method="post">${hiddenCsrf(session)}<button class="btn btn--danger">Confirm disconnect</button></form><a class="btn btn--text" href="/sources/social">Keep connected</a></div>`,session,false,'narrow'));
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
