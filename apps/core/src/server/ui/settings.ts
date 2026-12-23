import { localTime } from './time.ts';
import type { Hono } from 'hono';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import type { Session } from '../../login-auth.ts';
import { withUserScope } from '../../db/scope.ts';
import { SETTING_KEYS, getSetting, settingDefault, setSetting, validateSetting } from '../../edition/settings.ts';
import { validateDay } from '../../edition/window.ts';
import { sourceRows, type SourceRow } from './sources.ts';
import { DEFAULT_FEED_WEIGHTS } from '../../signals/load.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, raw, join, page, notices, invalid, fieldError, callout, settingsSubnav, type Html } from './html.ts';
import { UiNotFound } from './system-actions.ts';
import { plainMailFailure } from '../../mail/send.ts';

export const labels: Record<string,string> = {
  'interests.min_support':'Minimum supporting clicks','interests.cluster_threshold':'Click grouping closeness',
  'interests.grounding_floor':'Wording grounding floor','interests.match_threshold':'Interest and conflict closeness',
  'edition.word_budget':'Word budget','edition.min_leads':'Minimum leads','edition.max_leads':'Maximum leads',
  'edition.style':'Writing style','edition.show_theme_links':'Show theme links','edition.timezone':'Time zone',
  'edition.weight.engagement':'Engagement weight','edition.weight.story':'Story preference weight',
  'edition.weight.theme':'Theme preference weight','scoring.min_similarity':'Minimum similarity','scoring.coverage':'Coverage weight',
  'edition.section_weights':'Section weights','edition.section_order':'Section order',
  'social.bluesky':'Use Bluesky','social.mastodon':'Use Mastodon','social.feed_weights':'Feed weights','social.feed_kind_weights':'Feed kind weights',
  'social.match_threshold':'Match threshold','social.match_band':'Model check band','social.cluster_threshold':'Topic grouping threshold',
  'social.min_cluster_authors':'Minimum people per topic','social.mute_threshold':'Mute closeness','social.text_mute_threshold':'Imported mute closeness','edition.social_topics_max':'Topics to show',
  'edition.summary':'Write a summary paragraph','edition.summary_words':'Summary length (words)','scoring.social':'Social weight',
  'edition.widely_covered':'Widely covered from (sources)','grouping.title_overlap':'Title overlap','grouping.meaning_threshold':'Same-story threshold',
  'grouping.meaning_band':'Model check band (grouping)','grouping.max_hours':'Time limit (hours)','grouping.model_checks':'Model checks per build',
};
const BOOLEAN_KEYS = ['edition.show_theme_links','social.bluesky','social.mastodon','edition.summary'];
const INTEGER_KEYS = ['interests.min_support','edition.word_budget','edition.min_leads','edition.max_leads','social.min_cluster_authors','edition.social_topics_max','edition.summary_words',
  'edition.widely_covered','grouping.model_checks'];
