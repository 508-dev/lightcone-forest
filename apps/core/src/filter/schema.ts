import { z } from 'zod';
import { plainText } from '../interests/store.ts';
import { resolveLegacyTimezone } from '../edition/window.ts';
export const MAX_FILTER_BYTES=256*1024;
const weight=z.number().min(0).max(100);
const section=plainText(120).refine(s=>!['__proto__','prototype','constructor'].includes(s),'Invalid section name.');
const editionSchema=z.object({
  wordBudget:z.number().int().min(50).max(100000).optional(),minLeads:z.number().int().min(1).max(100).optional(),maxLeads:z.number().int().min(1).max(100).optional(),
  style:z.enum(['editorial','bullets']).optional(),showThemeLinks:z.boolean().optional(),timezone:z.string().max(100).refine(v=>resolveLegacyTimezone(v)!==null).transform(v=>resolveLegacyTimezone(v)!).optional(),
  sectionWeights:z.record(section,weight).refine(v=>Object.keys(v).length<=100).optional(),sectionOrder:z.array(section).max(100).optional(),
  engagementWeight:weight.optional(),storyWeight:weight.optional(),themeWeight:weight.optional(),coverageWeight:weight.optional(),socialWeight:weight.optional(),
  socialTopicsMax:z.number().int().min(0).max(10).optional(),summary:z.boolean().optional(),summaryWords:z.number().int().min(20).max(400).optional(),widelyCovered:z.number().int().min(2).max(50).optional(),
});
// All five kinds, as the setting stores them; an export always writes the full set.
const kindWeight=z.number().min(0).max(10);
const kindsSchema=z.object({following:kindWeight,home:kindWeight,list:kindWeight,custom:kindWeight,hashtag:kindWeight});
const socialSchema=z.object({bluesky:z.boolean().optional(),mastodon:z.boolean().optional(),instagram:z.boolean().optional(),feedKindWeights:kindsSchema.optional()});
const entry=z.object({text:plainText(120),direction:z.enum(['more','less']),weight:z.number().min(0.1).max(5),note:plainText(1000).nullable().optional(),examples:z.array(plainText(500)).max(5).optional()});
export const filterSchema=z.object({format:z.literal('lightcone-forest-filter'),version:z.literal(1),name:plainText(200),exportedAt:z.iso.datetime(),
  interests:z.array(entry).max(500),mutes:z.array(z.object({text:plainText(500)})).max(500),edition:editionSchema,social:socialSchema});
export type FilterFile=z.infer<typeof filterSchema>;
export class FilterError extends Error {}
/** Zod strips unknown keys; report paths separately so ignored fields never look applied. */
export function parseFilter(text:string):{file:FilterFile;ignored:string[]} {
  if(Buffer.byteLength(text,'utf8')>MAX_FILTER_BYTES)throw new FilterError('The filter file must be at most 256 KB.');
  let input:unknown;try{input=JSON.parse(text);}catch{throw new FilterError('The filter file must be valid JSON.');}
  if(!input||typeof input!=='object'||Array.isArray(input))throw new FilterError('The filter file must be a JSON object.');
  const raw=input as Record<string,unknown>;
  if(raw.format!=='lightcone-forest-filter'||raw.version!==1)throw new FilterError('This filter format or version is not supported.');
  const parsed=filterSchema.safeParse(input);
  if(!parsed.success)throw new FilterError('Invalid filter file: '+parsed.error.issues.slice(0,5).map(i=>`${i.path.join('.')}: ${i.message}`).join('; '));
  const ignored:string[]=[];
  function walk(a:unknown,b:unknown,path:string){
    if(!a||typeof a!=='object'||!b||typeof b!=='object')return;
    for(const key of Object.keys(a)){
      const p=path?`${path}.${key}`:key;
      if(!Object.hasOwn(b,key))ignored.push(p);else walk((a as Record<string,unknown>)[key],(b as Record<string,unknown>)[key],p);
    }
  }
  walk(input,parsed.data,'');
  const keys=parsed.data.interests.map(i=>`${i.direction}:${i.text.normalize('NFKC').toLowerCase().replace(/\s+/g,' ')}`);
  if(new Set(keys).size!==keys.length)throw new FilterError('The filter file repeats an interest in the same direction.');
  return {file:parsed.data,ignored};
}
export const EDITION_KEYS:Record<keyof FilterFile['edition'],string>={wordBudget:'edition.word_budget',minLeads:'edition.min_leads',maxLeads:'edition.max_leads',
  style:'edition.style',showThemeLinks:'edition.show_theme_links',timezone:'edition.timezone',sectionWeights:'edition.section_weights',sectionOrder:'edition.section_order',
  engagementWeight:'edition.weight.engagement',storyWeight:'edition.weight.story',themeWeight:'edition.weight.theme',coverageWeight:'scoring.coverage',socialWeight:'scoring.social',
  socialTopicsMax:'edition.social_topics_max',summary:'edition.summary',summaryWords:'edition.summary_words',widelyCovered:'edition.widely_covered'};
export const SOCIAL_KEYS:Record<keyof FilterFile['social'],string>={bluesky:'social.bluesky',mastodon:'social.mastodon',instagram:'social.instagram',feedKindWeights:'social.feed_kind_weights'};
