import { localTime, workspaceZone } from './time.ts';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Session } from '../../login-auth.ts';
import { withUserScope } from '../../db/scope.ts';
import { type UiEnv, type UiContext, formText, hiddenCsrf } from './context.ts';
import { html, join, raw, page, notices } from './html.ts';
import { UiNotFound } from './system-actions.ts';
import { leftOutRoutes } from './left-out.ts';
interface StoryTrace {
  itemId:string;title:string;decision:string;section?:string;score:number;reasons:string[];
  coverage?:number;alsoIn?:string[];features?:unknown;group?:GroupTrace|null;
  articleText?:unknown;articleSummary?:unknown;discussionSummary?:unknown;embedding?:unknown;
  social?:StorySocial|null;
}
/** Kept sentences have text; rejected ones only reason codes (older traces may still carry text). */
interface Sentence {ok:boolean;text?:string;reasons?:string[]}
const sentenceList=(list:Sentence[])=>html`<ul>${join(list.map(x=>html`<li>${x.ok?html`kept: ${x.text??''}`:html`dropped (${(x.reasons??[]).join(', ')})`}</li>`))}</ul>`;
interface TracePost {id:string;network?:string;handle?:string;text?:string|null;url?:string|null}
interface StorySocial {authors:number;attention:number;networks:string[];reactions?:Array<{network:string;stance:string;gist:string|null}>;
  matches:Array<{post:string;method:string;score?:number|null;network?:string;handle?:string;text?:string|null}>;reactionTrace?:unknown}
interface SocialTrace {
  builtAt?:string;counts?:Record<string,number>;settings?:unknown;feeds?:Array<{title:string;network:string;kind:string;posts:number;weight:number}>;
  usage?:unknown;errors?:string[];summary?:{text:string;fallback:boolean;sentences:Sentence[];trace:unknown}|null;
  summaryCheck?:{text:string|null;fallback:boolean;sentences:Sentence[]}|null;
  topics?:Array<{id:string;title:string;summary:string;score:number;reasons:string[];counts:Record<string,number>;trace:unknown}>;
  muted?:Array<{title:string;mute:string;similarity:number}>;
  clusters?:Array<{id:string;size:number;authors:number;networks:string[];engagement:number;centroidStory?:unknown;linkedStory?:string|null;top:TracePost[]}>;
}
interface GroupMember {itemId:string;title:string;source:string;url?:string;tier:string|null;similarity:number|null;titleOverlap:number|null;answer?:boolean;cached?:boolean}
interface GroupTrace {key:string;sources:number;members:GroupMember[]}
interface GroupingTrace {settings?:Record<string,number>;widelyCovered?:number;errors?:string[];
  stats?:{items:number;atoms:number;vectors:number;centred:boolean;groups:number;grouped:number;ms:number;pairs:Record<string,number>};
  questions?:Array<{a:string;b:string;titleA?:string;titleB?:string;similarity:number;answer:boolean|null;cached:boolean}>}
