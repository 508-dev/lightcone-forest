import { localTime } from './time.ts';
import { newsletterSection } from './newsletters.ts';
import { forwardingBlock } from './forwarding.ts';
import type { Hono } from 'hono';
import { socialSection } from './social.ts';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import type { Session } from '../../login-auth.ts';
import { withUserScope } from '../../db/scope.ts';
import { getSetting, loadEditionSettings } from '../../edition/settings.ts';
import { exportOpml } from '../../feeds/opml.ts';
import { isPersonalFeed, type FeedConfig } from '../../feeds/detect.ts';
import { maskFeedUrl } from '../../feeds/discover.ts';
import { httpUrl } from '../../feeds/sanitize.ts';
import { authorizeFeed } from './system-actions.ts';
import { AddressLimiter, clientAddress } from './protection.ts';
import { QuotaError } from '../../quotas.ts';
import { packAddMessage, packRemoveMessage } from '../../packs/actions.ts';
import type { Context } from 'hono';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, page, notices, invalid, fieldError, type Html } from './html.ts';
import { hostRefusal } from '../../enrich/host-limit.ts';

export interface SourceRow {
  id: string | null; source_id: string; kind: string; platform: string; scope: string;
  config: FeedConfig; folder: string | null; folder_order: number; ended_at: Date | null; items: string; last_capture: Date | null; last_device: string | null;
}
export async function sourceRows(db: Kysely<Database>, workspace: string): Promise<SourceRow[]> {
  return (await sql<SourceRow>`select sub.id,s.id as source_id,s.kind,s.platform,s.scope,s.config,
    sub.folder,coalesce(sub.folder_order,0) as folder_order,sub.ended_at,
    (select count(*)::text from item i where i.source_id=s.id and (case when s.platform='reddit' then i.created_at else coalesce(i.published_at,i.created_at) end)>now()-interval '7 days' and (s.platform<>'reddit' or i.raw->'capture'->>'kind'='post')) as items,
    (select max(i.updated_at) from item i where i.source_id=s.id) as last_capture,
    (select i.provenance->>'device' from item i where i.source_id=s.id order by i.updated_at desc limit 1) as last_device
    from source s left join subscription sub on sub.source_id=s.id and sub.workspace_id=${workspace}
    where (sub.id is not null and (s.scope='shared' or s.owner_workspace_id=${workspace}))
      or (s.platform in ('email','reddit') and s.owner_workspace_id=${workspace} and sub.id is null)
    order by sub.folder_order nulls last,sub.folder nulls first,sub.created_at,s.id`.execute(db)).rows;
}
function folderNames(rows: SourceRow[]): string[] {
  return [...new Set(rows.filter(r => r.kind==='rss' && !r.ended_at).map(r => r.folder ?? ''))];
}
function folderInput(id: string, value: string, folders: string[], errors?: Record<string,string>): Html {
  return html`<div class="field"><label for="${id}">Folder (choose an existing name or type a new one)</label>
    <input id="${id}" name="folder" value="${value}" list="${id}-options" maxlength="200" ${invalid(id,errors)}>
    <datalist id="${id}-options">${join(folders.filter(Boolean).map(f => html`<option value="${f}"></option>`))}</datalist>${fieldError(id,errors)}</div>`;
}
function sourceTitle(row: SourceRow): Html {
  const title = row.config.title || (row.platform==='reddit' ? 'Reddit' : row.platform==='email' ? 'Newsletters' : 'Hacker News');
  const url = httpUrl(row.config.siteUrl ?? '');
  // A secret-looking site URL is not a safe navigation target to expose.
  return url && !isPersonalFeed(url) ? html`<a href="${url}" rel="noreferrer">${title}</a>` : html`${title}`;
}
/** A feed's health in plain words: last success, failures in a row, the last error and the next retry. */
export function feedHealth(config: FeedConfig, timezone: string): Html {
  const when = (value?: string) => localTime(value ?? null, timezone);
  const failures = config.consecutiveErrors ?? 0;
  const success = config.lastSuccessAt ? when(config.lastSuccessAt) : html`not recorded yet`;
  let hostStatus: ReturnType<typeof hostRefusal> = null;
  try { hostStatus = hostRefusal(new URL(config.url).hostname); } catch { /* malformed saved URL */ }
  const state = config.deferredReason && config.nextPollAt ? html`<strong>Deferred</strong>: ${config.deferredReason}. Next try ${when(config.nextPollAt)}.`
    : config.dead ? html`<strong>Dead</strong>: no longer fetched automatically after ${config.lastError?.startsWith('gone') ? 'the server said the feed is gone' : 'too many failures in a row'}. Try again now to check it.`
    : failures ? html`<strong>Failing</strong>: ${failures} ${failures === 1 ? 'failure' : 'failures in a row'}.${config.nextPollAt ? html` Next retry ${when(config.nextPollAt)}.` : html``}`
    : config.lastPollAt ? html`<strong>Working</strong>.` : html`Not fetched yet.`;
  return html`<p>${state}</p><p>Last fetched: ${when(config.lastPollAt)} · Last success: ${success}${config.lastStatus ? html` · Status: ${config.lastStatus}` : html``}</p>
    ${config.lastError && (failures || config.dead || config.lastError === 'site opted out') ? html`<p>Last error: ${config.lastError}${config.lastErrorAt ? html` (${when(config.lastErrorAt)})` : html``}</p>` : html``}
    ${hostStatus ? html`<p>This host may be blocking the core: ${hostStatus.reason}.${hostStatus.backedOff ? ' The core will wait before checking again.' : ''}</p>` : html``}`;
}
function feedRow(row: SourceRow, session: Session, timezone: string, folders: string[], errors?: Record<string,string>): Html {
  const config = row.config;
  const editable = row.kind==='rss' && row.id;
  const moveId = `folder-${row.id}`;
  const failing = !!config.dead || (config.consecutiveErrors ?? 0) > 0;
  const health = config.dead ? html`<span class="badge badge--fail">Dead</span>`
    : config.deferredReason && config.nextPollAt ? html`<span class="badge badge--wait">Deferred</span>`
    : failing ? html`<span class="badge badge--fail">Failing</span>`
    : config.lastPollAt ? html`<span class="badge badge--done">Working</span>` : html`<span class="badge badge--wait">Not fetched</span>`;
  return html`<li class="feed-row"><div class="feed-row__summary"><span class="feed-row__name">${sourceTitle(row)}</span>
    <span class="feed-row__facts">${row.kind==='rss'?health:html`${row.scope==='personal'?'Personal':'Shared'}`} · ${row.items} ${row.platform==='reddit'?'posts captured':'items'} in the last 7 days</span></div>
    <details class="feed-row__details" ${errors?.[moveId]?html`open`:html``}><summary aria-label="Manage ${row.config.title || row.platform}">Manage</summary>
      ${row.kind==='rss' ? html`<p><code class="mono">${maskFeedUrl(config.url)}</code></p>${feedHealth(config, timezone)}` : html`<p>Read-only source; managed by its bridge.</p>${['reddit','email'].includes(row.platform)?html`<p>Last received: ${localTime(row.last_capture, timezone)}${row.last_device?html` · Device: ${row.last_device}`:html``}</p>`:html``}`}
      ${editable ? row.ended_at ? html`<form data-swap="#main" method="post" action="/sources/${row.id}/resubscribe">${hiddenCsrf(session)}<button class="btn btn--sm" aria-label="Resubscribe ${row.config.title || 'feed'}">Resubscribe</button></form>` : html`
      <form data-swap="#main" method="post" action="/sources/${row.id}/fetch">${hiddenCsrf(session)}<button class="btn btn--sm" aria-label="${failing ? 'Try again now' : 'Fetch now'} ${row.config.title || 'feed'}">${failing ? 'Try again now' : 'Fetch now'}</button></form><a class="btn btn--danger btn--sm" aria-label="Unsubscribe ${row.config.title || 'feed'}" data-confirm href="/sources/${row.id}/unsubscribe">Unsubscribe</a>
      <form data-swap="#main" method="post" action="/sources/${row.id}/move">${hiddenCsrf(session)}${folderInput(moveId,row.folder ?? '',folders,errors)}<button class="btn btn--sm">Move feed</button></form>` : html``}</details></li>`;
}

