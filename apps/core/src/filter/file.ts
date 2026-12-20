// M9: the portable filter file. Export, a change preview, and merge or replace on import.
import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { ensureThemeQueryEmbeddings, normalizeTheme } from '../enrich/embedding.ts';
import { listInterests, plainText, type Interest, type InterestExample } from '../interests/store.ts';
import { getSetting, setSetting } from '../edition/settings.ts';
import { EDITION_KEYS, SOCIAL_KEYS, FilterError, filterSchema, MAX_FILTER_BYTES, type FilterFile } from './schema.ts';

export type ImportMode='merge'|'replace';
type FileInterest=FilterFile['interests'][number];

export function importMode(value:string):ImportMode {
  if(value!=='merge'&&value!=='replace')throw new FilterError('Choose merge with mine or replace mine.');
  return value;
}
const key=(i:{text:string;direction:string})=>`${i.direction}:${normalizeTheme(i.text)}`;
/** JSON with sorted object keys, so equal values compare and hash equal. */
export function canonical(value:unknown):string {
  return JSON.stringify(value,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:1)):v);
}
const hash=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
/** What an interest means to a filter: examples only illustrate it, so they never make an interest "changed". */
const meaning=(i:{direction:string;weight:number;note?:string|null})=>canonical({direction:i.direction,weight:i.weight,note:i.note??null});

interface ActiveMute { kind:'topic'|'text'; id:string; text:string }
/** Active mutes, both kinds: topic mutes from clicks and text mutes from imported files. */
async function activeMutes(db:Kysely<Database>,workspace:string):Promise<ActiveMute[]> {
  return (await sql<ActiveMute>`select 'topic' as kind,id,theme_text as text from preference_event
      where workspace_id=${workspace} and kind='mute_topic' and undone_at is null
    union all select 'text' as kind,id,text from text_mute where workspace_id=${workspace} and retired_at is null
    order by text,kind,id`.execute(db)).rows;
}
/** One title per muted subject, in a stable order. */
function muteTitles(mutes:ActiveMute[]):string[] {
  return [...new Map(mutes.map(m=>[normalizeTheme(m.text),m.text])).values()];
}

export function filterFileName(day:string):string { return `lightcone-forest-filter-${day}.json`; }
export function exportedInterest(i:Interest,privateExamples:boolean):FileInterest {
  return {text:i.text,direction:i.direction,weight:i.weight,note:i.note,
    examples:i.examples.filter(e=>privateExamples||e.private===false).map(e=>e.title).filter(t=>plainText(500).safeParse(t).success).slice(0,5)};
}
export interface FilterExport { file:FilterFile; skippedMutes:number }
/**
 * The reader's filter as a portable file. Accepted interests only; examples from private sources only when asked.
 * Similarity thresholds, ids, per-feed weights, sources and unreviewed clicks never leave.
 */
export async function exportFilter(db:Kysely<Database>,workspace:string,privateExamples=false,now=new Date()):Promise<FilterExport> {
  const name=(await sql<{name:string}>`select name from workspace where id=${workspace}`.execute(db)).rows[0]?.name;
  if(name===undefined)throw new FilterError('Workspace not found.');
  const edition:Record<string,unknown>={},social:Record<string,unknown>={};
  for(const [field,settingKey] of Object.entries(EDITION_KEYS))edition[field]=await getSetting(db,workspace,settingKey);
  for(const [field,settingKey] of Object.entries(SOCIAL_KEYS))social[field]=await getSetting(db,workspace,settingKey);
  // A topic title holding a URL or markup cannot travel as plain text; it is counted and left out, never rewritten.
  const titles=muteTitles(await activeMutes(db,workspace));
  const mutes=titles.filter(text=>plainText(500).safeParse(text).success).map(text=>({text}));
  const file={format:'lightcone-forest-filter',version:1,name:plainText(200).safeParse(name).success?name:'Lightcone Forest filter',
    exportedAt:now.toISOString(),
    // A stable, readable order: more before less, then by text.
    interests:(await listInterests(db,workspace)).filter(i=>i.status==='accepted')
      .sort((a,b)=>a.direction.localeCompare(b.direction)*-1||normalizeTheme(a.text).localeCompare(normalizeTheme(b.text))||(a.id<b.id?-1:1))
      .map(i=>exportedInterest(i,privateExamples)),
    mutes,edition,social};
  const parsed=filterSchema.safeParse(file);
  if(!parsed.success)throw new FilterError('Some filter values exceed the portable format limits. Shorten them before exporting.');
  if(Buffer.byteLength(JSON.stringify(parsed.data,null,2))>MAX_FILTER_BYTES)throw new FilterError('This filter exceeds 256 KB. Export without private examples or shorten notes.');
  return {file:parsed.data,skippedMutes:titles.length-mutes.length};
}