const KIND_LABELS: Record<string,string> = {following:'Following',home:'Home timeline',list:'Lists',custom:'Custom feeds',hashtag:'Hashtags'};
const RECORD_KEYS = ['social.feed_kind_weights','edition.section_weights','edition.section_order','social.feed_weights'];
// Plain-words versions of the per-key zod rules in edition/settings.ts.
const hints: Record<string,string> = {
  'edition.word_budget':'enter a whole number of at least 50.','edition.min_leads':'enter a whole number of at least 1.',
  'edition.max_leads':'enter a whole number of at least 1.','edition.style':'choose Editorial or Bullets.',
  'edition.timezone':'choose a time zone from the list.','scoring.min_similarity':'enter a number from 0 to 1.',
  'social.match_threshold':'enter a number from 0 to 1.','social.match_band':'enter a number from 0 to 1.',
  'social.cluster_threshold':'enter a number from 0 to 1.','social.mute_threshold':'enter a number from 0 to 1.','social.text_mute_threshold':'enter a number from 0 to 1.','social.min_cluster_authors':'enter a whole number from 1 to 100.',
  'edition.social_topics_max':'enter a whole number from 0 to 10.','edition.summary_words':'enter a whole number from 20 to 400.',
  'edition.widely_covered':'enter a whole number from 2 to 50.','grouping.title_overlap':'enter a number from 0.5 to 1.',
  'grouping.meaning_threshold':'enter a number from 0 to 1.','grouping.meaning_band':'enter a number from 0 to 1.',
  'grouping.max_hours':'enter a number of hours from 1 to 336.','grouping.model_checks':'enter a whole number from 0 to 200.',
};
const PAGE_KEYS = SETTING_KEYS;
function friendlyError(key: string): string { return `${labels[key]}: ${hints[key] ?? 'enter a number of 0 or more.'}`; }
/** JSON with object keys sorted, so reordering a record is not a change. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ?
    Object.fromEntries(Object.entries(v as Record<string,unknown>).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) : v);
}
export function actualSections(rows: SourceRow[]): string[] {
  return [...new Set([
    ...rows.filter(r=>r.kind==='hn'&&!r.ended_at).map(()=>'Hacker News'),
    ...rows.filter(r=>r.kind==='rss'&&!r.ended_at).map(r=>r.folder||'Feeds'),
    ...rows.filter(r=>r.platform==='reddit'&&!r.ended_at).map(()=>'Reddit'),
    ...rows.filter(r=>r.platform==='email'&&!r.ended_at).map(()=>'Newsletters'),
  ])];
}
export function yesterdayInZone(timezone: string, now = new Date()): string {
  const parts=new Intl.DateTimeFormat('en',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  const part=(name:string)=>parts.find(p=>p.type===name)!.value;
  const date=new Date(`${part('year')}-${part('month')}-${part('day')}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate()-1);return date.toISOString().slice(0,10);
}
function orderedSections(rows: SourceRow[], values: Record<string,unknown>): string[] {
  const actual=actualSections(rows);const order=values['edition.section_order'] as string[];
  return [...new Set([...order,...actual])].filter(name=>actual.includes(name));
}
async function loadValues(db: Kysely<Database>,workspace: string): Promise<Record<string,unknown>> {
  const values: Record<string,unknown>={};
  for(const key of PAGE_KEYS) values[key]=await getSetting(db,workspace,key);
  return values;
}
async function change(db: Kysely<Database>, session: Session, key: string, value: unknown): Promise<void> {
  const old=await getSetting(db,session.workspaceId,key);
  if(canonical(old)===canonical(value)) return;
  await setSetting(db,session.workspaceId,key,value);
  await sql`insert into setting_change(workspace_id,user_id,key,old_value,new_value)
    values (${session.workspaceId},${session.userId},${key},${JSON.stringify(old)}::jsonb,${JSON.stringify(value)}::jsonb)`.execute(db);
}
function resetButton(key: string, label: string, show = true): Html {
  return show ? html`<button class="btn btn--text btn--sm" name="reset" value="${key}" formnovalidate aria-label="Reset ${label} to default">Reset to default</button>` : html``;
}

export function settingsRoutes(app: Hono<UiEnv>,ctx: UiContext): void {
  const socialFeeds=async(session:Session)=>{
    const list=await ctx.actions.socialList(session);const network=new Map(list.accounts.map(a=>[a.id,a.network]));
    return list.feeds.map(f=>({id:f.id,title:f.title,kind:f.kind,network:network.get(f.credential_id) ?? 'bluesky'}));
  };
  const scoped=<T>(session:Session,fn:(db:Kysely<Database>)=>Promise<T>)=>withUserScope(ctx.appDb,session.userId,session.workspaceId,fn);
  app.get('/settings/edition',async c=>{
    const session=c.get('session');const flash=await ctx.auth.takeFlash(session);
    const data=await scoped(session,async db=>({
      values:await loadValues(db,session.workspaceId),rows:await sourceRows(db,session.workspaceId),
      history:(await sql<{key:string;old_value:unknown;new_value:unknown;created_at:Date;handle:string|null;user_id:string|null;reason:string|null}>`
        select ch.key,ch.old_value,ch.new_value,ch.created_at,u.handle,ch.user_id,ch.reason from setting_change ch left join app_user u on u.id=ch.user_id
        where ch.workspace_id=${session.workspaceId} order by ch.created_at desc,ch.id limit 12`.execute(db)).rows,
      // One row per muted title (repeated mutes of the same topic collapse); Unmute ends them all.
      mutes:(await sql<{id:string;title:string;created_at:Date}>`select * from (select distinct on (theme_text) id,theme_text as title,created_at
        from preference_event where workspace_id=${session.workspaceId} and kind='mute_topic' and undone_at is null
        order by theme_text,created_at desc) events union all select id,text as title,created_at from text_mute
        where workspace_id=${session.workspaceId} and retired_at is null`.execute(db)).rows,
    }));
    const values=data.values;const errors=flash.errors ?? {};const sections=orderedSections(data.rows,values);
    const feeds=await socialFeeds(session);
    const field=(key:string):Html=>{
      const value=flash.values?.[key] ?? values[key]; const label=labels[key]!;
      const changed=canonical(value)!==canonical(settingDefault(key));
      let input:Html;
      if(key==='edition.style') input=html`<select id="${key}" name="${key}" ${invalid(key,errors)}>${join(['editorial','bullets'].map(v=>html`<option value="${v}" ${v===value?html`selected`:html``}>${v==='editorial'?'Editorial':'Bullets'}</option>`))}</select>`;
      else if(key==='edition.timezone') {
        const zones=[...new Set(['UTC',...Intl.supportedValuesOf('timeZone'),String(value)])].sort();
        input=html`<select id="${key}" name="${key}" ${invalid(key,errors)}>${join(zones.map(v=>html`<option value="${v}" ${v===value?html`selected`:html``}>${v}</option>`))}</select>`;
      } else if(BOOLEAN_KEYS.includes(key)) return html`<div class="field"><label class="choice" for="${key}"><input id="${key}" name="${key}" type="checkbox" value="true" ${value===true||value==='true'?html`checked`:html``} ${invalid(key,errors)}><span class="choice__title">${label}</span></label>${fieldError(key,errors)}${resetButton(key,label,changed)}</div>`;
      else input=html`<input id="${key}" name="${key}" type="number" value="${value}" step="${INTEGER_KEYS.includes(key)?'1':'any'}" required ${invalid(key,errors,key==='edition.word_budget'?`${key}-hint`:undefined)}>`;
      const hint=key==='edition.word_budget'&&Number.isFinite(Number(value))&&Number(value)>0?html`<p class="hint" id="${key}-hint">About ${Math.max(1,Math.ceil(Number(value)/230))} minutes at this budget.</p>`:html``;
      return html`<div class="field"><label for="${key}">${label}</label>${input}${fieldError(key,errors)}${hint}${resetButton(key,label,changed)}</div>`;
    };
    const weights=values['edition.section_weights'] as Record<string,number>;
    const feedWeights=values['social.feed_weights'] as Record<string,number>;
    const storedOrder=Array.isArray(values['edition.section_order'])?values['edition.section_order'] as string[]:[];
    const day=flash.values?.day ?? flash.previewDay ?? yesterdayInZone(String(values['edition.timezone']));
    const preview=flash.previewDay ? await ctx.actions.preview(session,flash.previewDay) : undefined;
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    const usage = await ctx.actions.usageView(session);
    const editionMail = await ctx.actions.editionMailSettings(session);
    return c.html(page('Edition settings',html`${settingsSubnav(session, 'edition', { readerSchedules, usage: !!usage })}${notices(flash)}
      <form class="manage-form" id="edition-top" data-swap="#main" method="post" action="/settings/edition">${hiddenCsrf(session)}
      <fieldset><legend>Length</legend>${field('edition.word_budget')}${field('edition.min_leads')}${field('edition.max_leads')}<p class="small muted">A tight budget may produce fewer leads than the minimum.</p></fieldset>
      <fieldset><legend>Style</legend>${field('edition.style')}${field('edition.show_theme_links')}</fieldset>
      <fieldset id="edition.section_weights"><legend>Sections</legend>
      <input type="hidden" name="edition.section_order" value="${JSON.stringify(sections)}">
      ${sections.length?html`<ul class="manage-list"><li class="manage-row manage-row--head" aria-hidden="true"><span class="manage-row__name">Section</span><span class="manage-row__value">Weight</span></li>
      ${join(sections.map((name,i)=>html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${name}</span></div>
        <div class="manage-row__value"><div class="field"><label for="section-weight-${i}">Weight for ${name}</label><input id="section-weight-${i}" name="weight:${name}" type="number" min="0" step="any" required value="${flash.values?.[`weight:${name}`] ?? weights[name] ?? 1}" ${invalid(`section-weight-${i}`,errors)}>${fieldError(`section-weight-${i}`,errors)}</div></div></div>
        <div class="manage-row__actions">${resetButton(`section:${name}`,`weight for ${name}`,weights[name]!==undefined)}
        <button class="btn btn--sm" name="order" value="up:${i}" ${i===0?html`disabled`:html``} aria-label="Move ${name} up">↑ Up</button>
        <button class="btn btn--sm" name="order" value="down:${i}" ${i===sections.length-1?html`disabled`:html``} aria-label="Move ${name} down">↓ Down</button></div></li>`))}</ul>`:html`<div class="notice"><p>No sections yet. Add a feed or subscribe to Hacker News to create sections.</p><p class="actions"><a class="btn btn--text btn--sm" href="/sources">Open Sources</a></p></div>`}
      ${fieldError('edition.section_weights',errors)}${resetButton('edition.section_weights','section weights',Object.keys(weights).length>0)}
      <div id="edition.section_order">${fieldError('edition.section_order',errors)}${resetButton('edition.section_order','section order',storedOrder.length>0)}</div></fieldset>
      <fieldset><legend>Schedule</legend>${field('edition.timezone')}</fieldset>
      <fieldset id="social.feed_weights"><legend>Social signals</legend>
      <p>Bluesky and Mastodon posts from the people you follow add reactions to stories, a few topics and a summary paragraph. Switching a network off keeps fetching its posts but leaves them out of the edition.</p>
      ${field('social.bluesky')}${field('social.mastodon')}${field('edition.summary')}${field('edition.summary_words')}${field('edition.social_topics_max')}${field('scoring.social')}
      ${feeds.length?html`<h2 class="manage-subhead">Feed weights</h2><ul class="manage-list">${join(feeds.map((f,i)=>html`<li class="manage-row">
        <div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${f.title}</span></div><div class="manage-row__value"><span>${f.network==='bluesky'?'Bluesky':'Mastodon'}</span><span>${f.kind}</span></div></div>
        <div class="manage-row__actions"><div class="field"><label for="feed-weight-${i}">Weight for ${f.title}</label><input id="feed-weight-${i}" name="feedweight:${f.id}" type="number" min="0" max="10" step="any" placeholder="${(values['social.feed_kind_weights'] as Record<string,number>)[f.kind] ?? DEFAULT_FEED_WEIGHTS[f.kind as keyof typeof DEFAULT_FEED_WEIGHTS] ?? 0}" value="${flash.values?.[`feedweight:${f.id}`] ?? feedWeights[f.id] ?? ''}" ${invalid(`feed-weight-${i}`,errors)}>${fieldError(`feed-weight-${i}`,errors)}</div>${resetButton(`feed:${f.id}`,`weight for ${f.title}`,feedWeights[f.id]!==undefined)}</div>
      </li>`))}</ul><p class="small muted">Leave a weight empty to use the default for its kind of feed. 0 leaves the feed out.</p>`:html`<div class="notice"><p>No Bluesky or Mastodon feeds yet.</p><p class="actions"><a class="btn btn--text btn--sm" href="/sources/social">Connect an account on Social</a></p></div>`}
      ${fieldError('social.feed_weights',errors)}
      <fieldset id="social.feed_kind_weights"><legend>Default weight by kind of feed</legend><div class="manage-list">${join(Object.entries(values['social.feed_kind_weights'] as Record<string,number>).map(([kind,weight])=>html`<div class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${KIND_LABELS[kind] ?? kind}</span></div></div><div class="manage-row__actions"><div class="field"><label for="kindweight-${kind}">${KIND_LABELS[kind] ?? kind} weight</label><input id="kindweight-${kind}" name="kindweight:${kind}" type="number" min="0" max="10" step="any" required value="${weight}" ${invalid('social.feed_kind_weights',errors)}></div></div></div>`))}</div>${fieldError('social.feed_kind_weights',errors)}
      <p class="small muted">A feed without its own weight uses the weight for its kind. These travel in a filter file; per-feed weights do not.</p></fieldset>
      <details class="disclosure" ${Object.keys(errors).some(k=>k.startsWith('social.'))?html`open`:html``}><summary>Matching (advanced)</summary>
      ${join(['social.match_threshold','social.match_band','social.cluster_threshold','social.min_cluster_authors','social.mute_threshold','social.text_mute_threshold'].map(field))}
      <p>Posts at or above the match threshold are matched to a story by meaning; posts within the band below it are matched only if the model agrees. A topic at least as close as the mute closeness to a muted topic is hidden; raise it to hide less. Mutes imported from a filter file have only a title, so they use the imported mute closeness instead.</p></details>
      </fieldset>
      <fieldset><legend>Grouping</legend>
      <p>The same story from several sources is shown once, with the other sources linked. Stories from enough sources say they were widely covered.</p>
      ${field('edition.widely_covered')}
      <details class="disclosure" ${Object.keys(errors).some(k=>k.startsWith('grouping.'))?html`open`:html``}><summary>Grouping (advanced)</summary>
      ${join(['grouping.title_overlap','grouping.meaning_threshold','grouping.meaning_band','grouping.max_hours','grouping.model_checks'].map(field))}
      <p>Titles group when this share of their distinctive words match, with the same numbers. Stories at or above the same-story threshold (by meaning, compared within the day) group; within the band below it they group only if the model agrees. Lower thresholds merge more, and a wrong merge hides a story.</p></details>
      </fieldset>
      <details class="disclosure" ${Object.keys(errors).some(k=>k.startsWith('scoring.')||k.startsWith('edition.weight.'))?html`open`:html``}><summary>Ranking (advanced)</summary><fieldset><legend>Ranking weights</legend>
      ${join(['edition.weight.engagement','edition.weight.story','edition.weight.theme','scoring.coverage','scoring.min_similarity'].map(field))}</fieldset></details>
      <details class="disclosure"><summary>Interest proposals (advanced)</summary><p>Minimum support keeps small groups as clicks. Similarity settings depend on your embedding model; higher values require closer matches.</p>${join(['interests.min_support','interests.cluster_threshold','interests.grounding_floor','interests.match_threshold'].map(field))}</details>
      <div class="actions"><button class="btn btn--primary">Save settings</button></div></form>
      <section class="section" id="edition-mail" aria-labelledby="edition-mail-heading"><h2 id="edition-mail-heading">Editions by email</h2>
      ${editionMail ? html`<p>Get each new scheduled edition by email, sent to ${editionMail.email}. Manual builds are not sent by email.</p>
      ${editionMail.errorCode ? html`<div id="edition-mail-error">${callout('warn', html`<p>Edition email was turned off: ${plainMailFailure(editionMail.errorCode)}</p>
      ${editionMail.canEnable ? html`<div class="actions"><form method="post" action="/settings/edition/email">${hiddenCsrf(session)}<input type="hidden" name="enabled" value="1"><button class="btn" type="submit">Turn edition email back on</button></form></div>` : html``}`, 'status')}</div>` : html``}
      <form data-swap="#main" method="post" action="/settings/edition/email">${hiddenCsrf(session)}
      <div class="field"><label class="choice" for="edition-mail-enabled"><input id="edition-mail-enabled" name="enabled" type="checkbox" value="1" ${editionMail.enabled ? html`checked` : html``} ${editionMail.canEnable ? html`` : html`disabled`} aria-describedby="edition-mail-reason"><span class="choice__title">Send each new edition by email</span></label>
      <p class="hint" id="edition-mail-reason">${editionMail.reason ?? 'Edition mail has no tracking pixels or images, and links go straight to the site.'}</p></div>
      <div class="actions"><button class="btn" ${editionMail.canEnable ? html`` : html`disabled`}>Save email setting</button></div></form>` : html``}
      </section>
      <section class="section"><h2>Preview</h2><p>Uses saved settings and existing enrichments. No fetching, model calls or edition is saved. Links are plain text.</p>
      <form class="manage-inline-form" data-swap="#main" method="post" action="/settings/edition/preview">${hiddenCsrf(session)}<div class="field"><label for="day">Edition date</label><input id="day" name="day" type="date" value="${day}" required ${invalid('day',errors)}>${fieldError('day',errors)}</div><button class="btn">Build preview</button></form>
      ${flash.previewDay?html`<div class="preview edition">${preview?raw(preview):html`<div class="notice"><p>No stories are available for this date. Try another date.</p><p class="actions"><a class="btn btn--text btn--sm" href="#day">Choose another date</a></p></div>`}</div>`:html``}</section>
      <section class="section" id="muted-topics" aria-labelledby="muted-heading"><h2 id="muted-heading">Muted topics</h2>
      <p>A muted topic, and topics close to it, no longer appear under “Among people you follow”. Muting never changes how stories are ranked.</p>
      ${data.mutes.length?html`<ul class="manage-list">${join(data.mutes.map(m=>html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${m.title}</span></div><div class="manage-row__value"><span>Muted ${localTime(m.created_at,String(values['edition.timezone']))}</span></div></div>
        <div class="manage-row__actions"><form data-swap="#main" method="post" action="/settings/edition/mutes/${m.id}/unmute">${hiddenCsrf(session)}<button class="btn btn--text btn--sm" aria-label="Unmute ${m.title}">Unmute</button></form></div></li>`))}</ul>`
        :html`<div class="notice"><p>No muted topics. Mute a topic from “Among people you follow” in an edition to hide it and close topics.</p><p class="actions"><a class="btn btn--text btn--sm" href="/editions">Open an edition</a></p></div>`}</section>
      <section class="section"><h2>Recent changes</h2>${data.history.length?html`<ul class="manage-list">${join(data.history.map(row=>{const who=row.user_id===null?(row.reason?'Automatic':'Former member'):row.user_id===session.userId?'You':row.handle;return html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${who}: ${labels[row.key] ?? row.key}</span></div><div class="manage-row__value"><span>${localTime(row.created_at,String(values['edition.timezone']))}</span><span>${JSON.stringify(row.old_value)} → ${JSON.stringify(row.new_value)}</span>${row.reason?html`<span>${row.reason}</span>`:html``}</div></div></li>`;}))}</ul>`:html`<div class="notice"><p>No setting changes yet. Save a setting to see its history here.</p><p class="actions"><a class="btn btn--text btn--sm" href="#edition-top">Change a setting</a></p></div>`}</section>`,session));
  });
  app.post('/settings/edition',async c=>{
    const session=c.get('session');const form=c.get('form');const reset=formText(form,'reset');
    const errors:Record<string,string>={};
    const feeds=await socialFeeds(session);
    await scoped(session,async db=>{
      // Serialize changes/history within this workspace, including unset keys.
      await sql`select pg_advisory_xact_lock(hashtextextended(${session.workspaceId},3))`.execute(db);
      const current=await loadValues(db,session.workspaceId);const rows=await sourceRows(db,session.workspaceId);
      const sections=orderedSections(rows,current);
      if(reset) {
        if(PAGE_KEYS.includes(reset)) await change(db,session,reset,settingDefault(reset));
        else if(reset.startsWith('section:')&&sections.includes(reset.slice(8))) {
          const weights={...current['edition.section_weights'] as Record<string,number>};delete weights[reset.slice(8)];
          await change(db,session,'edition.section_weights',weights);
        } else if(reset.startsWith('feed:')) {
          const weights={...current['social.feed_weights'] as Record<string,number>};delete weights[reset.slice(5)];
          await change(db,session,'social.feed_weights',weights);
        }
        return;
      }
      const proposed:Record<string,unknown>={};
      for(const key of PAGE_KEYS.filter(k=>!RECORD_KEYS.includes(k))) {
        const text=formText(form,key);
        const value=BOOLEAN_KEYS.includes(key)?text==='true':typeof settingDefault(key)==='number'?(text.trim()?Number(text):NaN):text;
        const checked=validateSetting(key,value);
        if(!checked.ok) errors[key]=friendlyError(key);else proposed[key]=checked.value;
      }
      const weights:Record<string,number>=Object.create(null) as Record<string,number>;
      sections.forEach((name,i)=>{
        const text=formText(form,`weight:${name}`);const value=text.trim()?Number(text):NaN;
        const checked=validateSetting('edition.section_weights',{[name]:value});
        if(!checked.ok) errors[`section-weight-${i}`]=`Weight for ${name}: enter a number of 0 or more.`;else weights[name]=value;
      });
      proposed['edition.section_weights']=weights;
      // Weights for feeds that no longer exist are dropped; an empty box means the kind's default.
      const feedWeights:Record<string,number>=Object.create(null) as Record<string,number>;
      feeds.forEach((f,i)=>{
        const text=formText(form,`feedweight:${f.id}`).trim();if(!text) return;
        const value=Number(text);const checked=validateSetting('social.feed_weights',{[f.id]:value});
        if(!checked.ok) errors[`feed-weight-${i}`]=`Weight for ${f.title}: enter a number from 0 to 10.`;else feedWeights[f.id]=value;
      });
      proposed['social.feed_weights']={...feedWeights};
      const kinds=Object.fromEntries(Object.keys(DEFAULT_FEED_WEIGHTS).map(kind=>[kind,Number(formText(form,`kindweight:${kind}`)||
        (current['social.feed_kind_weights'] as Record<string,number>)[kind])]));
      const kindCheck=validateSetting('social.feed_kind_weights',kinds);
      if(!kindCheck.ok)errors['social.feed_kind_weights']='Enter feed kind weights from 0 to 10.';else proposed['social.feed_kind_weights']=kindCheck.value;
      let order:unknown;
      try { order=JSON.parse(formText(form,'edition.section_order')); } catch { order=null; }
      const checked=validateSetting('edition.section_order',order);
      if(!checked.ok||!Array.isArray(order)||order.length!==sections.length||new Set(order).size!==sections.length||order.some(n=>!sections.includes(n))) {
        errors['edition.section_order']='The section list changed. Reload the page and try again.';
      } else {
        const move=/^(up|down):(\d+)$/.exec(formText(form,'order'));
        if(move) {const i=Number(move[2]);const j=i+(move[1]==='up'?-1:1);if(i>=0&&i<order.length&&j>=0&&j<order.length) [order[i],order[j]]=[order[j],order[i]];}
        proposed['edition.section_order']=order;
      }
      if(!Object.keys(errors).length) for(const key of PAGE_KEYS) await change(db,session,key,proposed[key]);
    });
    const values=Object.fromEntries(Object.entries(form).filter(([key,value])=>typeof value==='string'&&(PAGE_KEYS.includes(key)||key.startsWith('weight:')||key.startsWith('feedweight:')))) as Record<string,string>;
    for(const key of BOOLEAN_KEYS) values[key]=formText(form,key)==='true'?'true':'false';
    if(Object.keys(errors).length) await ctx.auth.flash(session,{errors,values});
    else await ctx.auth.flash(session,{message:reset?'Default restored.':'Edition settings saved.'});
    return c.redirect('/settings/edition',303);
  });
  app.post('/settings/edition/email',async c=>{
    const session=c.get('session');
    const enabled=formText(c.get('form'),'enabled')==='1';
    const result=await ctx.actions.saveEditionMailSetting(session,enabled);
    if(result.ok) await ctx.auth.flash(session,{message:enabled?'Editions by email are on.':'Editions by email are off.'});
    else await ctx.auth.flash(session,{errors:{'edition-mail-enabled':result.error}});
    return c.redirect('/settings/edition#edition-mail',303);
  });
  app.post('/settings/edition/mutes/:id/unmute',async c=>{
    const session=c.get('session');
    const done=await scoped(session,async db=>{
      const mute=(await sql<{title:string}>`select theme_text as title from preference_event where id::text=${c.req.param('id')}
        and workspace_id=${session.workspaceId} and kind='mute_topic' union all select text as title from text_mute where workspace_id=${session.workspaceId} and id::text=${c.req.param('id')}`.execute(db)).rows[0];
      if(!mute)return null;
      await sql`update preference_event set undone_at=now() where workspace_id=${session.workspaceId} and user_id=${session.userId}
        and kind='mute_topic' and theme_text=${mute.title} and undone_at is null`.execute(db);
      await sql`update text_mute set retired_at=now() where workspace_id=${session.workspaceId} and text=${mute.title} and retired_at is null`.execute(db);
      return mute.title;
    });
    if(done===null)throw new UiNotFound();
    await ctx.auth.flash(session,{message:`Unmuted “${done}”. Topics like it can appear again from the next edition you build.`});
    // From an edition's left-out page (M8), go back there; nothing else is a valid destination.
    const back=formText(c.get('form'),'back');
    return c.redirect(/^\/editions\/[0-9a-f-]{36}\/left-out$/.test(back)?back:'/settings/edition#muted-topics',303);
  });
  app.post('/settings/edition/preview',async c=>{
    const session=c.get('session');const day=formText(c.get('form'),'day');
    try {validateDay(day);await ctx.auth.flash(session,{previewDay:day});}
    catch {await ctx.auth.flash(session,{errors:{day:'Enter a valid date.'},values:{day:day.slice(0,10)}});}
    return c.redirect('/settings/edition',303);
  });
}
