export interface BudgetItem {
  id: string;
  leadWords: number;
  briefWords: number;
  /** A story is only eligible to be a lead when it has an article summary. */
  leadEligible: boolean;
}

export interface Allocation {
  leads: BudgetItem[];
  briefs: BudgetItem[];
  omitted: BudgetItem[];
}

/**
 * Allocate the word budget across stories already ranked by score (desc).
 *
 * Only lead-eligible stories can become leads. Leads are added greedily: a
 * story becomes a lead while it fits the budget *after reserving room for
 * briefs* (the brief words of every story that would remain a brief), up to
 * `maxLeads`, with at least `minLeads` forced in when eligible stories allow.
 * Then briefs are added in order until the budget runs out; the rest are
 * "omitted" and collapse into the "and N more" footer.
 */
export function allocateStories(
  items: BudgetItem[],
  opts: { wordBudget: number; minLeads: number; maxLeads: number },
): Allocation {
  const leads: BudgetItem[] = [];
  let usedLeadWords = 0;

  for (const item of items) {
    if (leads.length >= opts.maxLeads) break;
    if (!item.leadEligible) continue;
    const force = leads.length < opts.minLeads;
    const wouldBeBriefs = items.filter((other) => other !== item && !leads.includes(other));
    const briefReserve = wouldBeBriefs.reduce((sum, other) => sum + other.briefWords, 0);
    const fits = usedLeadWords + item.leadWords + briefReserve <= opts.wordBudget;
    if (force || fits) {
      leads.push(item);
      usedLeadWords += item.leadWords;
    }
  }

  const briefs: BudgetItem[] = [];
  let usedWords = usedLeadWords;
  for (const item of items) {
    if (leads.includes(item)) continue;
    if (usedWords + item.briefWords > opts.wordBudget) break;
    briefs.push(item);
    usedWords += item.briefWords;
  }

  const omitted = items.filter((item) => !leads.includes(item) && !briefs.includes(item));
  return { leads, briefs, omitted };
}

/** Total rendered body words across the allocation (leads + briefs). */
export function allocationWords(allocation: Allocation): number {
  const leadWords = allocation.leads.reduce((sum, item) => sum + item.leadWords, 0);
  const briefWords = allocation.briefs.reduce((sum, item) => sum + item.briefWords, 0);
  return leadWords + briefWords;
}
