import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

export interface UsageTotal {
  days: number; workspace: string; feature: string; model: string;
  calls: string; input_tokens: string; output_tokens: string; cost: string | null; estimated: boolean;
}

export async function usageTotals(db: Kysely<Database>): Promise<UsageTotal[]> {
  return (await sql<UsageTotal>`
    select periods.days, case when u.workspace_id is null then 'Shared' else w.name || ' (' || u.workspace_id::text || ')' end as workspace, u.feature, u.model,
      count(*)::text as calls, sum(u.input_tokens)::text as input_tokens,
      sum(u.output_tokens)::text as output_tokens,
      case when count(u.cost_usd) = count(*) then sum(u.cost_usd)::text else null end as cost,
      bool_or(u.estimated) as estimated
    from (values (7), (30)) as periods(days)
    join llm_usage u on u.created_at >= now() - make_interval(days => periods.days) and u.created_at <= now()
    left join workspace w on w.id = u.workspace_id
    group by periods.days, u.workspace_id, w.name, u.feature, u.model
    order by periods.days, workspace, u.feature, u.model
  `.execute(db)).rows;
}

export async function priceHistory(db: Kysely<Database>) {
  return (await sql<{ key: string; old_value: unknown; new_value: unknown; created_at: Date }>`
    select key, old_value, new_value, created_at from instance_setting_change order by created_at desc, id desc limit 20
  `.execute(db)).rows;
}