export function sourcesRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const feedTable = (items: Html[]) => html`<ul class="feed-rows">${join(items)}</ul>`;
  const scoped = <T>(session: Session, fn: (db: Kysely<Database>) => Promise<T>) => withUserScope(ctx.appDb,session.userId,session.workspaceId,fn);
  // Discovery, add (with its inline first fetch) and fetch-now make the server
  // fetch a URL of the reader's choosing: about ten a minute per user and per address.
  const fetchLimiter = new AddressLimiter();
  const tooMany = (c: Context<UiEnv>) => {
    const user = fetchLimiter.allow(`user:${c.get('session').userId}`);
    const address = fetchLimiter.allow(`address:${clientAddress(c)}`);
    if (user && address) return null;
    c.header('Retry-After', '60');
    return c.html(page('Too many requests', html`<p>Too many requests, try again in a minute.</p><p><a href="/sources">Back to sources</a></p>`, c.get('session')), 429);
  };
  app.get('/sources', async c => {
    const session = c.get('session'); const flash = await ctx.auth.takeFlash(session);
    const {rows,settings} = await scoped(session, async db => ({rows:await sourceRows(db,session.workspaceId),settings:await loadEditionSettings(db,session.workspaceId)}));
    const folders = folderNames(rows);
    const [social, packs, forwarding] = await Promise.all([ctx.actions.socialList(session), ctx.actions.listPacks(session), ctx.actions.forwardingView(session)]);
    const groups = folders.map((folder,index) => html`<section class="section" aria-labelledby="folder-heading-${index}"><h2 id="folder-heading-${index}">${folder || 'Feeds'}</h2>
      <details class="disclosure" ${flash.errors?.[`rename-${index}`]?html`open`:html``}><summary>Manage folder</summary><form data-swap="#main" method="post" action="/sources/folders/order">${hiddenCsrf(session)}<input type="hidden" name="folder" value="${folder}">
      <button class="btn btn--sm" name="direction" value="up" ${index===0?html`disabled`:html``} aria-label="Move ${folder || 'Feeds'} up">↑ Up</button>
      <button class="btn btn--sm" name="direction" value="down" ${index===folders.length-1?html`disabled`:html``} aria-label="Move ${folder || 'Feeds'} down">↓ Down</button></form>
      <form data-swap="#main" method="post" action="/sources/folders/rename">${hiddenCsrf(session)}<input type="hidden" name="folder" value="${folder}">
      <input type="hidden" name="errorField" value="rename-${index}"><div class="field"><label for="rename-${index}">Rename folder</label><input id="rename-${index}" name="name" value="${folder}" maxlength="200" ${invalid(`rename-${index}`,flash.errors)}>${fieldError(`rename-${index}`,flash.errors)}</div><button class="btn btn--sm">Rename</button></form></details>
      ${feedTable(rows.filter(r=>r.kind==='rss'&&!r.ended_at&&(r.folder ?? '')===folder).map(r=>feedRow(r,session,settings.timezone,folders,flash.errors)))}</section>`);
    return c.html(page('Sources & feeds',html`${notices(flash)}
      <nav class="manage-index" aria-label="Sources"><ul><li><a href="#add-feed">Feeds and OPML</a></li><li><a href="#social">Social</a></li><li><a href="#newsletters">Newsletters</a></li><li><a href="/sources/devices">Devices</a></li><li><a href="/feed-reader">Feed reader</a></li></ul></nav>
      ${join(groups)}${!rows.length?html`<div class="notice"><p>No sources yet. Add a feed to get started.</p><p class="actions"><a class="btn btn--primary" href="#add-feed">Add a feed</a></p></div>`:html``}
      ${packs.length ? html`<section class="section source-packs" id="starter-packs" aria-labelledby="starter-packs-heading"><h2 id="starter-packs-heading">Starter packs</h2><details class="disclosure"><summary>Browse starter packs</summary>
        <p>Add a set of good feeds in one click. Each pack subscribes its public feeds in folders, and shared sources are reused.</p>
        ${join(packs.map(pack => html`<article class="stack"><h3>${pack.name}</h3>
          <p>${pack.description}</p>
          <p>${pack.feedCount} ${pack.feedCount===1?'feed':'feeds'} · ${pack.added?'Added':pack.presentCount>0?`Partly added (${pack.presentCount} of ${pack.feedCount} feeds)`:'Not added'}</p>
          <div class="actions">
            ${!pack.added ? html`<form method="post" action="/sources/packs/${pack.id}/add">${hiddenCsrf(session)}<button aria-label="${pack.presentCount>0?`Add remaining feeds from ${pack.name}`:`Add ${pack.name}`}">${pack.presentCount>0?'Add remaining':'Add'}</button></form>` : html``}
            ${pack.hasPackSubscriptions ? html`<form method="post" action="/sources/packs/${pack.id}/remove">${hiddenCsrf(session)}<button aria-label="Remove ${pack.name}">Remove</button></form>` : html``}
          </div></article>`))}</details></section>` : html``}
      <section class="section" id="hacker-news" aria-labelledby="hn-subscription"><h2 id="hn-subscription">Hacker News subscription</h2>${rows.some(r=>r.kind==='hn'&&!r.ended_at)?html`<p>Subscribed. Fetch from Today.</p>`:html`
      <form data-swap="#main" method="post" action="/sources/hn/subscribe">${hiddenCsrf(session)}<button>Subscribe to Hacker News</button></form>`}</section>
      ${newsletterSection(await ctx.actions.mailboxInfo(session),session,ctx.actions.socialAvailable(),await ctx.actions.pythonAvailable(),flash.errors,forwarding?forwardingBlock(forwarding,session,settings.timezone):undefined)}
      ${socialSection(social.accounts,social.feeds,session,ctx.actions.socialAvailable(),flash.errors,settings.timezone)}
      <section class="section" aria-labelledby="add-feed"><h2 id="add-feed">Add a feed</h2><form class="stack" method="post" action="/sources/discover">${hiddenCsrf(session)}
      <div class="field"><label for="url">Feed or website URL</label><input id="url" name="url" type="url" required maxlength="4096" placeholder="https://example.com/feed" ${invalid('url',flash.errors)}>${fieldError('url',flash.errors)}</div><button class="btn${rows.length ? ' btn--primary' : ''}">Find feeds</button></form></section>
      <section class="section" aria-labelledby="import-opml"><h2 id="import-opml">Import OPML</h2><form class="stack" method="post" action="/sources/import" enctype="multipart/form-data">${hiddenCsrf(session)}
      <div class="field"><label for="opml">OPML file (up to 1 MB)</label><input type="file" id="opml" name="opml" accept=".opml,.xml,text/xml,application/xml" required ${invalid('opml',flash.errors)}>${fieldError('opml',flash.errors)}</div><button>Import</button></form></section>
      <section class="section" aria-labelledby="export-opml"><h2 id="export-opml">Export OPML</h2><p>Your subscribed feeds, with their folders and titles, for another reader or install. Newsletters, Reddit, Bluesky, Mastodon and Hacker News are not feeds and are not included, nor is any feed whose address holds a password or token.</p>
      <form class="stack" method="get" action="/sources/export-opml"><label class="choice"><input type="checkbox" name="personal" value="1"><span class="choice__title">Include my personal feeds (their addresses may be private)</span></label>
      <button>Export OPML</button></form></section>
      ${rows.some(r=>r.kind==='hn'&&!r.ended_at)?html`<section class="section"><h2>Hacker News</h2>${feedTable(rows.filter(r=>r.kind==='hn'&&!r.ended_at).map(r=>feedRow(r,session,settings.timezone,folders)))}</section>`:html``}
      ${rows.some(r=>r.platform==='email'&&!r.ended_at)?html`<section class="section"><h2>Newsletters</h2>${feedTable(rows.filter(r=>r.platform==='email'&&!r.ended_at).map(r=>feedRow(r,session,settings.timezone,folders)))}</section>`:html``}
      ${rows.some(r=>r.platform==='reddit')?html`<section class="section"><h2>Reddit</h2>${feedTable(rows.filter(r=>r.platform==='reddit').map(r=>feedRow(r,session,settings.timezone,folders)))}</section>`:html``}
      ${rows.some(r=>r.kind==='rss'&&r.ended_at)?html`<section class="section"><h2>Unsubscribed</h2>${feedTable(rows.filter(r=>r.kind==='rss'&&r.ended_at).map(r=>feedRow(r,session,settings.timezone,folders)))}</section>`:html``}`,session));
  });
  app.post('/sources/hn/subscribe',async c=> {
    await ctx.actions.subscribeHn(c.get('session'));
    await ctx.auth.flash(c.get('session'),{message:'Subscribed to Hacker News. Make your edition on Today.'});
    return c.redirect('/sources',303);
  });
  app.post('/sources/discover', async c => {
    const refused=tooMany(c); if (refused) return refused;
    const session=c.get('session');
    try {
      const choices = await ctx.actions.discover(formText(c.get('form'),'url'));
      await ctx.auth.setDraft(session,{choices,expires:Date.now()+1800_000});
      return c.redirect('/sources/add',303);
    } catch {
      await ctx.auth.flash(session,{errors:{url:'Could not discover a feed. Use a public HTTP(S) feed or website address; private network addresses are refused. The response must be a valid feed or HTML page under 2 MB.'}});
      return c.redirect('/sources',303);
    }
  });
  app.get('/sources/add', async c => {
    const session=c.get('session'); const draft=await ctx.auth.getDraft(session);
    if (!draft) return c.redirect('/sources',303);
    const flash=await ctx.auth.takeFlash(session);
    const folders=await scoped(session,async db=>folderNames(await sourceRows(db,session.workspaceId)));
    const secret = draft.choices.some(choice=>isPersonalFeed(choice.url));
    return c.html(page('Choose a feed',html`${notices(flash)}<form class="stack" data-swap="#main" method="post">${hiddenCsrf(session)}
      <fieldset id="choice"><legend>Available feeds</legend><div class="choices">${join(draft.choices.map((choice,i)=>html`<label class="choice"><input type="radio" name="choice" value="${i}" ${i===0?html`checked`:html``} required ${invalid('choice',flash.errors)}><span class="choice__title">${choice.title===choice.url?maskFeedUrl(choice.url):choice.title} — ${maskFeedUrl(choice.url)}</span></label>`))}</div>${fieldError('choice',flash.errors)}</fieldset>
      ${folderInput('folder',flash.values?.folder ?? '',folders,flash.errors)}
      ${secret?html`<input type="hidden" name="personal" value="1">`:html``}<label class="choice"><input type="checkbox" name="personal" value="1" ${secret?html`checked disabled`:html``}><span class="choice__title">Personal feed</span></label>
      ${secret?html`<p>Personal is required because an address appears to contain a secret.</p>`:html`<p>Choose personal for any feed that is private to you.</p>`}<button class="btn btn--primary">Add feed and fetch once</button></form>`,session));
  });
  app.post('/sources/add', async c => {
    const refused=tooMany(c); if (refused) return refused;
    const session=c.get('session'); const form=c.get('form'); const draft=await ctx.auth.getDraft(session);
    const index=formText(form,'choice'); const choice=/^\d+$/.test(index)?draft?.choices[Number(index)]:undefined;
    const folder=formText(form,'folder').trim();
    if (!choice || folder.length>200) {
      await ctx.auth.flash(session,{errors:{[choice?'folder':'choice']:choice?'Use at most 200 characters for the folder.':'Choose an available feed. The discovery form may have expired.'},values:{folder:folder.slice(0,200)}});
      return c.redirect('/sources/add',303);
    }
    const order = await scoped(session,async db => {
      const rows=await sourceRows(db,session.workspaceId); const match=rows.find(r=>(r.folder ?? '')===folder&&!r.ended_at);
      return match?.folder_order ?? Math.max(-1,...rows.map(r=>r.folder_order))+1;
    });
    let id: string;
    try {
      id=await ctx.actions.add(session,choice.url,{folder:folder||null,folderOrder:order,personal:formText(form,'personal')==='1',title:choice.title});
    } catch (error) {
      if (!(error instanceof QuotaError)) throw error;
      await ctx.auth.flash(session,{message:error.message});
      return c.redirect('/sources/add',303);
    }
    await ctx.auth.setDraft(session,{choices:[],expires:0});
    await ctx.auth.flash(session,{message:await ctx.actions.fetch(session,id)});
    return c.redirect('/sources',303);
  });
  app.post('/sources/import', async c => {
    const session=c.get('session'); const file=c.get('form').opml;
    if (!(file instanceof File) || file.size>1024*1024) {
      await ctx.auth.flash(session,{errors:{opml:'Choose an OPML file no larger than 1 MB.'}}); return c.redirect('/sources',303);
    }
    try {
      const results=await ctx.actions.import(session,await file.text());
      await ctx.auth.flash(session,{results,message:`Import complete: ${results.length} feed entries checked.`});
      return c.redirect('/sources/import',303);
    } catch {
      await ctx.auth.flash(session,{errors:{opml:'This is not a valid OPML file. Check its XML and try again.'}});
      return c.redirect('/sources',303);
    }
  });
  app.get('/sources/export-opml', async c => {
    const session=c.get('session');
    const {opml,zone}=await scoped(session,async db=>({opml:await exportOpml(db,session.workspaceId,{includePersonal:c.req.query('personal')==='1'}),zone:String(await getSetting(db,session.workspaceId,'edition.timezone'))}));
    const day=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    return c.body(opml.xml,200,{'content-type':'text/x-opml; charset=utf-8','content-disposition':`attachment; filename="lightcone-forest-feeds-${day}.opml"`,'cache-control':'no-store'});
  });
  app.get('/sources/import', async c => {
    const session=c.get('session'); const flash=await ctx.auth.takeFlash(session);
    const grouped=new Map<string,string[]>();
    for(const r of flash.results ?? [])grouped.set(r.status,[...(grouped.get(r.status) ?? []),r.title]);
    return c.html(page('OPML import results',html`${notices(flash)}<ul>${join([...grouped].map(([status,titles])=>html`<li>${status}: ${titles.join(', ')}</li>`))}</ul><a href="/sources">Back to sources</a>`,session));
  });
  app.get('/sources/:id/unsubscribe', async c => {
    const session=c.get('session'); const row=await scoped(session,async db=> { const feed=await authorizeFeed(db,session,c.req.param('id')); return (await sourceRows(db,session.workspaceId)).find(r=>r.id===feed.id); });
    const title=row?.config.title || (row ? maskFeedUrl(row.config.url) : 'feed');
    return c.html(page(`Unsubscribe from ${title}?`,html`<div class="confirm"><p>This stops new items from this feed appearing in your edition. You can resubscribe later.</p><form data-swap="#main" method="post">${hiddenCsrf(session)}<button class="btn btn--danger">Confirm unsubscribe</button></form><a class="btn btn--text" href="/sources">Keep subscription</a></div>`,session,false,'narrow'));
  });
  for (const action of ['move','unsubscribe','resubscribe','fetch'] as const) app.post(`/sources/:id/${action}`, async c => {
    const session=c.get('session'); const id=c.req.param('id'); const form=c.get('form');
    let message='Subscription updated.';
    if (action==='fetch') { const refused=tooMany(c); if (refused) return refused; message=await ctx.actions.fetch(session,id); }
    else if (action==='resubscribe') {
      try {
        await ctx.actions.resubscribe(session,id);
        message='Resubscribed.';
      } catch (error) {
        if (!(error instanceof QuotaError)) throw error;
        await ctx.auth.flash(session,{message:error.message});
        return c.redirect('/sources',303);
      }
    }
    else await scoped(session,async db=> {
      const row=await authorizeFeed(db,session,id,false);
      if (action==='move') {
        const folder=formText(form,'folder').trim();
        if (folder.length>200) { await ctx.auth.flash(session,{errors:{[`folder-${row.id}`]:'Use at most 200 characters for the folder.'}}); return; }
        const rows=await sourceRows(db,session.workspaceId); const existing=rows.find(r=>!r.ended_at&&(r.folder ?? '')===folder);
        const order=existing?.folder_order ?? Math.max(-1,...rows.map(r=>r.folder_order))+1;
        await sql`update subscription set folder=${folder||null},folder_order=${order} where id=${row.id}`.execute(db);
        message='Feed moved.';
      } else {
        await sql`update subscription set ended_at=now(), pack_id=null where id=${row.id}`.execute(db);
        message='Unsubscribed.';
      }
    });
    if (action!=='move' || formText(form,'folder').trim().length<=200) await ctx.auth.flash(session,{message});
    return c.redirect('/sources',303);
  });
  app.post('/sources/folders/rename',async c=> {
    const session=c.get('session'); const form=c.get('form'); const name=formText(form,'name').trim();
    if (name.length>200) {
      const index=await scoped(session,async db=>folderNames(await sourceRows(db,session.workspaceId)).indexOf(formText(form,'folder')));
      await ctx.auth.flash(session,{errors:{[`rename-${Math.max(0,index)}`]:'Use at most 200 characters for the folder.'}});
    } else {
      await scoped(session,async db=> {
        const rows=await sourceRows(db,session.workspaceId); const target=rows.find(r=>(r.folder??'')===name&&!r.ended_at);
        await sql`update subscription sub set folder=${name||null},folder_order=coalesce(${target?.folder_order ?? null}::int,sub.folder_order)
          where sub.workspace_id=${session.workspaceId} and coalesce(sub.folder,'')=${formText(form,'folder')}
          and exists(select 1 from source s where s.id=sub.source_id and s.kind='rss')`.execute(db);
      });
      await ctx.auth.flash(session,{message:'Folder renamed.'});
    }
    return c.redirect('/sources',303);
  });
  app.post('/sources/folders/order',async c=> {
    const session=c.get('session'); const form=c.get('form');
    await scoped(session,async db=> {
      const folders=folderNames(await sourceRows(db,session.workspaceId)); const i=folders.indexOf(formText(form,'folder'));
      const j=i+(formText(form,'direction')==='up'?-1:1);
      if (i<0||j<0||j>=folders.length) return;
      [folders[i],folders[j]]=[folders[j]!,folders[i]!];
      for (const [order,folder] of folders.entries()) await sql`update subscription sub set folder_order=${order}
        where workspace_id=${session.workspaceId} and coalesce(folder,'')=${folder}
        and exists(select 1 from source s where s.id=sub.source_id and s.kind='rss')`.execute(db);
    });
    await ctx.auth.flash(session,{message:'Folder order updated.'}); return c.redirect('/sources',303);
  });
  app.post('/sources/packs/:id/add', async c => {
    const session = c.get('session');
    const result = await ctx.actions.addPack(session, c.req.param('id'));
    await ctx.auth.flash(session, { message: packAddMessage(result.packName, result) });
    return c.redirect('/sources#starter-packs', 303);
  });
  app.post('/sources/packs/:id/remove', async c => {
    const session = c.get('session');
    const result = await ctx.actions.removePack(session, c.req.param('id'));
    await ctx.auth.flash(session, { message: packRemoveMessage(result.packName, result) });
    return c.redirect('/sources#starter-packs', 303);
  });
}
