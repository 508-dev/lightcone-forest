import { localTimeShort } from './time.ts';
import type { Hono } from 'hono';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import type { Session } from '../../login-auth.ts';
import { withUserScope } from '../../db/scope.ts';
import { SETTING_KEYS, getSetting, settingDefault, setSetting, validateSetting } from '../../edition/settings.ts';
import { IANA_TIMEZONES, validateDay } from '../../edition/window.ts';
import { sourceRows, type SourceRow } from './sources.ts';
import { DEFAULT_FEED_WEIGHTS } from '../../signals/load.ts';
import { SOCIAL_PLATFORM_LABELS } from '../../social/types.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, raw, join, page, notices, invalid, fieldError, settingsSubnav, defaultSubmit, type Html } from './html.ts';
import { UiNotFound } from './system-actions.ts';

export const labels: Record<string,string> = {
  'interests.min_support':'Minimum supporting clicks','interests.cluster_threshold':'Click grouping closeness',
  'interests.grounding_floor':'Wording grounding floor','interests.match_threshold':'Interest and conflict closeness',
  'edition.word_budget':'Word budget','edition.min_leads':'Minimum leads','edition.max_leads':'Maximum leads',
  'edition.style':'Writing style','edition.show_theme_links':'Show theme links','edition.timezone':'Time zone',
  'edition.weight.engagement':'Base','edition.weight.story':'Preference',
  'edition.weight.theme':'Interests and themes','scoring.min_similarity':'Minimum similarity','scoring.coverage':'Coverage',
  'edition.section_weights':'Section weights','edition.section_order':'Section order',
  'social.bluesky':'Use Bluesky','social.mastodon':'Use Mastodon','social.instagram':'Use Instagram','social.feed_weights':'Feed weights','social.feed_kind_weights':'Feed kind weights',
  'social.match_threshold':'Match threshold','social.match_band':'Model check band','social.cluster_threshold':'Topic grouping threshold',
  'social.min_cluster_authors':'Minimum people per topic','social.mute_threshold':'Mute closeness','social.text_mute_threshold':'Imported mute closeness','edition.social_topics_max':'Topics to show',
  'edition.summary':'Write a summary paragraph','edition.summary_words':'Summary length (words)','scoring.social':'Social',
  'edition.widely_covered':'Widely covered from (sources)','grouping.title_overlap':'Title overlap','grouping.meaning_threshold':'Same-story threshold',
  'grouping.meaning_band':'Model check band (grouping)','grouping.max_hours':'Time limit (hours)','grouping.model_checks':'Model checks per build',
};
const BOOLEAN_KEYS = ['edition.show_theme_links','social.bluesky','social.mastodon','social.instagram','edition.summary'];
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
/** Section weight presets: a simple multiplier of the section's base score (1 is normal). */
export const SECTION_PRESETS = [
  { id: 'less', label: 'Less', weight: 0.5 },
  { id: 'normal', label: 'Normal', weight: 1 },
  { id: 'more', label: 'More', weight: 2 },
] as const;
export const SECTION_SCALE_HINT = "Weight multiplies the section's base score: Less is 0.5, Normal is 1, and More is 2; higher weighs it more heavily and lower less. The exact number is under Advanced.";
export const SECTION_WEIGHT_HINT = "Weight multiplies the section's base score: 1 is normal, higher weighs it more heavily, lower less. If you change a number here, it is used instead of the Less / Normal / More choice.";
/** The parts of a story's score, in the order "Why is this here?" lists them. */
export const SCORING_PARTS = [
  { key: 'edition.weight.engagement', id: 'base', label: 'Base', description: 'How popular it was in its section.', off: false },
  { key: 'scoring.coverage', id: 'coverage', label: 'Coverage', description: 'How many sources carried it.', off: true },
  { key: 'edition.weight.story', id: 'preference', label: 'Preference', description: 'Stories like ones you liked or turned down.', off: true },
  { key: 'edition.weight.theme', id: 'theme', label: 'Interests and themes', description: 'Interests you added, and themes from stories you liked or turned down.', off: true },
  { key: 'scoring.social', id: 'social', label: 'Social', description: 'People you follow wrote about it.', off: true },
] as const;
export const SCORING_KEYS: string[] = SCORING_PARTS.map(part => part.key);
export const SCORING_EXACT_KEYS: string[] = [...SCORING_KEYS, 'scoring.min_similarity'];
export const SCORING_SCALE_HINT = "Each scale is relative to the part's default: Off leaves it out, Less is half, Normal is the default, and More is twice it. Save, then preview an edition below, to see the effect.";
export const SCORING_EXACT_HINT = 'If you change a number here, it is used instead of the scale above.';
export interface ScoringPreset { id: string; label: string; value: number }
export function scoringPresets(part: (typeof SCORING_PARTS)[number]): ScoringPreset[] {
  const normal = Number(settingDefault(part.key));
  return [
    ...(part.off ? [{ id: 'off', label: 'Off', value: 0 }] : []),
    { id: 'less', label: 'Less', value: normal * 0.5 },
    { id: 'normal', label: 'Normal', value: normal },
    { id: 'more', label: 'More', value: normal * 2 },
  ];
}
export function scoringPresetId(part: (typeof SCORING_PARTS)[number], weight: number): string {
  return scoringPresets(part).find(preset => preset.value === weight)?.id ?? 'custom';
}
function presetId(weight: number): string {
  return SECTION_PRESETS.find(p => p.weight === weight)?.id ?? 'custom';
}
function displayWeight(weight: number): string {
  return Number.isFinite(weight) ? String(Number(weight.toPrecision(10))) : String(weight);
}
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
  if (key==='edition.timezone' && typeof value==='string' && canonical(old)===canonical(value)) {
    const raw=(await sql<{value:unknown}>`select value from workspace_setting
      where workspace_id=${session.workspaceId} and key='edition.timezone'`.execute(db)).rows[0]?.value;
    if (raw!==undefined && raw!==value) await setSetting(db,session.workspaceId,key,value);
    return;
  }
  if(canonical(old)===canonical(value)) return;
  await setSetting(db,session.workspaceId,key,value);
  await sql`insert into setting_change(workspace_id,user_id,key,old_value,new_value)
    values (${session.workspaceId},${session.userId},${key},${JSON.stringify(old)}::jsonb,${JSON.stringify(value)}::jsonb)`.execute(db);
}
function resetButton(key: string, label: string, show = true, text = 'Reset to default'): Html {
  return show ? html`<button class="btn btn--text btn--sm" name="reset" value="${key}" formnovalidate aria-label="Reset ${label} to default">${text}</button>` : html``;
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
      const hintId=key==='edition.word_budget'?`${key}-hint`:key==='edition.min_leads'||key==='edition.max_leads'?'leads-hint':SCORING_EXACT_KEYS.includes(key)?'scoring-exact-hint':undefined;
      let input:Html;
      if(key==='edition.style') input=html`<select id="${key}" name="${key}" ${invalid(key,errors)}>${join(['editorial','bullets'].map(v=>html`<option value="${v}" ${v===value?html`selected`:html``}>${v==='editorial'?'Editorial':'Bullets'}</option>`))}</select>`;
      else if(key==='edition.timezone') {
        const zones=[...new Set([...IANA_TIMEZONES,String(value)])].sort();
        input=html`<select id="${key}" name="${key}" ${invalid(key,errors)}>${join(zones.map(v=>html`<option value="${v}" ${v===value?html`selected`:html``}>${v}</option>`))}</select>`;
      } else if(BOOLEAN_KEYS.includes(key)) return html`<div class="field"><label class="choice" for="${key}"><input id="${key}" name="${key}" type="checkbox" value="true" ${value===true||value==='true'?html`checked`:html``} ${invalid(key,errors)}><span class="choice__title">${label}</span></label>${fieldError(key,errors)}${resetButton(key,label,changed)}</div>`;
      else input=html`<input id="${key}" name="${key}" type="number" value="${value}" step="${INTEGER_KEYS.includes(key)?'1':'any'}" required ${invalid(key,errors,hintId)}>`;
      const hint=key==='edition.word_budget'&&Number.isFinite(Number(value))&&Number(value)>0?html`<p class="hint" id="${key}-hint">About ${Math.max(1,Math.ceil(Number(value)/230))} minutes at this budget.</p>`:html``;
      return html`<div class="field"><label for="${key}">${label}</label>${input}${fieldError(key,errors)}${hint}${resetButton(key,label,changed)}</div>`;
    };
    const weights=values['edition.section_weights'] as Record<string,number>;
    const feedWeights=values['social.feed_weights'] as Record<string,number>;
    const storedOrder=Array.isArray(values['edition.section_order'])?values['edition.section_order'] as string[]:[];
    const day=flash.values?.day ?? flash.previewDay ?? yesterdayInZone(String(values['edition.timezone']), ctx.actions.now());
    const preview=flash.previewDay ? await ctx.actions.preview(session,flash.previewDay) : undefined;
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    const usage = await ctx.actions.usageView(session);
    return c.html(page('Edition',html`${settingsSubnav(session, 'edition', { readerSchedules, usage: !!usage })}${notices(flash)}
      <form class="manage-form" id="edition-top" data-swap="#main" method="post" action="/settings/edition">${defaultSubmit()}${hiddenCsrf(session)}
      <fieldset><legend>Length</legend>${field('edition.word_budget')}${field('edition.min_leads')}${field('edition.max_leads')}<p class="hint" id="leads-hint">A tight budget may produce fewer leads than the minimum.</p></fieldset>
      <fieldset><legend>Style</legend>${field('edition.style')}${field('edition.show_theme_links')}</fieldset>
      <fieldset id="edition.section_weights"><legend>Sections</legend>
      <input type="hidden" name="edition.section_order" value="${JSON.stringify(sections)}">
      ${sections.length?html`<p class="hint" id="section-scale-hint">${SECTION_SCALE_HINT}</p><ul class="manage-list">
      ${join(sections.map((name,i)=>{
        const stored=weights[name] ?? 1;
        const submittedWeight=flash.values?.[`weight:${name}`];
        const shownValue=submittedWeight ?? String(stored);
        const shownNumber=Number(shownValue);
        const changedNumber=submittedWeight!==undefined && Number.isFinite(shownNumber) && shownNumber!==stored;
        const selected=changedNumber ? presetId(shownNumber) : (flash.values?.[`preset:${name}`] ?? presetId(stored));
        const customNumber=changedNumber ? shownNumber : stored;
        const showCustom=selected==='custom' || presetId(stored)==='custom';
        const presetError=errors[`section-preset-${i}`];
        const described=presetError ? `section-scale-hint section-preset-${i}-error` : 'section-scale-hint';
        const radioAttrs=html`aria-describedby="${described}"${presetError?raw(' aria-invalid="true"'):html``}`;
        return html`<li class="manage-row section-row">
          <fieldset class="manage-row__main scale-group">
            <legend class="manage-row__name">${name} <span class="sr">weight</span></legend>
            <div class="scale">
              ${join(SECTION_PRESETS.map(p=>html`<label><input type="radio" name="preset:${name}" value="${p.id}" ${selected===p.id?html`checked`:html``} ${radioAttrs}>${p.label}</label>`))}
              ${showCustom?html`<label><input type="radio" name="preset:${name}" value="custom" ${selected==='custom'?html`checked`:html``} ${radioAttrs}>Custom (${displayWeight(customNumber)})</label>`:html``}
            </div>
            ${presetError?html`<p class="field__error" id="section-preset-${i}-error">${presetError}</p>`:html``}
          </fieldset>
          <div class="manage-row__actions section-order">
            <button class="btn btn--text btn--sm" type="submit" name="order" value="up:${i}" ${i===0?html`disabled`:html``} aria-label="Move ${name} up">↑</button>
            <button class="btn btn--text btn--sm" type="submit" name="order" value="down:${i}" ${i===sections.length-1?html`disabled`:html``} aria-label="Move ${name} down">↓</button>
          </div></li>`;}))}</ul>`:html`<div class="notice"><p>No sections yet. Add a feed or subscribe to Hacker News to create sections.</p><p class="actions"><a class="btn btn--text btn--sm" href="/sources">Open Sources</a></p></div>`}
      <div class="actions section-resets">${resetButton('edition.section_weights','weights',Object.keys(weights).length>0,'Reset weights')}<span id="edition.section_order">${fieldError('edition.section_order',errors)}${resetButton('edition.section_order','order',storedOrder.length>0,'Reset order')}</span></div>
      ${fieldError('edition.section_weights',errors)}
      ${sections.length?html`<details class="disclosure" ${Object.keys(errors).some(k=>k.startsWith('section-weight-')||k==='edition.section_weights')?html`open`:html``}><summary>Exact weights (advanced)</summary>
      <p class="hint" id="section-weights-hint">${SECTION_WEIGHT_HINT}</p>
      <ul class="manage-list">${join(sections.map((name,i)=>html`<li class="manage-row section-row"><div class="manage-row__main"><label class="manage-row__name" for="section-weight-${i}">${name}</label></div>
        <div class="manage-row__actions"><input id="section-weight-${i}" name="weight:${name}" type="number" min="0" step="any" required value="${flash.values?.[`weight:${name}`] ?? weights[name] ?? 1}" aria-label="Weight for ${name}" ${invalid(`section-weight-${i}`,errors,'section-weights-hint')}>${resetButton(`section:${name}`,`weight for ${name}`,weights[name]!==undefined)}</div>
        ${fieldError(`section-weight-${i}`,errors)}</li>`))}</ul></details>`:html``}</fieldset>
      <fieldset id="scoring"><legend>How stories are scored</legend>
      <p>Each story’s score adds up these parts, and “Why is this here?” on any story shows them.</p>
      <p class="hint" id="scoring-hint">${SCORING_SCALE_HINT}</p>
      <ul class="manage-list">${join(SCORING_PARTS.map(part=>{
        const stored=Number(values[part.key]);
        const submittedNumber=flash.values?.[part.key];
        const shownValue=submittedNumber ?? String(stored);
        const shownNumber=Number(shownValue);
        // A typed number that the rules refuse is not a choice: keep the reader's radio and show the error beside the box.
        const changedNumber=submittedNumber!==undefined && Number.isFinite(shownNumber) && shownNumber>=0 && shownNumber!==stored;
        const posted=flash.values?.[`preset:${part.key}`];
        // A choice this row does not offer (a stale or forged post) falls back to the saved value, so a radio is always checked.
        const postedOffered=posted!==undefined && (posted==='custom' || scoringPresets(part).some(p=>p.id===posted));
        const selected=changedNumber ? scoringPresetId(part,shownNumber) : (postedOffered ? posted : scoringPresetId(part,stored));
        const customNumber=changedNumber ? shownNumber : stored;
        const showCustom=selected==='custom' || scoringPresetId(part,stored)==='custom';
        const presetError=errors[`scoring-preset-${part.id}`];
        const descId=`scoring-${part.id}-desc`;
        const described=presetError ? `scoring-hint ${descId} scoring-preset-${part.id}-error` : `scoring-hint ${descId}`;
        const radioAttrs=html`aria-describedby="${described}"${presetError?raw(' aria-invalid="true"'):html``}`;
        return html`<li class="manage-row scoring-row">
          <div class="manage-row__main">
            <div class="manage-row__title"><span class="manage-row__name">${part.label}</span></div>
            <p class="hint" id="${descId}">${part.description}</p>
          </div>
          <div class="manage-row__actions">
            <fieldset class="scale-group" id="scoring-preset-${part.id}">
              <legend class="sr">${part.label} weight</legend>
              <div class="scale">
                ${join(scoringPresets(part).map(p=>html`<label><input type="radio" name="preset:${part.key}" value="${p.id}" ${selected===p.id?html`checked`:html``} ${radioAttrs}>${p.label}</label>`))}
                ${showCustom?html`<label><input type="radio" name="preset:${part.key}" value="custom" ${selected==='custom'?html`checked`:html``} ${radioAttrs}>Custom (${displayWeight(customNumber)})</label>`:html``}
              </div>
              ${presetError?html`<p class="field__error" id="scoring-preset-${part.id}-error">${presetError}</p>`:html``}
            </fieldset>
          </div>
        </li>`;
      }))}</ul>
      <div class="actions section-resets">${resetButton('scoring','scoring',SCORING_PARTS.some(part=>canonical(values[part.key])!==canonical(settingDefault(part.key))),'Reset scoring')}</div>
      <details class="disclosure" ${SCORING_EXACT_KEYS.some(key=>errors[key])||SCORING_PARTS.some(part=>errors[`scoring-preset-${part.id}`])?html`open`:html``}><summary>Exact numbers (advanced)</summary>
      <p class="hint" id="scoring-exact-hint">${SCORING_EXACT_HINT}</p>
      ${join(SCORING_EXACT_KEYS.map(field))}</details>
      </fieldset>
      <fieldset><legend>Schedule</legend>${field('edition.timezone')}</fieldset>
      <fieldset id="social.feed_weights"><legend>Social signals</legend>
      <p>Bluesky, Mastodon and Instagram posts from the people you follow add reactions to stories, a few topics, and a summary paragraph. Switching Bluesky or Mastodon off keeps fetching its posts but leaves them out of the edition; Instagram posts arrive from the browser extension and are never quoted. Switching Instagram off leaves its posts out of the edition too.</p>
      ${field('social.bluesky')}${field('social.mastodon')}${field('social.instagram')}${field('edition.summary')}${field('edition.summary_words')}${field('edition.social_topics_max')}
      <details class="disclosure" ${Object.keys(errors).some(k=>k.startsWith('feed-weight-')||k==='social.feed_weights'||k==='social.feed_kind_weights')?html`open`:html``}><summary>Feed weights (advanced)</summary>
      ${feeds.length?html`<ul class="manage-list">${join(feeds.map((f,i)=>html`<li class="manage-row">
        <div class="manage-row__main"><div class="manage-row__title"><label class="manage-row__name" for="feed-weight-${i}">${f.title}</label></div><div class="manage-row__value"><span>${SOCIAL_PLATFORM_LABELS[f.network as keyof typeof SOCIAL_PLATFORM_LABELS] ?? f.network}</span><span>${f.kind}</span></div></div>
        <div class="manage-row__actions"><input id="feed-weight-${i}" name="feedweight:${f.id}" type="number" min="0" max="10" step="any" aria-label="Weight for ${f.title}" placeholder="${(values['social.feed_kind_weights'] as Record<string,number>)[f.kind] ?? DEFAULT_FEED_WEIGHTS[f.kind as keyof typeof DEFAULT_FEED_WEIGHTS] ?? 0}" value="${flash.values?.[`feedweight:${f.id}`] ?? feedWeights[f.id] ?? ''}" ${invalid(`feed-weight-${i}`,errors,'feed-weights-hint')}>${fieldError(`feed-weight-${i}`,errors)}${resetButton(`feed:${f.id}`,`weight for ${f.title}`,feedWeights[f.id]!==undefined)}</div>
      </li>`))}</ul><p class="hint" id="feed-weights-hint">Leave a weight empty to use the default for its kind of feed. 0 leaves the feed out. The Home weight also applies to Instagram posts.</p>`:html`<div class="notice"><p>No social feeds yet.</p><p class="actions"><a class="btn btn--text btn--sm" href="/sources/social">Connect an account on Social</a></p></div>`}
      ${fieldError('social.feed_weights',errors)}
      <fieldset id="social.feed_kind_weights"><legend>Default weight by kind of feed</legend><ul class="manage-list">${join(Object.entries(values['social.feed_kind_weights'] as Record<string,number>).map(([kind,weight])=>html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><label class="manage-row__name" for="kindweight-${kind}">${KIND_LABELS[kind] ?? kind}</label></div></div><div class="manage-row__actions"><input id="kindweight-${kind}" name="kindweight:${kind}" type="number" min="0" max="10" step="any" required aria-label="${KIND_LABELS[kind] ?? kind} weight" value="${weight}" ${invalid('social.feed_kind_weights',errors,'kind-weights-hint')}></div></li>`))}</ul>${fieldError('social.feed_kind_weights',errors)}
      <p class="hint" id="kind-weights-hint">A feed without its own weight uses the weight for its kind. These are included in a filter file; per-feed weights are not.</p></fieldset></details>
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
      <details class="disclosure"><summary>Interest proposals (advanced)</summary><p>Minimum support keeps small groups as clicks. Similarity settings depend on your embedding model; higher values require closer matches.</p>${join(['interests.min_support','interests.cluster_threshold','interests.grounding_floor','interests.match_threshold'].map(field))}</details>
      <div class="actions"><button class="btn btn--primary">Save settings</button></div></form>
      <details class="disclosure" ${flash.previewDay || errors.day ? html`open` : html``}><summary>Preview an edition</summary><p>Uses saved settings and existing enrichments. No fetching, model calls, or edition is saved. Links are plain text.</p>
      <form class="manage-inline-form" data-swap="#main" method="post" action="/settings/edition/preview">${hiddenCsrf(session)}<div class="field"><label for="day">Edition date</label><input id="day" name="day" type="date" value="${day}" required ${invalid('day',errors)}>${fieldError('day',errors)}</div><button class="btn">Build preview</button></form>
      ${flash.previewDay?html`<div class="preview edition">${preview?raw(preview):html`<div class="notice"><p>No stories are available for this date. Try another date.</p><p class="actions"><a class="btn btn--text btn--sm" href="#day">Choose another date</a></p></div>`}</div>`:html``}</details>
      <section class="section" id="muted-topics" aria-labelledby="muted-heading"><h2 id="muted-heading">Muted topics</h2>${notices(flash, 'muted-topics')}
      <p>A muted topic, and topics close to it, no longer appear under “Among people you follow”. Muting never changes how stories are ranked.</p>
      ${data.mutes.length?html`<ul class="manage-list">${join(data.mutes.map(m=>html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${m.title}</span></div><div class="manage-row__value"><span>Muted ${localTimeShort(m.created_at,String(values['edition.timezone']))}</span></div></div>
        <div class="manage-row__actions"><form data-swap="#main" method="post" action="/settings/edition/mutes/${m.id}/unmute">${hiddenCsrf(session)}<button class="btn btn--text btn--sm" aria-label="Unmute ${m.title}">Unmute</button></form></div></li>`))}</ul>`
        :html`<div class="notice"><p>No muted topics. Mute a topic from “Among people you follow” in an edition to hide it and close topics.</p><p class="actions"><a class="btn btn--text btn--sm" href="/editions">Open an edition</a></p></div>`}</section>
      <details class="disclosure"><summary>Recent changes</summary>${data.history.length?html`<ul class="manage-list">${join(data.history.map(row=>{const who=row.user_id===null?(row.reason?'Automatic':'Former member'):row.user_id===session.userId?'You':row.handle;return html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${who}: ${labels[row.key] ?? row.key}</span></div><div class="manage-row__value"><span>${localTimeShort(row.created_at,String(values['edition.timezone']))}</span><span>${JSON.stringify(row.old_value)} → ${JSON.stringify(row.new_value)}</span>${row.reason?html`<span>${row.reason}</span>`:html``}</div></div></li>`;}))}</ul>`:html`<div class="notice"><p>No setting changes yet. Save a setting to see its history here.</p><p class="actions"><a class="btn btn--text btn--sm" href="#edition-top">Change a setting</a></p></div>`}</details>`,session));
  });
  app.post('/settings/edition',async c=>{
    const session=c.get('session');const form=c.get('form');const reset=formText(form,'reset');
    if (/[\u0000-\u001f\u007f]/.test(formText(form,'edition.timezone'))) {
      return c.html(page('Edition', html`<p>Choose a time zone from the list.</p><p><a href="/settings/edition">Back to Edition settings</a></p>`, session), 400);
    }
    const errors:Record<string,string>={};
    const feeds=await socialFeeds(session);
    await scoped(session,async db=>{
      // Serialize changes/history within this workspace, including unset keys.
      await sql`select pg_advisory_xact_lock(hashtextextended(${session.workspaceId},3))`.execute(db);
      const current=await loadValues(db,session.workspaceId);const rows=await sourceRows(db,session.workspaceId);
      const sections=orderedSections(rows,current);
      if(reset) {
        if(reset==='scoring') {
          for(const key of SCORING_KEYS) await change(db,session,key,settingDefault(key));
        } else if(PAGE_KEYS.includes(reset)) await change(db,session,reset,settingDefault(reset));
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
        if(!checked.ok) errors[`section-weight-${i}`]=`Weight for ${name}: enter a number of 0 or more.`;
        else {
          const stored=current['edition.section_weights'] as Record<string,number>;
          const base=stored && typeof stored==='object' ? (stored[name] ?? 1) : 1;
          const preset=formText(form,`preset:${name}`);
          const known=preset===''||preset==='less'||preset==='normal'||preset==='more'||preset==='custom';
          // A changed exact number wins; otherwise use the chosen simple scale, or keep the saved value if no preset was sent.
          const chosen=value!==base ? value : preset==='' ? base : preset==='less'?0.5:preset==='normal'?1:preset==='more'?2:preset==='custom'?base:null;
          if(!known||chosen===null) errors[`section-preset-${i}`]=`Weight for ${name}: choose Less, Normal, More, or Custom.`;
          else weights[name]=chosen;
        }
      });
      proposed['edition.section_weights']=weights;
      // Scoring parts: a changed exact number wins; otherwise use the chosen scale, or keep the saved value if no scale was sent.
      for(const part of SCORING_PARTS) {
        const stored=Number(current[part.key]);
        const exactText=formText(form,part.key);
        const exactValue=exactText.trim()?Number(exactText):NaN;
        const preset=formText(form,`preset:${part.key}`);
        const presets=scoringPresets(part);
        const known=preset===''||preset==='custom'||presets.some(p=>p.id===preset);
        const chosen=exactValue!==stored ? exactValue : preset==='' ? stored : preset==='custom' ? stored : presets.find(p=>p.id===preset)?.value ?? null;
        if(!known||chosen===null) errors[`scoring-preset-${part.id}`]=`${part.label}: choose ${part.off?'Off, Less, Normal, More, or Custom':'Less, Normal, More, or Custom'}.`;
        else proposed[part.key]=chosen;
      }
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
    const values=Object.fromEntries(Object.entries(form).filter(([key,value])=>typeof value==='string'&&(PAGE_KEYS.includes(key)||key.startsWith('weight:')||key.startsWith('preset:')||key.startsWith('feedweight:'))).map(([key,value])=>[key,(value as string).replace(/[\u0000-\u001f\u007f]/g,'')])) as Record<string,string>;
    for(const key of BOOLEAN_KEYS) values[key]=formText(form,key)==='true'?'true':'false';
    if(Object.keys(errors).length) await ctx.auth.flash(session,{errors,values});
    else await ctx.auth.flash(session,{message:reset?'Default restored.':'Edition saved.'});
    return c.redirect('/settings/edition',303);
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
    // From an edition's left-out page (M8), go back there; nothing else is a valid destination.
    const back=formText(c.get('form'),'back');
    const target=/^\/editions\/[0-9a-f-]{36}\/left-out$/.test(back)?back:'/settings/edition#muted-topics';
    await ctx.auth.flash(session,{message:`Unmuted “${done}”. Topics like it can appear again from the next edition you build.`, ...(target.startsWith('/settings/edition') ? { section: 'muted-topics' } : {})});
    return c.redirect(target,303);
  });
  app.post('/settings/edition/preview',async c=>{
    const session=c.get('session');const day=formText(c.get('form'),'day');
    try {validateDay(day);await ctx.auth.flash(session,{previewDay:day});}
    catch {await ctx.auth.flash(session,{errors:{day:'Enter a valid date.'},values:{day:day.slice(0,10)}});}
    return c.redirect('/settings/edition',303);
  });
}
