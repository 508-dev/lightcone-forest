import { localTime, workspaceZone } from './time.ts';
import { dayInWords, shortDayInWords, editionName, momentInWords, timeInZone } from '../../edition/day.ts';
import { EDITION_MARKUP, LEGACY_EDITION_MARKUP, TODAY_MARKER, WHY_INDEX_MARKER, HOW_MARKER } from '../../edition/render.ts';
import { adaptStoredEdition } from './edition-adapt.ts';
import { whyDisclosure, whyEntry, whyLink, type WhyContext, type WhyStory } from './edition-why.ts';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Session } from '../../login-auth.ts';
import { withUserScope } from '../../db/scope.ts';
import { type UiEnv, type UiContext, formText, hiddenCsrf } from './context.ts';
import { html, join, raw, page, notices, LOGO, sourcesSubnav, type Html } from './html.ts';
import { UiNotFound } from './system-actions.ts';
import { leftOutRoutes } from './left-out.ts';
import { editionMeta } from './today.ts';
import { yesterdayInZone } from './settings.ts';
import { SOCIAL_PLATFORM_LABELS } from '../../social/types.ts';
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
interface EditionListRow {id:string;kind:string;period:string;title:string;updated_at:Date;trace:unknown;stats:string[]|null}
const objectOf=(value:unknown):Record<string,unknown>|null=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;
export const editionStories=(trace:unknown):StoryTrace[]=>{
  const stories=objectOf(trace)?.stories;
  return Array.isArray(stories)?stories.filter((story):story is StoryTrace=>objectOf(story)!==null):[];
};
export const editionSocial=(trace:unknown):SocialTrace|null=>{
  const row=objectOf(trace);if(!row||!('social' in row))return null;
  return objectOf(row.social) as unknown as SocialTrace|null;
};
export const editionHasSocial=(trace:unknown):boolean=>{const row=objectOf(trace);return !!row&&'social' in row;};
export const editionGrouping=(trace:unknown):GroupingTrace|undefined=>objectOf(objectOf(trace)?.grouping) as unknown as GroupingTrace|undefined;
const NETWORK:Record<string,string>=SOCIAL_PLATFORM_LABELS;
const postLabel=(p:{network?:string;handle?:string;text?:string|null})=>`${NETWORK[p.network??'']??p.network??''} @${p.handle??'?'}: ${p.text==null?'(not public; not shown)':p.text.replace(/\s+/g,' ').slice(0,200)}`;
export function groupingSection(g:GroupingTrace|undefined) {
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
export function socialSection(social:SocialTrace|null|undefined,zone:string) {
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
    ${summaryCheck?html`<h3>Summary as built${summaryCheck.fallback?' (template)':''}</h3><p>Checked again against this edition's leads, topics, and networks.</p>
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
    if(href.startsWith(pageBase)){
      const page=/^([0-9a-f-]{36}\/left-out)(#[A-Za-z0-9_-]+)?$/.exec(href.slice(pageBase.length));
      if(page)return `${prefix}/editions/${page[1]}${page[2]??''}"`;
    }
    if(!href.startsWith(feedbackBase))return whole;
    const token=href.slice(feedbackBase.length);
    return /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(token)?`${prefix}/f/${token}"`:whole;
  });
}
/** The pieces of the trace that say how scores are put together. */
export function whyContextOf(trace:unknown):WhyContext {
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
export const sectionOrderOf=(trace:unknown):string[]=>{const order=objectOf(trace)?.sectionOrder;return Array.isArray(order)?order.filter((n):n is string=>typeof n==='string'):[];};
const plural=(n:number,one:string,many:string)=>`${n} ${n===1?one:many}`;
const LEGACY_DAY=/^\s*<h2>(?:Hacker News — )?\d{4}-\d{2}-\d{2}<\/h2>\s*/;
/**
 * The stored edition, ready for the page. Stored editions carry absolute feedback links; they are made relative.
 * An edition from the current renderer has web-only slots (HTML comments) that are filled from the trace:
 * each lead's "Why is this here?", the "Why is this here?" link on each brief, and the index entry in the contents.
 * One from the older renderer has no slots: it loses its repeated day heading, and every story shown gets an index entry instead.
 */
export function editionContent(stored:string,feedbackBase:string,stories:WhyStory[],why:WhyContext,sectionOrder:string[]=[],notes?:Html,canChangeScoring=false):{html:string;modern:boolean;index:WhyStory[];notesPlaced:boolean} {
  // Only our escaped, CSS-free edition renderer writes this HTML. Also cover editions built before v5.1.
  let out=stored.replace(/<a\b([^>]*?)>/g,(_tag,attrs:string)=>`<a${localFeedbackHref(attrs.replace(/\srel="[^"]*"/g,''),feedbackBase)} rel="noopener noreferrer">`);
  const storedV3=out.startsWith(EDITION_MARKUP);
  const modern=storedV3||out.startsWith(LEGACY_EDITION_MARKUP);
  if(modern&&!storedV3)out=adaptStoredEdition(out);
  const byId=new Map(stories.map(story=>[story.itemId,story]));
  const withWhy=new Set<string>();
  if(modern){
    out=out.replace(/<!--lf:why:([0-9a-f-]{36})-->/g,(_m,id:string)=>{const story=byId.get(id);if(!story)return '';withWhy.add(id);return whyDisclosure(story,why,{canChangeScoring}).value;});
    out=out.replace(/<!--lf:why-link:([0-9a-f-]{36})-->/g,(_m,id:string)=>{const story=byId.get(id);return story&&story.decision==='brief'?whyLink(story).value:'';});
    out=out.replace(TODAY_MARKER,'<p><a class="btn btn--primary" href="/today">See how each step of the run went</a></p>');
  } else out=out.replace(LEGACY_DAY,'');
  const notesHtml=notes?.value?`<details class="trace trace--colophon"><summary>Build details</summary>${notes.value}</details>`:'';
  let notesPlaced=false;
  if(out.includes(HOW_MARKER)){
    out=out.replace(HOW_MARKER,()=>notesHtml);
    notesPlaced=Boolean(notesHtml);
  } else if(notesHtml&&/How this edition was made<\/h2>/.test(out)){
    out=out.replace(/(<div><h2[^>]*>How this edition was made<\/h2>[\s\S]*?)(<\/div>)/,(_m,a,b)=>{notesPlaced=true;return a+notesHtml+b;});
  }
  const place=(story:WhyStory)=>{const at=sectionOrder.indexOf(story.section??'');return at<0?sectionOrder.length:at;};
  const index=stories.filter(story=>(story.decision==='brief'||story.decision==='lead')&&!withWhy.has(story.itemId)).sort((a,b)=>place(a)-place(b));
  out=out.replace(WHY_INDEX_MARKER,index.length?'<li><a href="#why"><span>Why these stories?</span></a></li>':'');
  return {html:out,modern,index,notesPlaced};
}
export function editionsRoutes(app:Hono<UiEnv>,ctx:UiContext):void {
  leftOutRoutes(app,ctx);
  const scoped=<T>(s:Session,fn:Parameters<typeof withUserScope<T>>[3])=>withUserScope(ctx.appDb,s.userId,s.workspaceId,fn);
  app.get('/editions',async c=> {
    const session=c.get('session');
    const zone = await workspaceZone(ctx, session);
    const day = yesterdayInZone(zone, ctx.actions.now());
    const active = (await scoped(session, db => sql`select 1 from pipeline_run where workspace_id=${session.workspaceId}
      and day=${day} and status in ('queued','running','cancelling') and 'build' = any(requested_steps) limit 1`.execute(db))).rows.length > 0;
    const rows=(await scoped(session,db=>sql<EditionListRow>`select id,kind,period,title,updated_at,trace,
      regexp_match(html, '<p(?: class="edition__stats")?>([0-9]+) stor(?:y|ies) · about ([0-9]+) minutes?</p>') as stats
      from edition where workspace_id=${session.workspaceId} order by period desc,updated_at desc`.execute(db))).rows;
    const listRows = rows.map(row=>{
      const meta=editionMeta({trace:row.trace,stats:row.stats});
      const title=row.kind==='daily'?dayInWords(row.period):editionName(row.kind,row.period,row.title);
      const noStories=meta.storyCount===0;
      const facts=noStories?html`<span>No stories</span>`:html`${meta.storyCount!==null?html`<span class="num">${plural(meta.storyCount,'story','stories')}</span>`:html``}${meta.minutes!==null?html`<span class="num">about ${plural(meta.minutes,'minute','minutes')}</span>`:html``}`;
      return html`<li class="edition-row${noStories?' edition-row--empty':''}"><a class="rows__name" href="/editions/${row.id}">${title}</a><span class="rows__facts">${facts}</span>${!noStories&&meta.leadTitle?html`<span class="edition-row__lead" dir="auto">${meta.leadTitle}</span>`:html``}</li>`;
    });
    return c.html(page('Editions',html`${rows.length?html`<ul class="rows editions-list">${join(listRows)}</ul>`:
        html`<div class="notice"><p>No editions yet.</p><p class="actions">${active ? html`<button class="btn btn--primary" disabled>Making today’s edition…</button>` : html`<a class="btn btn--primary" href="/today">Make one on Today</a>`}</p>${active ? html`<p role="status">Your edition is being made. Check Today for progress.</p>` : html``}</div>`}
      <p class="small muted editions-foot"><a href="/settings/delivery#feed-reader">Read in a feed reader</a></p>`,session,active&&!rows.length));
  });
  app.get('/editions/:id',async c=> {
    const session=c.get('session'); const zone=await workspaceZone(ctx,session);
    const [row, previous, editionTotals, sourceCounts, packs, social, mailbox, forwarded, isAdmin, quotasOn] = await Promise.all([
      scoped(session,db=>sql<EditionRow>`select * from edition where id::text=${c.req.param('id')}
        and workspace_id=${session.workspaceId}`.execute(db)).then(r => r.rows[0]),
      scoped(session,db=>sql<{id:string;period:string}>`select id,period from edition where workspace_id=${session.workspaceId}
        and kind=(select kind from edition where id::text=${c.req.param('id')} and workspace_id=${session.workspaceId})
        and period<(select period from edition where id::text=${c.req.param('id')} and workspace_id=${session.workspaceId})
        order by period desc limit 1`.execute(db)).then(r => r.rows[0]),
      scoped(session,db=>sql<{id:string;n:number}>`select
        (select id from edition where workspace_id=${session.workspaceId} order by period desc, updated_at desc limit 1) as id,
        (select count(*)::int from edition where workspace_id=${session.workspaceId}) as n`.execute(db)).then(r => r.rows[0] ?? { id: '', n: 0 }),
      scoped(session,db=>sql<{subscriptions:number;devices:number}>`select
        (select count(*)::int from subscription where workspace_id=${session.workspaceId} and ended_at is null) as subscriptions,
        (select count(*)::int from api_token where workspace_id=${session.workspaceId} and revoked_at is null
          and 'ingest' = any(scopes)) as devices`.execute(db)).then(r => r.rows[0] ?? { subscriptions: 0, devices: 0 }),
      ctx.actions.listPacks(session),
      ctx.actions.socialList(session),
      ctx.actions.mailboxInfo(session),
      ctx.actions.hasForwarding(session),
      ctx.actions.isAdmin(session),
      ctx.actions.quotasOn(session),
    ]);
    if(!row)throw new UiNotFound();
    const stories=editionStories(row.trace) as unknown as WhyStory[];
    const why=whyContextOf(row.trace);
    const notes=html`${groupingSection(editionGrouping(row.trace))}${editionHasSocial(row.trace)?socialSection(editionSocial(row.trace),zone):html``}`;
    const canChangeScoring=Boolean(session);
    const content=editionContent(row.html??'',new URL(ctx.config.publicBaseUrl).href.replace(/\/+$/,'')+'/f/',stories,why,sectionOrderOf(row.trace),notes,canChangeScoring);
    const shownCount = stories.filter(s => s.decision === 'lead' || s.decision === 'brief').length;
    const leftOutCount = typeof objectOf(row.trace)?.leftOutCount === 'number' ? Number(objectOf(row.trace)!.leftOutCount) : 0;
    const activeSourceCount = sourceCounts.subscriptions + sourceCounts.devices
      + social.accounts.filter(a => !a.disconnected_at).length
      + (mailbox ? 1 : 0) + (forwarded ? 1 : 0);
    // Thin-edition note for a hosted reader's first few editions (under 5 editions) from one or two quiet sources.
    const showThinNote = !isAdmin && quotasOn && content.modern
      && row.id === editionTotals.id && editionTotals.n < 5
      && shownCount > 0 && shownCount <= 2 && leftOutCount === 0
      && activeSourceCount > 0 && activeSourceCount <= 2;
    const thinNote = showThinNote ? html`<aside class="edition-thin notice notice--info" aria-labelledby="thin-edition-h">
      <h2 id="thin-edition-h">A quiet day for your sources</h2>
      <p>Only ${plural(shownCount, 'story', 'stories')} came in from your ${plural(activeSourceCount, 'source', 'sources')} for this day. ${packs.length ? 'Add a starter pack to bring in more active feeds.' : 'Add a few more feeds under Sources for a fuller edition.'}</p>
      <p class="actions"><a class="btn btn--primary" href="${packs.length ? '/sources#starter-packs' : '/sources'}">${packs.length ? 'Add a starter pack' : 'Add more sources'}</a></p>
    </aside>` : html``;
    const name=editionName(row.kind,row.period,row.title);
    const built=timeInZone(row.updated_at,zone);
    // `?why=` is the no-script way to a "Why is this here?" link's entry: that group and entry are rendered open.
    const whyParam=c.req.query('why');const openWhy=whyParam&&/^[0-9a-f-]{36}$/.test(whyParam)?whyParam:'';
    const masthead=html`<div class="masthead"><div class="nameplate"><a class="nameplate__title" href="/today">${raw(LOGO)}<span>Lightcone Forest</span></a></div>
      <div class="dateline"><p class="dateline__prev">${previous?html`<a href="/editions/${previous.id}"><span aria-hidden="true">←</span>&nbsp;${shortDayInWords(previous.period)}</a>`:html``}</p>
      <h1><span class="sr">${row.kind==='daily'?'Daily edition':name}, </span>${dayInWords(row.period)}</h1>
      <p class="dateline__stats">Built <time datetime="${new Date(row.updated_at).toISOString()}">${built}</time></p></div></div>`;
    return c.html(page(name,html`${masthead}${thinNote}
      <article class="edition${content.modern?'':' edition--legacy'}" id="edition">${raw(content.html)}</article>
      ${content.index.length?html`<section id="why" class="why-index" aria-labelledby="why-h"><h2 id="why-h">Why these stories?</h2>
        <p class="label">${content.modern?'One entry for each story in brief. Lead stories carry theirs.':'One entry for each story shown.'}</p>
        ${join(indexGroups(content.index).map(([name,list])=>html`<details class="why-group"${openWhy&&list.some(story=>story.itemId===openWhy)?raw(' open'):raw('')}><summary><span dir="auto">${name}</span> <span class="muted">(${list.length})</span></summary>${join(list.map(story=>whyEntry(story,why,story.itemId===openWhy,{canChangeScoring})))}</details>`))}</section>`:html``}
      ${notes.value&&!content.notesPlaced?html`<details class="trace"><summary>Build details</summary>${notes}</details>`:html``}
      <p class="edition-links">${content.modern?html``:html`<a href="/editions/${row.id}/left-out">What was left out</a> `}<a href="/editions">All editions</a></p>`,session,false,'edition'));
  });
}
