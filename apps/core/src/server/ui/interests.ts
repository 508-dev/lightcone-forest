import { sql } from 'kysely';
import { listProposals, ReviewError } from '../../interests/proposals.ts';
import type { InterestJob } from '../../interests/jobs.ts';
import { jobsMessage } from './today.ts';
import type { Hono } from 'hono';
import { withUserScope } from '../../db/scope.ts';
import { addInterest, editInterest, listInterests, setInterestStatus, unreviewedCount, interestInput, type Interest } from '../../interests/store.ts';
import { getSetting } from '../../edition/settings.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, page, notices, invalid, fieldError, settingsSubnav, type Html } from './html.ts';
import { localTimeShort } from './time.ts';
import { dayInWords } from '../../edition/day.ts';
import { UiNotFound } from './system-actions.ts';
import { labels } from './settings.ts';
import { exportFilter, filterFileName, importMode, type FilterPreview } from '../../filter/file.ts';
import { FilterError, MAX_FILTER_BYTES, parseFilter } from '../../filter/schema.ts';
import { QuotaError } from '../../quotas.ts';

export function interestFields(i?: Pick<Interest,'text'|'direction'|'weight'|'note'>, prefix = 'new') {
  return html`<div class="field interest-field"><label for="${prefix}-text">Interest</label><input id="${prefix}-text" name="text" maxlength="120" required value="${i?.text??''}"></div>
    <div class="field interest-field"><label for="${prefix}-direction">Direction</label><select id="${prefix}-direction" name="direction"><option value="more" ${i?.direction!=='less'?html`selected`:html``}>More</option><option value="less" ${i?.direction==='less'?html`selected`:html``}>Less</option></select></div>
    <div class="field interest-field"><label for="${prefix}-weight">Weight</label><input id="${prefix}-weight" name="weight" type="number" min="0.1" max="5" step="0.1" required value="${i?.weight??1}" aria-describedby="${prefix}-weight-hint"><p class="hint" id="${prefix}-weight-hint">Weight multiplies the interest's pull: 1 is normal, higher weighs it more heavily, lower less.</p></div>
    <div class="field interest-field"><label for="${prefix}-note">Note (optional)</label><input id="${prefix}-note" name="note" maxlength="1000" value="${i?.note??''}"></div>`;
}
export function readInterest(form: Record<string,string|File>) {
  return interestInput.safeParse({text:formText(form,'text'),direction:formText(form,'direction'),weight:Number(formText(form,'weight')),note:formText(form,'note').trim()||null});
}
export function interestsRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/interests',async c=>{
    const session=c.get('session');const flash=await ctx.auth.takeFlash(session);
    const data=await withUserScope(ctx.appDb,session.userId,session.workspaceId,async db=>({
      proposals:await listProposals(db,session.workspaceId),
      job:(await sql<InterestJob>`select * from interest_job where workspace_id=${session.workspaceId} order by created_at desc limit 1`.execute(db)).rows[0],
      days:(await sql<{period:string}>`select period from edition where workspace_id=${session.workspaceId} order by period desc limit 7`.execute(db)).rows,
      interests:await listInterests(db,session.workspaceId),count:await unreviewedCount(db,session.workspaceId),zone:String(await getSetting(db,session.workspaceId,'edition.timezone')),
    }));
    const active=data.job&&['queued','running'].includes(data.job.status);
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    const usage = await ctx.actions.usageView(session);
    const accepted=data.interests.filter(i=>i.status==='accepted');
    const retired=data.interests.filter(i=>i.status==='retired');
    return c.html(page('Interests',html`${settingsSubnav(session, 'interests', { readerSchedules, usage: !!usage })}${notices(flash)}
      <p>Interests steer future editions. Weight multiplies an interest's pull: 1 is normal, higher weighs it more heavily, lower less. Retiring an interest releases its supporting clicks; restoring it carries those clicks again.</p>
      <section class="section" aria-labelledby="accepted-heading"><h2 id="accepted-heading">Accepted interests</h2>
        ${accepted.length?html`<ul class="manage-list">${join(accepted.map(i=>html`<li class="manage-row">
          <div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${i.text}</span><span class="tag ${i.direction==='more'?'tag--ok':'tag--muted'}">${i.direction==='more'?'More':'Less'}</span></div>
          <div class="manage-row__value"><span>Weight ${i.weight}</span>${i.note?html`<span>${i.note}</span>`:html``}<span>Updated ${localTimeShort(i.updated_at,data.zone)}</span></div></div>
          <div class="manage-row__actions"><form data-swap="#main" method="post" action="/settings/interests/${i.id}/retire">${hiddenCsrf(session)}<button class="btn btn--text btn--sm" aria-label="Retire ${i.text}">Retire</button></form></div>
          <details class="manage-row__more"><summary aria-label="Edit ${i.text}">Edit</summary>
            <form class="stack" data-swap="#main" method="post" action="/settings/interests/${i.id}/edit">${hiddenCsrf(session)}${interestFields(i, `interest-${i.id}`)}<button class="btn btn--sm">Save interest</button></form>
          </details></li>`))}</ul>`:html`<div class="notice"><p>You have no accepted interests yet. Add one by hand or make proposals from your clicks.</p><p class="actions"><a class="btn btn--text btn--sm" href="#interest">Add an interest</a></p></div>`}
      </section>
      <section class="section" id="interest"><h2>Add an interest by hand</h2><form data-swap="#main" method="post" action="/settings/interests/add">${hiddenCsrf(session)}<fieldset class="stack"><legend>New interest</legend>${interestFields()}<button class="btn btn--primary">Add interest</button></fieldset></form></section>
      <section class="section" id="filter-file" aria-labelledby="filter-heading"><h2 id="filter-heading">Filter file</h2>
        <p>Your accepted interests, muted topics and edition settings in one file that another install can import. Sources, per-feed weights, similarity thresholds and unreviewed clicks are not included; export sources as OPML from Sources → Feeds.</p>
        <form method="get" action="/settings/interests/export"><label class="choice"><input type="checkbox" name="private" value="1"><span class="choice__title">Include example titles from private sources (newsletters, Reddit captures, social posts)</span></label>
          <button class="btn">Export filter file</button></form>
        <details class="disclosure" ${flash.errors?.filter?html`open`:html``}><summary>Import a filter file</summary>
        <form class="stack" method="post" action="/settings/interests/import" enctype="multipart/form-data">${hiddenCsrf(session)}
          <div class="field"><label for="filter">Filter file (JSON, up to 256 KB)</label><input type="file" id="filter" name="filter" accept=".json,application/json" required ${invalid('filter',flash.errors)}>${fieldError('filter',flash.errors)}</div>
          <fieldset><legend>When importing</legend><div class="choices"><label class="choice"><input type="radio" name="mode" value="merge" checked><span class="choice__title">Merge with mine</span></label>
          <label class="choice"><input type="radio" name="mode" value="replace"><span class="choice__title">Replace mine (your current interests are retired and can be restored)</span></label></div></fieldset>
          <button class="btn btn--sm">Preview import</button></form></details></section>
      <section class="section" id="interest-review" tabindex="-1" ${active?html`data-poll="/settings/interests"`:html``}>
        <h2>Clicks not yet reviewed</h2><p>${data.count} clicks not yet reviewed. Pending and rejected proposals keep working as clicks until accepted.</p>
        ${data.job?html`<p data-result><strong>${({queued:'Waiting',running:'Running',done:'Done',failed:'Failed'} as Record<string,string>)[data.job.status] ?? data.job.status}.</strong> ${data.job.message} Started ${localTimeShort(data.job.created_at,data.zone)}</p>`:html``}
        ${active?html`<noscript><meta http-equiv="refresh" content="5"></noscript>`:html``}
        ${!ctx.actions.jobsEnabled()?html`<p>${jobsMessage(ctx.actions.jobsOff())}</p>`:html``}
        <form data-swap="#main" method="post" action="/settings/interests/propose">${hiddenCsrf(session)}<button ${active||!ctx.actions.jobsEnabled()?html`disabled`:html``}>Make proposals</button></form>
        <h2>Proposals to review</h2><p>Nothing changes until you accept. Conflicts are yours to resolve; accept either direction, both, or neither.</p>
        ${data.proposals.length?html`<div class="manage-list">${join(data.proposals.map(p=>html`<article class="manage-proposal">
          <h3>${p.kind==='support'?'More supporting clicks':p.kind==='conflict'?'Conflicting feedback':'New interest'}: ${p.text}</h3>
          <p>${p.direction} · weight ${p.weight} · ${p.support.length} supporting clicks</p><ul class="manage-flags">${join(p.flags.map(f=>html`<li>${f}</li>`))}</ul>
          <details class="disclosure"><summary>Supporting clicks</summary>${p.support.length?html`<ul>${join(p.support.map(click=>html`<li>${click.title}${click.origin==='left_out'?' — from What was left out':''} · ${localTimeShort(click.createdAt,data.zone)}</li>`))}</ul>`:html`<div class="notice"><p>No supporting clicks yet.</p><p class="actions"><a class="btn btn--text btn--sm" href="#interest-review">Review clicks</a></p></div>`}</details>
          <form data-swap="#main" method="post" action="/settings/interests/proposals/${p.id}/reject">${hiddenCsrf(session)}<button class="btn btn--text btn--sm">Reject proposal</button></form>
          <details class="disclosure"><summary>Accept with edits</summary>
            <form class="stack" data-swap="#main" method="post" action="/settings/interests/proposals/${p.id}/accept">${hiddenCsrf(session)}${interestFields(p, `proposal-${p.id}`)}<button class="btn btn--sm">Accept interest</button></form>
          </details></article>`))}</div>`:html`<div class="notice"><p>No proposals to review yet. Make proposals when you have new clicks, or add an interest by hand.</p><p class="actions"><a class="btn btn--text btn--sm" href="#interest">Add an interest by hand</a></p></div>`}
        ${data.proposals.length?html`<form data-swap="#main" method="post" action="/settings/interests/preview">${hiddenCsrf(session)}
          <div class="field"><label for="preview-day">Recent edition</label><select id="preview-day" name="day" required>${join(data.days.map(d=>html`<option value="${d.period}">${dayInWords(d.period)}</option>`))}</select></div>
          <button ${!data.days.length?html`disabled`:html``}>Test before accepting</button></form>`:html``}</section>
      <section class="section"><h2>Retired interests</h2>
        ${retired.length?html`<ul class="manage-list">${join(retired.map(i=>html`<li class="manage-row manage-row--ended">
          <div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${i.text}</span></div><div class="manage-row__value"><span>${i.direction==='more'?'More':'Less'}</span>${i.note?html`<span>${i.note}</span>`:html``}</div></div>
          <div class="manage-row__actions"><form data-swap="#main" method="post" action="/settings/interests/${i.id}/restore">${hiddenCsrf(session)}<button class="btn btn--text btn--sm" aria-label="Restore ${i.text}">Restore ${i.text}</button></form></div>
        </li>`))}</ul>`:html`<div class="notice"><p>No retired interests. Retiring an accepted interest keeps its clicks so you can restore it later.</p><p class="actions">${accepted.length?html`<a class="btn btn--text btn--sm" href="#accepted-heading">Back to accepted interests</a>`:html`<a class="btn btn--text btn--sm" href="#interest">Add an interest</a>`}</p></div>`}
      </section>`,session));
  });
  app.post('/settings/interests/propose',async c=>{
    const session=c.get('session');
    if(!ctx.actions.jobsEnabled())await ctx.auth.flash(session,{message:'The job runner is not running. Restart the core to make proposals.'});
    else await ctx.actions.proposeInterests(session);
    return c.redirect('/settings/interests',303);
  });
  app.post('/settings/interests/proposals/:id/:action',async c=>{
    const session=c.get('session');const action=c.req.param('action');if(!['accept','reject'].includes(action))throw new UiNotFound();
    const input=readInterest(c.get('form'));
    if(action==='accept'&&!input.success)await ctx.auth.flash(session,{errors:{interest:'Enter plain text (1–120 characters) and a weight from 0.1 to 5.'}});
    else try {
      await ctx.actions.reviewInterest(session,c.req.param('id'),action==='accept',input.success?input.data:undefined);
      await ctx.auth.flash(session,{message:action==='accept'?'Interest accepted.':'Proposal rejected. These clicks will not be proposed again.'});
    } catch(error) {if(!(error instanceof ReviewError))throw error;await ctx.auth.flash(session,{errors:{interest:error.message}});}
    return c.redirect('/settings/interests',303);
  });
  app.post('/settings/interests/preview',async c=>{
    const session=c.get('session');
    try {
      const preview=await ctx.actions.previewInterests(session,formText(c.get('form'),'day'));
      return c.html(page('Test before accepting',html`<p>Comparing ${dayInWords(preview.day)} with all pending proposals accepted. Nothing has been accepted.</p>
        <h2>Leads coming in</h2><ul>${join(preview.incoming.map(s=>html`<li>${s.title}</li>`))}</ul>
        <h2>Leads dropping out</h2><ul>${join(preview.outgoing.map(s=>html`<li>${s.title}</li>`))}</ul>
        <h2>Briefs moving more than three places</h2><ul>${join(preview.moved.map(s=>html`<li>${s.title}: ${s.before} → ${s.after}</li>`))}</ul>
        <p>Uses cached stories and social signals. New interest text may be embedded and cached; no other models are called.</p>
        <p><a href="/settings/interests">Back to review</a></p>`,session));
    } catch(error) {
      if(!(error instanceof ReviewError)&&!(error instanceof QuotaError))throw error;
      await ctx.auth.flash(session,{errors:{interest:error.message}});return c.redirect('/settings/interests',303);
    }
  });
  app.get('/settings/interests/export',async c=>{
    const session=c.get('session');const includePrivate=c.req.query('private')==='1';
    try {
      const {file,zone}=await withUserScope(ctx.appDb,session.userId,session.workspaceId,async db=>({
        file:(await exportFilter(db,session.workspaceId,includePrivate)).file,zone:String(await getSetting(db,session.workspaceId,'edition.timezone'))}));
      const day=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(ctx.actions.now());
      return c.body(JSON.stringify(file,null,2)+'\n',200,{'content-type':'application/json; charset=utf-8',
        'content-disposition':`attachment; filename="${filterFileName(day)}"`,'cache-control':'no-store'});
    } catch(error) {
      if(!(error instanceof FilterError))throw error;
      await ctx.auth.flash(session,{errors:{filter:error.message}});return c.redirect('/settings/interests',303);
    }
  });
  // Upload: validate and show the changes. Nothing is written until the reader applies this exact preview.
  app.post('/settings/interests/import',async c=>{
    const session=c.get('session');const form=c.get('form');const upload=form.filter;
    try {
      if(!(upload instanceof File)||upload.size===0)throw new FilterError('Choose a filter file to import.');
      if(upload.size>MAX_FILTER_BYTES)throw new FilterError('The filter file must be at most 256 KB.');
      const text=await upload.text();const mode=importMode(formText(form,'mode'));const {file,ignored}=parseFilter(text);
      const preview=await ctx.actions.previewFilter(session,file,mode);
      return c.html(page('Import a filter file',importPreview(preview,ignored,file.name,text,hiddenCsrf(session)),session));
    } catch(error) {
      if(!(error instanceof FilterError))throw error;
      await ctx.auth.flash(session,{errors:{filter:error.message}});return c.redirect('/settings/interests',303);
    }
  });
  app.post('/settings/interests/import/apply',async c=>{
    const session=c.get('session');const form=c.get('form');
    try {
      const {file}=parseFilter(formText(form,'file'));
      const r=await ctx.actions.applyFilter(session,file,importMode(formText(form,'mode')),formText(form,'token'));
      await ctx.auth.flash(session,{message:`Filter imported: ${r.added} interests added, ${r.changed} changed, ${r.retired} retired; `+
        `${r.mutesAdded} mutes added, ${r.mutesRemoved} ended; ${r.settings} settings changed.`+
        (r.embedded?'':' The embedding model was not available, so the next edition embeds the new interests and mutes.')});
    } catch(error) {
      if(!(error instanceof FilterError))throw error;
      await ctx.auth.flash(session,{errors:{filter:error.message}});
    }
    return c.redirect('/settings/interests',303);
  });
  app.post('/settings/interests/add',async c=>{
    const session=c.get('session');const input=readInterest(c.get('form'));
    if(!input.success)await ctx.auth.flash(session,{errors:{interest:'Enter plain text (1–120 characters), More or Less, and a weight from 0.1 to 5.'}});
    else {
      await withUserScope(ctx.appDb,session.userId,session.workspaceId,db=>addInterest(db,session.workspaceId,session.userId,input.data));
      await ctx.auth.flash(session,{message:'Interest added.'});
    }
    return c.redirect('/settings/interests',303);
  });
  app.post('/settings/interests/:id/:action',async c=>{
    const session=c.get('session');const action=c.req.param('action');const input=readInterest(c.get('form'));
    if(action==='edit'&&!input.success)await ctx.auth.flash(session,{errors:{interest:'Enter plain text (1–120 characters) and a weight from 0.1 to 5.'}});
    else {
      const ok=await withUserScope(ctx.appDb,session.userId,session.workspaceId,db=>action==='edit'&&input.success?
        editInterest(db,session.workspaceId,c.req.param('id'),input.data):['retire','restore'].includes(action)?
        setInterestStatus(db,session.workspaceId,c.req.param('id'),action==='restore'):Promise.resolve(false));
      if(!ok)throw new UiNotFound();
      await ctx.auth.flash(session,{message:action==='edit'?'Interest saved.':action==='retire'?'Interest retired.':'Interest restored.'});
    }
    return c.redirect('/settings/interests',303);
  });
}