export interface FilterPreview {
  mode:ImportMode;
  added:Array<{text:string;direction:string;weight:number}>;
  changed:Array<{text:string;direction:string;before:{weight:number;note:string|null};after:{weight:number;note:string|null}}>;
  removed:Array<{text:string;direction:string}>;
  settings:Array<{key:string;before:unknown;after:unknown}>;
  mutesAdded:string[];mutesRemoved:string[];
  /** A fingerprint of the file, the mode and everything the preview read; applying requires the same one. */
  token:string;
}
function settingsOf(file:FilterFile):Array<[string,unknown]> {
  return [...Object.entries(file.edition).map(([k,v])=>[EDITION_KEYS[k as keyof typeof EDITION_KEYS],v] as [string,unknown]),
    ...Object.entries(file.social).map(([k,v])=>[SOCIAL_KEYS[k as keyof typeof SOCIAL_KEYS],v] as [string,unknown])];
}
/** The changes an import would make. Reads only; callers outside a write transaction use previewFilterReadOnly. */
export async function previewFilter(db:Kysely<Database>,workspace:string,file:FilterFile,mode:ImportMode):Promise<FilterPreview> {
  const current=(await listInterests(db,workspace)).filter(i=>i.status==='accepted');
  const byKey=new Map(current.map(i=>[key(i),i]));const wanted=new Set(file.interests.map(key));
  const added:FilterPreview['added']=[],changed:FilterPreview['changed']=[];
  for(const i of file.interests){
    const old=byKey.get(key(i));
    if(!old)added.push({text:i.text,direction:i.direction,weight:i.weight});
    else if(meaning(old)!==meaning(i))changed.push({text:i.text,direction:i.direction,before:{weight:old.weight,note:old.note},after:{weight:i.weight,note:i.note??null}});
  }
  const removed=mode==='replace'?current.filter(i=>!wanted.has(key(i))).map(i=>({text:i.text,direction:i.direction})):[];
  const settings:FilterPreview['settings']=[],settingState:Record<string,unknown>={};
  for(const [settingKey,value] of settingsOf(file)){
    const before=await getSetting(db,workspace,settingKey);settingState[settingKey]=before;
    if(canonical(before)!==canonical(value))settings.push({key:settingKey,before,after:value});
  }
  const mutes=await activeMutes(db,workspace),oldTitles=muteTitles(mutes);
  const oldNorm=new Set(oldTitles.map(normalizeTheme)),newNorm=new Set(file.mutes.map(m=>normalizeTheme(m.text)));
  const mutesAdded=[...new Map(file.mutes.filter(m=>!oldNorm.has(normalizeTheme(m.text))).map(m=>[normalizeTheme(m.text),m.text])).values()];
  const mutesRemoved=mode==='replace'?oldTitles.filter(t=>!newNorm.has(normalizeTheme(t))):[];
  return {mode,added,changed,removed,settings,mutesAdded,mutesRemoved,
    token:hash({workspace,file,mode,current:current.map(i=>[i.id,i.revision]),mutes,settingState})};
}
/** The preview, in a read-only transaction: it cannot write anything. */
export async function previewFilterReadOnly(db:Kysely<Database>,workspace:string,file:FilterFile,mode:ImportMode):Promise<FilterPreview> {
  return db.transaction().setAccessMode('read only').execute(trx=>previewFilter(trx,workspace,file,mode));
}