interface EditionRow {id:string;period:string;title:string;html:string;updated_at:Date;trace:{stories?:StoryTrace[];social?:SocialTrace|null;grouping?:GroupingTrace}}
const NETWORK:Record<string,string>={bluesky:'Bluesky',mastodon:'Mastodon'};
const postLabel=(p:{network?:string;handle?:string;text?:string|null})=>`${NETWORK[p.network??'']??p.network??''} @${p.handle??'?'}: ${p.text==null?'(not public; not shown)':p.text.replace(/\s+/g,' ').slice(0,200)}`;
function storySocial(social:StorySocial|null|undefined) {
  if(!social)return html``;
  return html`<p>Social: ${social.authors} people you follow on ${social.networks.map(n=>NETWORK[n]??n).join(' and ')} · attention ${Number(social.attention).toFixed(2)}</p>
    ${social.reactions?.length?html`<ul>${join(social.reactions.map(r=>html`<li>${NETWORK[r.network]??r.network}: ${r.stance}${r.gist?` — ${r.gist}`:''}</li>`))}</ul>`:html``}
    <details><summary>Matched posts (${social.matches.length})</summary><ul>${join(social.matches.map(m=>html`<li>${m.method}${m.score!=null?` ${Number(m.score).toFixed(2)}`:''} · ${postLabel(m)}</li>`))}</ul>
    ${social.reactionTrace?html`<pre>${JSON.stringify(social.reactionTrace,null,2)}</pre>`:html``}</details>`;
}
/** How a member joined its group, in plain words. */
function joinedBy(m:GroupMember):string {
  const sim=m.similarity!=null?` (closeness ${Number(m.similarity).toFixed(2)})`:'';
  switch(m.tier){
    case null:return 'the first of the group';
    case 'link':return 'the same link';
    case 'title':return `nearly the same title (${Math.round(Number(m.titleOverlap)*100)}% of the words)`;
    case 'meaning':return `the same story by meaning${sim}`;
    case 'judged':return `a close match the model confirmed as the same story${sim}${m.cached?', answer reused':''}`;
    default:return m.tier;
  }
}
function storyGroup(group:GroupTrace|null|undefined) {
  if(!group?.members?.length)return html``;
  return html`<p>One story from ${group.sources} sources, shown once:</p><ul>${join(group.members.map(m=>html`<li>${m.url&&/^https?:\/\//.test(m.url)?html`<a href="${m.url}">${m.title||'(untitled)'}</a>`:m.title||'(untitled)'} · ${m.source} · ${joinedBy(m)}</li>`))}</ul>`;
}
function groupingSection(g:GroupingTrace|undefined) {
  if(!g?.stats)return html``;
  const q=g.questions??[];
  return html`<section><h2>Grouping</h2><details><summary>Grouping: ${g.stats.items} candidates became ${g.stats.groups} stories; ${q.length} close calls</summary>
    <p>${g.stats.centred?`Meaning was compared on ${g.stats.vectors} stories.`:'Too few stories had summaries to compare them by meaning; only links and titles grouped.'}
    ${g.errors?.length?` The model could not be asked (${g.errors.join(', ')}), so those pairs stayed apart.`:''}</p>
    ${q.length?html`<h3>Close calls</h3><ul>${join(q.map(x=>html`<li>${x.titleA??x.a} / ${x.titleB??x.b} · closeness ${Number(x.similarity).toFixed(2)} · ${
      x.answer===null?'not asked, kept apart':x.answer?'the model said the same story':'the model said different stories'}${x.cached?' (answer reused)':''}</li>`))}</ul>`:html``}
    <pre>${JSON.stringify({settings:g.settings,widelyCovered:g.widelyCovered,stats:g.stats},null,2)}</pre></details></section>`;
}
function socialSection(social:SocialTrace|null|undefined) {
  if(!social)return html`<section><h2>Social signals</h2><p>No social digest was used for this edition.</p></section>`;
  const counts=social.counts??{};
  return html`<section><h2>Social signals</h2><details><summary>Social signals: ${counts.posts??0} posts, ${counts.matched??0} matched, ${social.clusters?.length??0} clusters, ${social.topics?.length??0} topics</summary>
    <p>Built ${social.builtAt??''}</p>
    ${social.errors?.length?html`<p>Problems: ${social.errors.join('; ')}</p>`:html``}
    ${social.feeds?.length?html`<h3>Feeds</h3><ul>${join(social.feeds.map(f=>html`<li>${NETWORK[f.network]??f.network} · ${f.kind} · ${f.title}: ${f.posts} posts, weight ${f.weight}</li>`))}</ul>`:html``}
    ${social.summary?html`<h3>Summary as written${social.summary.fallback?' (template)':''}</h3><p>${social.summary.text}</p>
      ${sentenceList(social.summary.sentences)}
      <pre>${JSON.stringify(social.summary.trace,null,2)}</pre>`:html``}
    ${social.summaryCheck?html`<h3>Summary as built${social.summaryCheck.fallback?' (template)':''}</h3><p>Checked again against this edition's leads, topics and networks.</p>
      <p>${social.summaryCheck.text??'(none)'}</p>${sentenceList(social.summaryCheck.sentences)}`:html``}
    ${social.topics?.length?html`<h3>Topics</h3>${join(social.topics.map(t=>html`<details><summary>${t.title} · score ${Number(t.score).toFixed(2)}</summary>
      <p>${t.summary}</p><ul>${join(t.reasons.map(r=>html`<li>${r}</li>`))}</ul><pre>${JSON.stringify({counts:t.counts,trace:t.trace},null,2)}</pre></details>`))}`:html``}
    ${social.muted?.length?html`<h3>Hidden by a mute</h3><ul>${join(social.muted.map(m=>html`<li>${m.title}: close to muted “${m.mute}” (${Number(m.similarity).toFixed(2)})</li>`))}</ul>`:html``}
    <h3>Clusters</h3>${join((social.clusters??[]).map(c=>html`<details><summary>${c.size} posts, ${c.authors} people · ${c.networks.map(n=>NETWORK[n]??n).join(', ')}${c.linkedStory?' · linked to a story':''}</summary>
      <ul>${join(c.top.map(p=>html`<li>${p.url&&/^https?:\/\//.test(p.url)?html`<a href="${p.url}">${postLabel(p)}</a>`:postLabel(p)}</li>`))}</ul>
      <pre>${JSON.stringify({engagement:c.engagement,centroidStory:c.centroidStory,linkedStory:c.linkedStory},null,2)}</pre></details>`))}
    <pre>${JSON.stringify({counts,settings:social.settings,usage:social.usage},null,2)}</pre>
    </details></section>`;
}
/**
 * Stored editions carry absolute feedback links on the public base URL. In the web reader only, make
 * them relative, so in-place votes work on whichever origin the UI was opened at (loopback or another host name).
 */
export function localFeedbackHref(attrs:string,feedbackBase:string):string {
  return attrs.replace(/(\shref=")([^"]*)"/,(whole,prefix:string,href:string)=>{
    // M8: the edition's own "What was left out" page, on the same terms.
    const pageBase=feedbackBase.replace(/\/f\/$/,'/editions/');
    if(href.startsWith(pageBase)&&/^[0-9a-f-]{36}\/left-out$/.test(href.slice(pageBase.length)))return `${prefix}/editions/${href.slice(pageBase.length)}"`;
    if(!href.startsWith(feedbackBase))return whole;
    const token=href.slice(feedbackBase.length);
    return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)?`${prefix}/f/${token}"`:whole;
  });
}
interface FeedToken {id:string;name:string;created_at:Date;last_used_at:Date|null;revoked_at:Date|null}
export function editionsRoutes(app:Hono<UiEnv>,ctx:UiContext):void {
  leftOutRoutes(app,ctx);
  const scoped=<T>(s:Session,fn:Parameters<typeof withUserScope<T>>[3])=>withUserScope(ctx.appDb,s.userId,s.workspaceId,fn);
  app.get('/editions',async c=> {
    const session=c.get('session'); const zone=await workspaceZone(ctx,session);
    const rows=(await scoped(session,db=>sql<EditionRow>`select id,period,title,updated_at,trace from edition
      where workspace_id=${session.workspaceId} order by period desc,updated_at desc`.execute(db))).rows;
    return c.html(page('Editions',html`<p><a href="/feed-reader">Read in a feed reader</a></p>
      ${rows.length?html`<ul>${join(rows.map(row=>html`<li><a href="/editions/${row.id}">${row.title}</a> · ${row.period}
        · Built ${localTime(row.updated_at,zone)} · ${row.trace?.stories?.filter(s=>s.decision==='lead').length??0} leads</li>`))}</ul>`:
        html`<p>No editions yet. <a href="/today">Make one on Today.</a></p>`}`,session));
  });
  app.get('/editions/:id',async c=> {
    const session=c.get('session');
    const row=(await scoped(session,db=>sql<EditionRow>`select * from edition where id::text=${c.req.param('id')}
      and workspace_id=${session.workspaceId}`.execute(db))).rows[0];
    if(!row)throw new UiNotFound();
    // Only our escaped, CSS-free edition renderer writes this HTML. Also cover editions built before v5.1.
    const feedbackBase=new URL(ctx.config.publicBaseUrl).href.replace(/\/+$/,'')+'/f/';
    const content=(row.html??'').replace(/<a\b([^>]*?)>/g,(_tag,attrs:string)=>
      `<a${localFeedbackHref(attrs.replace(/\srel="[^"]*"/g,''),feedbackBase)} rel="noopener noreferrer">`);
    return c.html(page(row.title,html`<article class="edition" id="edition">${raw(content)}</article>
      <details class="trace"><summary>Why these stories?</summary><section>${join((row.trace?.stories??[]).map(story=>html`
        <details><summary>Why is this here? ${story.title}</summary>
        <p>${story.decision} · ${story.section??''} · Score ${Number(story.score).toFixed(3)} · ${story.coverage??1} sources</p>
        <ul>${join((story.reasons??[]).map(reason=>html`<li>${reason}</li>`))}</ul>
        ${story.group?storyGroup(story.group):story.alsoIn?.length?html`<p>Also in: ${story.alsoIn.join(', ')}</p>`:html``}
        ${storySocial(story.social)}
        <pre>${JSON.stringify({features:story.features,articleText:story.articleText,articleSummary:story.articleSummary,
          discussionSummary:story.discussionSummary,embedding:story.embedding},null,2)}</pre>
        </details>`))}</section>${groupingSection(row.trace?.grouping)}${row.trace&&'social' in row.trace?socialSection(row.trace.social):html``}</details>
      <p><a href="/editions/${row.id}/left-out">What was left out</a> · <a href="/editions">All editions</a></p>`,session));
  });
  const tokens=(s:Session)=>scoped(s,async db=>(await sql<FeedToken>`select id,name,created_at,last_used_at,revoked_at from api_token
    where workspace_id=${s.workspaceId} and user_id=${s.userId} and scopes=array['feed']::text[] order by created_at desc`.execute(db)).rows);
  const render=async(s:Session,token?:string,error?:string)=> { const zone=await workspaceZone(ctx,s); return page('Read in a feed reader',html`
    <p>Add either link to your feed reader. Each link gives access to this workspace’s editions.</p>
    ${token?html`<section><h2>Copy your links now</h2><p>These links are shown only once.</p>
      <p>Atom: <a id="atom-url" href="${new URL(`/feeds/${token}/editions.atom`,ctx.config.publicBaseUrl).href}">${new URL(`/feeds/${token}/editions.atom`,ctx.config.publicBaseUrl).href}</a></p>
      <p>JSON: <a id="json-url" href="${new URL(`/feeds/${token}/editions.json`,ctx.config.publicBaseUrl).href}">${new URL(`/feeds/${token}/editions.json`,ctx.config.publicBaseUrl).href}</a></p>
      <a href="/feed-reader">Done</a></section>`:html``}
    ${notices(error?{errors:{name:error}}:{})}
    <form data-swap="#main" method="post" action="/feed-reader">${hiddenCsrf(s)}<label for="name">Reader name</label><input id="name" name="name" required maxlength="100"><button>Create reader links</button></form>
    <ul>${join((await tokens(s)).map(t=>html`<li>${t.name} · Created ${localTime(t.created_at,zone)}
      · ${t.last_used_at?html`Last read ${localTime(t.last_used_at,zone)}`:'Not read yet'} · ${t.revoked_at?'Revoked':html`
      <a data-confirm href="/feed-reader/${t.id}/revoke">Revoke ${t.name}</a>`}</li>`))}</ul>`,s); };
  app.get('/feed-reader',async c=>c.html(await render(c.get('session'))));
  app.post('/feed-reader',async c=> {
    const session=c.get('session'),name=formText(c.get('form'),'name').trim();
    if(!name||name.length>100)return c.html(await render(session,undefined,'Enter a reader name of 1–100 characters.'),400);
    // One-time secret, like device pairing: never stored in a flash or redirect URL.
    return c.html(await render(session,await ctx.actions.createFeedToken(session,name)));
  });
  app.get('/feed-reader/:id/revoke',async c=> {
    const session=c.get('session');
    const token=(await tokens(session)).find(t=>t.id===c.req.param('id'));
    if(!token)throw new UiNotFound();
    return c.html(page('Revoke reader?',html`<p>Revoke ${token.name}? Its feed links will stop working.</p>
      <form data-swap="#main" method="post">${hiddenCsrf(session)}<button>Confirm revoke</button></form>
      <a href="/feed-reader">Keep reader</a>`,session));
  });
  app.post('/feed-reader/:id/revoke',async c=> {
    const session=c.get('session');
    const result=await scoped(session,db=>sql`update api_token set revoked_at=coalesce(revoked_at,now()),updated_at=now()
      where id::text=${c.req.param('id')} and workspace_id=${session.workspaceId} and user_id=${session.userId}
      and scopes=array['feed']::text[] returning id`.execute(db));
    if(!result.rows.length)throw new UiNotFound();
    return c.redirect('/feed-reader',303);
  });
}
