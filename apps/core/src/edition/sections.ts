import { scoreStories, stableOrder, type StoryCandidate, type PreferenceVectors, type ScoreWeights } from './score.ts';
import type { BudgetItem } from './budget.ts';

export interface SectionCandidate extends StoryCandidate {
  section: string;
  isHn: boolean;
  useEngagement?: boolean;
  coverage: number;
  published: number;
  canonicalKey: string;
  title?: string;
}

/** Rank distinct stories within each section before comparing section percentiles. */
export function scoreSections(candidates: SectionCandidate[], preferences: PreferenceVectors,
  opts: {weights: ScoreWeights; sectionWeights: Record<string,number>; coverageWeight: number; minSimilarity: number}) {
  const sections = new Map<string, SectionCandidate[]>();
  for (const candidate of candidates) sections.set(candidate.section, [...(sections.get(candidate.section) ?? []), candidate]);
  const percentile = new Map<string,number>();
  for (const group of sections.values()) {
    group.sort((a,b) => (a.useEngagement ?? a.isHn) && (b.useEngagement ?? b.isHn) ? b.engagement-a.engagement || stableOrder(a,b) :
      b.coverage-a.coverage || b.published-a.published || stableOrder(a,b));
    const keys = [...new Set(group.map(c => c.canonicalKey))];
    for (const c of group) percentile.set(c.id, (keys.length-keys.indexOf(c.canonicalKey))/keys.length);
  }
  const base = (c: SectionCandidate) => percentile.get(c.id)! * (opts.sectionWeights[c.section] ?? 1);
  // Duplicate coverage must not multiply the number of statistical observations.
  const unique = new Map<string, SectionCandidate>();
  for (const c of candidates) {
    const previous = unique.get(c.canonicalKey);
    if (!previous || base(c)>base(previous)) unique.set(c.canonicalKey,c);
  }
  const feedback = scoreStories([...unique.values()].map(c=>({...c,engagement:base(c)})),preferences,opts.weights,opts.minSimilarity);
  const byKey = new Map([...unique.keys()].map((key,i)=>[key,feedback[i]!]));
  return candidates.map(c=>{
    const f=byKey.get(c.canonicalKey)!;
    const coverage=(c.coverage-1)/c.coverage;
    const features={...f.features,engagement:base(c),coverage,sectionPercentile:percentile.get(c.id)!};
    const score=base(c)*opts.weights.engagement+features.storySimilarity*opts.weights.storySimilarity+
      features.themeSimilarity*opts.weights.themeSimilarity+coverage*opts.coverageWeight;
    return {...f,id:c.id,score,features,reasons:[
      `${c.section}: percentile ${percentile.get(c.id)!.toFixed(2)} × section weight ${(opts.sectionWeights[c.section] ?? 1).toFixed(2)}`,
      `coverage ${c.coverage} source${c.coverage===1?'':'s'} (+${(coverage*opts.coverageWeight).toFixed(2)})`,
      ...f.reasons.filter(r=>!r.startsWith('engagement ')),
    ]};
  });
}

export interface SectionBudgetItem extends BudgetItem { section: string }
export function allocateSections<T extends SectionBudgetItem>(items: T[], opts: {wordBudget:number;maxLeads:number;sectionOrder:string[]}) {
  const leads:T[]=[]; const briefs:T[]=[]; let used=0;
  const groups = (remaining:T[]) => opts.sectionOrder.map(name=>remaining.filter(i=>i.section===name)).filter(g=>g.length);
  for (const item of items) {
    if (leads.length>=opts.maxLeads) break;
    if (!item.leadEligible) continue;
    const remaining=items.filter(i=>i!==item&&!leads.includes(i));
    const reserve=groups(remaining).reduce((n,g)=>n+g[0]!.briefWords,0);
    if (used+item.leadWords+reserve<=opts.wordBudget) {leads.push(item);used+=item.leadWords;}
  }
  const queues=groups(items.filter(i=>!leads.includes(i)));
  while (queues.some(q=>q.length)) {
    for (const queue of queues) {
      const item=queue.shift();
      if (item && used+item.briefWords<=opts.wordBudget) {briefs.push(item);used+=item.briefWords;}
    }
  }
  return {leads,briefs,omitted:items.filter(i=>!leads.includes(i)&&!briefs.includes(i)),words:used};
}