export interface ApplyResult { added:number;changed:number;retired:number;mutesAdded:number;mutesRemoved:number;settings:number;embedded:boolean }
/** Keep an example's known provenance; a file cannot claim a title was public, so new titles count as private. */
function importedExamples(i:FileInterest,old?:Interest):InterestExample[] {
  const known=new Map((old?.examples??[]).map(e=>[e.title,e.private]));
  return (i.examples??[]).map(title=>({title,private:known.get(title)??true}));
}
/** Apply the filter rows inside a caller's transaction. The caller holds the transaction and its locks. */
export async function applyFilterInTransaction(trx:Kysely<Database>,workspace:string,user:string,file:FilterFile,mode:ImportMode,token:string):Promise<ApplyResult> {
  const checked=filterSchema.safeParse(file);if(!checked.success)throw new FilterError('Invalid filter file.');file=checked.data;
  await sql`select pg_advisory_xact_lock(hashtextextended(${workspace},9))`.execute(trx);
  const preview=await previewFilter(trx,workspace,file,mode);
  if(preview.token!==token)throw new FilterError('Your filter or the file changed since the preview. Preview the changes again.');
  const current=(await listInterests(trx,workspace)).filter(i=>i.status==='accepted');const byKey=new Map(current.map(i=>[key(i),i]));
  const retire=(id:string)=>sql`update interest set status='retired',updated_at=now(),revision=revision+1
    where id=${id} and workspace_id=${workspace} and status='accepted'`.execute(trx);
  const changedKeys=new Set(preview.changed.map(key));
  for(const i of file.interests){
    const old=byKey.get(key(i));
    if(old&&!changedKeys.has(key(i)))continue;
    if(old)await retire(old.id);
    const id=(await sql<{id:string}>`insert into interest(workspace_id,user_id,text,note,direction,weight,examples,origin,status)
      values(${workspace},${user},${i.text},${i.note??null},${i.direction},${i.weight},
        ${JSON.stringify(importedExamples(i,old))}::jsonb,'imported','accepted') returning id`.execute(trx)).rows[0]!.id;
    // The replacement carries the clicks the old interest absorbed, so they still count once.
    if(old)await sql`update preference_event set interest_id=${id} where workspace_id=${workspace} and interest_id=${old.id}`.execute(trx);
  }
  const removedKeys=new Set(preview.removed.map(key));
  for(const old of current)if(removedKeys.has(key(old)))await retire(old.id);
  const ended=new Set(preview.mutesRemoved.map(normalizeTheme));
  for(const mute of await activeMutes(trx,workspace)){
    if(!ended.has(normalizeTheme(mute.text)))continue;
    if(mute.kind==='topic')await sql`update preference_event set undone_at=now() where id=${mute.id} and workspace_id=${workspace}`.execute(trx);
    else await sql`update text_mute set retired_at=now() where id=${mute.id} and workspace_id=${workspace}`.execute(trx);
  }
  for(const text of preview.mutesAdded)await sql`insert into text_mute(workspace_id,text) values(${workspace},${text})`.execute(trx);
  for(const change of preview.settings){
    await setSetting(trx,workspace,change.key,change.after);
    await sql`insert into setting_change(workspace_id,user_id,key,old_value,new_value)
      values(${workspace},${user},${change.key},${JSON.stringify(change.before)}::jsonb,${JSON.stringify(change.after)}::jsonb)`.execute(trx);
  }
  return {added:preview.added.length,changed:preview.changed.length,retired:preview.removed.length,
    mutesAdded:preview.mutesAdded.length,mutesRemoved:preview.mutesRemoved.length,settings:preview.settings.length,embedded:false};
}

/** Embed imported interests and mutes after the transaction commits; failure leaves the import standing. */
export async function embedFilterTexts(db:Kysely<Database>,workspace:string,file:FilterFile,config:EnrichConfig):Promise<boolean> {
  const texts=[...file.interests.map(i=>i.text),...file.mutes.map(m=>m.text)];
  try {
    const embedded=await ensureThemeQueryEmbeddings(db,texts,config,false,workspace);
    return texts.every(text=>embedded.has(text));
  } catch { return false; }
}

/**
 * Apply an import exactly as previewed. The preview's token is checked again inside the serializable transaction.
 * Nothing is deleted: replaced interests are retired and can be restored, and replaced mutes are ended, not removed.
 * Interests and text mutes are embedded with this install's model after the import commits. If that fails, the
 * import still stands and the next build embeds them.
 */
export async function applyFilter(db:Kysely<Database>,workspace:string,user:string,file:FilterFile,mode:ImportMode,token:string,config:EnrichConfig):Promise<ApplyResult> {
  const checked=filterSchema.safeParse(file);if(!checked.success)throw new FilterError('Invalid filter file.');file=checked.data;
  const result=await db.transaction().setIsolationLevel('serializable').execute(trx=>applyFilterInTransaction(trx,workspace,user,file,mode,token));
  result.embedded=await embedFilterTexts(db,workspace,file,config);
  return result;
}
