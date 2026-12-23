import { localTime, workspaceZone } from './time.ts';
import { dayInWords, shortDayInWords, editionName, momentInWords, timeInZone } from '../../edition/day.ts';
import { EDITION_MARKUP, TODAY_MARKER, WHY_INDEX_MARKER } from '../../edition/render.ts';
import { whyDisclosure, whyEntry, whyLink, type WhyContext, type WhyStory } from './edition-why.ts';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Session } from '../../login-auth.ts';
import { withUserScope } from '../../db/scope.ts';
import { type UiEnv, type UiContext, formText, hiddenCsrf } from './context.ts';
import { html, join, raw, page, notices, LOGO, sourcesSubnav } from './html.ts';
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
interface EditionRow {id:string;kind:string;period:string;title:string;html:string;updated_at:Date;trace:unknown}
const objectOf=(value:unknown):Record<string,unknown>|null=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;
const editionStories=(trace:unknown):StoryTrace[]=>{
  const stories=objectOf(trace)?.stories;
  return Array.isArray(stories)?stories.filter((story):story is StoryTrace=>objectOf(story)!==null):[];
};
const editionSocial=(trace:unknown):SocialTrace|null=>{
  const row=objectOf(trace);if(!row||!('social' in row))return null;
  return objectOf(row.social) as unknown as SocialTrace|null;
};
const editionHasSocial=(trace:unknown):boolean=>{const row=objectOf(trace);return !!row&&'social' in row;};
const editionGrouping=(trace:unknown):GroupingTrace|undefined=>objectOf(objectOf(trace)?.grouping) as unknown as GroupingTrace|undefined;
const NETWORK:Record<string,string>={bluesky:'Bluesky',mastodon:'Mastodon'};
const postLabel=(p:{network?:string;handle?:string;text?:string|null})=>`${NETWORK[p.network??'']??p.network??''} @${p.handle??'?'}: ${p.text==null?'(not public; not shown)':p.text.replace(/\s+/g,' ').slice(0,200)}`;
function groupingSection(g:GroupingTrace|undefined) {
  const stats=objectOf(g?.stats) as unknown as GroupingTrace['stats']|null;
  if(!g||!stats)return html``;
  const q=Array.isArray(g.questions)?g.questions.filter(x=>objectOf(x)!==null):[];
  const errors=Array.isArray(g.errors)?g.errors.filter(e=>typeof e==='string'):[];
  return html`<section><h2>Grouping</h2><details><summary>Grouping: ${stats.items} candidates became ${stats.groups} stories; ${q.length} close calls</summary>
    <p>${stats.centred?`Meaning was compared on ${stats.vectors} stories.`:'Too few stories had summaries to compare them by meaning; only links and titles grouped.'}
    ${errors.length?` The model could not be asked (${errors.join(', ')}), so those pairs stayed apart.`:''}</p>
    ${q.length?html`<h3>Close calls</h3><ul>${join(q.map(x=>html`<li>${x.titleA??x.a} / ${x.titleB??x.b} · closeness ${Number(x.similarity).toFixed(2)} · ${
      x.answer===null?'not asked, kept apart':x.answer?'the model said the same story':'the model said different stories'}${x.cached?' (answer reused)':''}</li>`))}</ul>`:html``}
    <pre>${JSON.stringify({settings:g.settings,widelyCovered:g.widelyCovered,stats:g.stats},null,2)}</pre></details></section>`;
}
function socialSection(social:SocialTrace|null|undefined,zone:string) {
  if(!social)return html`<section><h2>Social signals</h2><p>No social digest was used for this edition.</p></section>`;
  const counts=objectOf(social.counts)??{};
  const errors=Array.isArray(social.errors)?social.errors.filter(e=>typeof e==='string'):[];
  const feeds=Array.isArray(social.feeds)?social.feeds.filter(f=>objectOf(f)!==null):[];
  const topics=Array.isArray(social.topics)?social.topics.filter(t=>objectOf(t)!==null):[];
  const muted=Array.isArray(social.muted)?social.muted.filter(m=>objectOf(m)!==null):[];
  const clusters=Array.isArray(social.clusters)?social.clusters.filter(c=>objectOf(c)!==null):[];
  const summary=objectOf(social.summary) as unknown as SocialTrace['summary']|null;
  const summaryCheck=objectOf(social.summaryCheck) as unknown as SocialTrace['summaryCheck']|null;
  const sentencesOf=(s:{sentences?:Sentence[]}|null|undefined)=>Array.isArray(s?.sentences)?s.sentences.filter(x=>objectOf(x)!==null):[];
  return html`<section><h2>Social signals</h2><details><summary>Social signals: ${counts.posts??0} posts, ${counts.matched??0} matched, ${clusters.length} clusters, ${topics.length} topics</summary>
    ${social.builtAt?html`<p>Built ${momentInWords(social.builtAt,zone)}</p>`:html``}
    ${errors.length?html`<p>Problems: ${errors.join('; ')}</p>`:html``}
    ${feeds.length?html`<h3>Feeds</h3><ul>${join(feeds.map(f=>html`<li>${NETWORK[f.network]??f.network} · ${f.kind} · ${f.title}: ${f.posts} posts, weight ${f.weight}</li>`))}</ul>`:html``}
    ${summary?html`<h3>Summary as written${summary.fallback?' (template)':''}</h3><p>${summary.text}</p>
      ${sentenceList(sentencesOf(summary))}
      <pre>${JSON.stringify(summary.trace,null,2)}</pre>`:html``}
    ${summaryCheck?html`<h3>Summary as built${summaryCheck.fallback?' (template)':''}</h3><p>Checked again against this edition's leads, topics and networks.</p>
      <p>${summaryCheck.text??'(none)'}</p>${sentenceList(sentencesOf(summaryCheck))}`:html``}
    ${topics.length?html`<h3>Topics</h3>${join(topics.map(t=>html`<details><summary>${t.title} · score ${Number(t.score).toFixed(2)}</summary>
      <p>${t.summary}</p><ul>${join((Array.isArray(t.reasons)?t.reasons.filter(r=>typeof r==='string'):[]).map(r=>html`<li>${r}</li>`))}</ul><pre>${JSON.stringify({counts:t.counts,trace:t.trace},null,2)}</pre></details>`))}`:html``}
    ${muted.length?html`<h3>Hidden by a mute</h3><ul>${join(muted.map(m=>html`<li>${m.title}: close to muted “${m.mute}” (${Number(m.similarity).toFixed(2)})</li>`))}</ul>`:html``}
    <h3>Clusters</h3>${join(clusters.map(c=>html`<details><summary>${c.size} posts, ${c.authors} people · ${(Array.isArray(c.networks)?c.networks.filter(n=>typeof n==='string'):[]).map(n=>NETWORK[n]??n).join(', ')}${c.linkedStory?' · linked to a story':''}</summary>
      <ul>${join((Array.isArray(c.top)?c.top.filter(p=>objectOf(p)!==null):[]).map(p=>html`<li>${p.url&&/^https?:\/\//.test(p.url)?html`<a href="${p.url}">${postLabel(p)}</a>`:postLabel(p)}</li>`))}</ul>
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
    return /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(token)?`${prefix}/f/${token}"`:whole;
  });
}
/** The pieces of the trace that say how scores are put together. */
function whyContextOf(trace:unknown):WhyContext {
  const row=objectOf(trace)??{};
  return {weights:objectOf(row.weights) as WhyContext['weights']??undefined,coverageWeight:typeof row.coverageWeight==='number'?row.coverageWeight:undefined,
    socialWeight:typeof row.socialWeight==='number'?row.socialWeight:undefined,sectionWeights:objectOf(row.sectionWeights) as Record<string,number>??undefined};
}
/** The index entries grouped by section, in the edition's order, each group closed: forty-odd rows would be a page of their own. */
const indexGroups=(stories:WhyStory[]):Array<[string,WhyStory[]]>=>{
  const groups=new Map<string,WhyStory[]>();
  for(const story of stories)groups.set(story.section??'Stories',[...(groups.get(story.section??'Stories')??[]),story]);
  return [...groups];
};
const sectionOrderOf=(trace:unknown):string[]=>{const order=objectOf(trace)?.sectionOrder;return Array.isArray(order)?order.filter((n):n is string=>typeof n==='string'):[];};
const plural=(n:number,one:string,many:string)=>`${n} ${n===1?one:many}`;
const LEGACY_DAY=/^\s*<h2>(?:Hacker News — )?\d{4}-\d{2}-\d{2}<\/h2>\s*/;
/**
 * The stored edition, ready for the page. Stored editions carry absolute feedback links; they are made relative.
 * An edition from the current renderer has web-only slots (HTML comments) that are filled from the trace:
 * each lead's "Why is this here?", the "Why?" link on each brief, and the index entry in the contents.
 * One from the older renderer has no slots: it loses its repeated day heading, and every story shown gets an index entry instead.
 */