const shown=(value:unknown)=>typeof value==='string'?value:JSON.stringify(value);
/** The change preview: the import applies only with this page's token, so what is shown is what happens. */
function importPreview(p:FilterPreview,ignored:string[],name:string,text:string,csrf:Html):Html {
  const none=html`<p>None.</p>`;
  const list=<T>(items:T[],item:(x:T)=>Html)=>items.length?html`<ul>${join(items.map(x=>html`<li>${item(x)}</li>`))}</ul>`:none;
  const nothing=!p.added.length&&!p.changed.length&&!p.removed.length&&!p.settings.length&&!p.mutesAdded.length&&!p.mutesRemoved.length;
  return html`<p>Importing “${name}” — ${p.mode==='replace'?'replace mine':'merge with mine'}. Nothing has changed yet.</p>
    ${ignored.length?html`<p role="status">This file has fields this install does not know. They will be ignored: ${ignored.slice(0,20).join(', ')}${ignored.length>20?' …':''}</p>`:html``}
    <h2>Interests added</h2>${list(p.added,i=>html`${i.direction}: ${i.text} · weight ${i.weight}`)}
    <h2>Interests changed</h2>${list(p.changed,i=>html`${i.direction}: ${i.text} · weight ${i.before.weight} → ${i.after.weight}${i.before.note!==i.after.note?html` · note “${i.before.note??''}” → “${i.after.note??''}”`:html``}`)}
    <h2>Interests retired</h2>${p.mode==='replace'?list(p.removed,i=>html`${i.direction}: ${i.text}`):html`<p>None: merging keeps your other interests.</p>`}
    <h2>Muted topics</h2>${list([...p.mutesAdded.map(t=>['Mute',t]),...p.mutesRemoved.map(t=>['Unmute',t])],([verb,t])=>html`${verb}: ${t}`)}
    <h2>Settings changed</h2>${list(p.settings,s=>html`${labels[s.key]??s.key}: ${shown(s.before)} → ${shown(s.after)}`)}
    ${nothing?html`<p>This file matches your filter. There is nothing to import.</p><p><a href="/settings/interests">Back to Interests</a></p>`:html`
    <form method="post" action="/settings/interests/import/apply">${csrf}<input type="hidden" name="mode" value="${p.mode}">
      <input type="hidden" name="token" value="${p.token}"><input type="hidden" name="file" value="${text}">
      <button class="btn btn--primary">${p.mode==='replace'?'Replace my filter':'Merge into my filter'}</button></form>
    <p><a href="/settings/interests">Cancel</a></p>`}`;
}