export function editionContent(stored:string,feedbackBase:string,stories:WhyStory[],why:WhyContext,sectionOrder:string[]=[]):{html:string;modern:boolean;index:WhyStory[]} {
  // Only our escaped, CSS-free edition renderer writes this HTML. Also cover editions built before v5.1.
  let out=stored.replace(/<a\b([^>]*?)>/g,(_tag,attrs:string)=>`<a${localFeedbackHref(attrs.replace(/\srel="[^"]*"/g,''),feedbackBase)} rel="noopener noreferrer">`);
  const modern=out.startsWith(EDITION_MARKUP);
  const byId=new Map(stories.map(story=>[story.itemId,story]));
  const withWhy=new Set<string>();
  if(modern){
    out=out.replace(/<!--lf:why:([0-9a-f-]{36})-->/g,(_m,id:string)=>{const story=byId.get(id);if(!story)return '';withWhy.add(id);return whyDisclosure(story,why).value;});
    out=out.replace(/<!--lf:why-link:([0-9a-f-]{36})-->/g,(_m,id:string)=>{const story=byId.get(id);return story&&story.decision==='brief'?whyLink(story).value:'';});
    out=out.replace(TODAY_MARKER,'<p><a class="btn btn--primary" href="/today">See how each step of the run went</a></p>');
  } else out=out.replace(LEGACY_DAY,'');
  const place=(story:WhyStory)=>{const at=sectionOrder.indexOf(story.section??'');return at<0?sectionOrder.length:at;};
  const index=stories.filter(story=>(story.decision==='brief'||story.decision==='lead')&&!withWhy.has(story.itemId)).sort((a,b)=>place(a)-place(b));
  out=out.replace(WHY_INDEX_MARKER,index.length?'<li><a href="#why"><span>Why these stories?</span></a></li>':'');
  return {html:out,modern,index};
}
interface FeedToken {id:string;name:string;created_at:Date;last_used_at:Date|null;revoked_at:Date|null}
export function editionsRoutes(app:Hono<UiEnv>,ctx:UiContext):void {
  leftOutRoutes(app,ctx);
  const scoped=<T>(s:Session,fn:Parameters<typeof withUserScope<T>>[3])=>withUserScope(ctx.appDb,s.userId,s.workspaceId,fn);
  app.get('/editions',async c=> {
    const session=c.get('session'); const zone=await workspaceZone(ctx,session);
    const rows=(await scoped(session,db=>sql<EditionRow>`select id,kind,period,title,updated_at,trace from edition
      where workspace_id=${session.workspaceId} order by period desc,updated_at desc`.execute(db))).rows;
    return c.html(page('Editions',html`<p><a href="/sources/feed-reader">Read in a feed reader</a></p>
      ${rows.length?html`<ul class="rows">${join(rows.map(row=>html`<li><a class="rows__name" href="/editions/${row.id}">${editionName(row.kind,row.period,row.title)}</a><span class="rows__facts">
        <span>Built <time datetime="${new Date(row.updated_at).toISOString()}">${momentInWords(row.updated_at,zone)}</time></span> <span class="num">${plural(editionStories(row.trace).filter(s=>s.decision==='lead').length,'lead','leads')}</span></span></li>`))}</ul>`:
        html`<div class="notice"><p>No editions yet.</p><p class="actions"><a class="btn btn--primary" href="/today">Make one on Today</a></p></div>`}`,session));
  });
  app.get('/editions/:id',async c=> {
    const session=c.get('session'); const zone=await workspaceZone(ctx,session);
    const row=(await scoped(session,db=>sql<EditionRow>`select * from edition where id::text=${c.req.param('id')}
      and workspace_id=${session.workspaceId}`.execute(db))).rows[0];
    if(!row)throw new UiNotFound();
    const previous=(await scoped(session,db=>sql<{id:string;period:string}>`select id,period from edition where workspace_id=${session.workspaceId}
      and kind=${row.kind} and period<${row.period} order by period desc limit 1`.execute(db))).rows[0];
    const stories=editionStories(row.trace) as unknown as WhyStory[];
    const why=whyContextOf(row.trace);
    const content=editionContent(row.html??'',new URL(ctx.config.publicBaseUrl).href.replace(/\/+$/,'')+'/f/',stories,why,sectionOrderOf(row.trace));
    const name=editionName(row.kind,row.period,row.title);
    const notes=html`${groupingSection(editionGrouping(row.trace))}${editionHasSocial(row.trace)?socialSection(editionSocial(row.trace),zone):html``}`;
    const built=timeInZone(row.updated_at,zone);
    // `?why=` is the no-script way to a "Why?" link's entry: that group and entry are rendered open.
    const whyParam=c.req.query('why');const openWhy=whyParam&&/^[0-9a-f-]{36}$/.test(whyParam)?whyParam:'';
    const masthead=html`<div class="masthead"><div class="nameplate"><a class="nameplate__title" href="/today">${raw(LOGO)}<span>Lightcone Forest</span></a></div>
      <div class="dateline"><p class="dateline__prev">${previous?html`<a href="/editions/${previous.id}"><span aria-hidden="true">←</span>&nbsp;${shortDayInWords(previous.period)}</a>`:html``}</p>
      <h1><span class="sr">${row.kind==='daily'?'Daily edition':name}, </span>${dayInWords(row.period)}</h1>
      <p class="dateline__stats">Built <time datetime="${new Date(row.updated_at).toISOString()}">${built}</time></p></div></div>`;
    return c.html(page(name,html`${masthead}<article class="edition${content.modern?'':' edition--legacy'}" id="edition">${raw(content.html)}</article>
      ${content.index.length?html`<section id="why" class="why-index" aria-labelledby="why-h"><h2 id="why-h" class="section-title"><span>Why these stories?</span>
        <span class="label">${content.modern?'One entry for each story in brief. Lead stories carry theirs.':'One entry for each story shown.'}</span></h2>
        ${join(indexGroups(content.index).map(([name,list])=>html`<details class="why-group"${openWhy&&list.some(story=>story.itemId===openWhy)?raw(' open'):raw('')}><summary><span dir="auto">${name}</span> <span class="muted">(${list.length})</span></summary>${join(list.map(story=>whyEntry(story,why,story.itemId===openWhy)))}</details>`))}</section>`:html``}
      ${notes.value?html`<details class="trace"><summary>How this edition was built</summary>${notes}</details>`:html``}
      <p class="edition-links">${content.modern?html``:html`<a href="/editions/${row.id}/left-out">What was left out</a> `}<a href="/editions">All editions</a></p>`,session,false,'edition'));
  });
  const tokens=(s:Session)=>scoped(s,async db=>(await sql<FeedToken>`select id,name,created_at,last_used_at,revoked_at from api_token
    where workspace_id=${s.workspaceId} and user_id=${s.userId} and scopes=array['feed']::text[] order by created_at desc`.execute(db)).rows);
  const render=async(s:Session,token?:string,error?:string)=> {
    const zone=await workspaceZone(ctx,s);
    const list=await tokens(s);
    const rows=list.map(t=>html`<li class="manage-row${t.revoked_at?' manage-row--ended':''}">
      <div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${t.name}</span>${t.revoked_at?html`<span class="badge badge--skip">Revoked</span>`:html`<span class="badge badge--done">Active</span>`}</div>
      <div class="manage-row__value"><span>Created ${localTime(t.created_at,zone)}</span><span>${t.last_used_at?html`Last read ${localTime(t.last_used_at,zone)}`:html`Not read yet`}</span>${t.revoked_at?html`<span>Revoked</span>`:html``}</div></div>
      <div class="manage-row__actions">${t.revoked_at?html``:html`<a class="btn btn--danger btn--sm" aria-label="Revoke ${t.name}" data-confirm href="/feed-reader/${t.id}/revoke">Revoke</a>`}</div>
    </li>`);
    return page('Read in a feed reader',html`${sourcesSubnav('feed-reader')}
    <p>Create a reader link to read this workspace’s editions in your feed reader. Each link works like a password, so keep it private.</p>
    ${token?html`<section class="section" aria-labelledby="copy-links"><h2 id="copy-links">Copy your links now</h2><p>These links are shown only once.</p>
      <p>Atom: <a id="atom-url" href="${new URL(`/feeds/${token}/editions.atom`,ctx.config.publicBaseUrl).href}"><code class="mono">${new URL(`/feeds/${token}/editions.atom`,ctx.config.publicBaseUrl).href}</code></a></p>
      <p>JSON: <a id="json-url" href="${new URL(`/feeds/${token}/editions.json`,ctx.config.publicBaseUrl).href}"><code class="mono">${new URL(`/feeds/${token}/editions.json`,ctx.config.publicBaseUrl).href}</code></a></p>
      <p><a href="/sources/feed-reader">Done</a></p></section>`:html``}
    ${notices(error?{errors:{name:error}}:{})}
    <section class="section" aria-labelledby="readers-heading"><h2 id="readers-heading">Readers</h2>
      ${list.length?html`<ul class="manage-list">${join(rows)}</ul>`:html`<div class="notice"><p>No feed reader links yet. Create one to read editions in your feed reader.</p><p class="actions"><a class="btn btn--text btn--sm" href="#new-reader">Create reader links</a></p></div>`}
    </section>
    <section class="section" id="new-reader" aria-labelledby="new-reader-heading"><h2 id="new-reader-heading">Create reader links</h2>
    <form class="stack" data-swap="#main" method="post" action="/sources/feed-reader">${hiddenCsrf(s)}<div class="field"><label for="name">Reader name</label><input id="name" name="name" required maxlength="100" ${error?html`aria-invalid="true" aria-describedby="name-error"`:html``}>${error?html`<p class="field__error" id="name-error">${error}</p>`:html``}</div><div class="actions"><button class="btn btn--primary">Create reader links</button></div></form></section>`,s); };
  app.get('/feed-reader', c => c.redirect('/sources/feed-reader', 303));
  app.get('/sources/feed-reader', async c => c.html(await render(c.get('session'))));
  app.post('/sources/feed-reader', async c => {
    const session=c.get('session'),name=formText(c.get('form'),'name').trim();
    if(!name||name.length>100)return c.html(await render(session,undefined,'Enter a reader name of 1–100 characters.'),400);
    return c.html(await render(session,await ctx.actions.createFeedToken(session,name)));
  });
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
    return c.html(page(`Revoke ${token.name}?`,html`<div class="confirm"><p>Its feed links will stop working.</p>
      <form data-swap="#main" method="post">${hiddenCsrf(session)}<button class="btn btn--danger">Confirm revoke</button></form>
      <a class="btn btn--text" href="/sources/feed-reader">Keep reader</a></div>`,session,false,'narrow'));
  });
  app.post('/feed-reader/:id/revoke',async c=> {
    const session=c.get('session');
    const result=await scoped(session,db=>sql`update api_token set revoked_at=coalesce(revoked_at,now()),updated_at=now()
      where id::text=${c.req.param('id')} and workspace_id=${session.workspaceId} and user_id=${session.userId}
      and scopes=array['feed']::text[] returning id`.execute(db));
    if(!result.rows.length)throw new UiNotFound();
    return c.redirect('/sources/feed-reader',303);
  });
}
