import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { validateDay } from '../edition/window.ts';
import { checkManualBuildAllowed } from '../quotas.ts';
import { EmailNotVerifiedError, workspaceEmailVerified } from '../signup/verification.ts';
import { billingRunCheck, BillingRunError } from '../billing/state.ts';
export const STEPS = ['hn','feeds','social','newsletters','enrich','signals','build'] as const;
export type StepName = typeof STEPS[number];
export const ACTIVE_STATUSES: readonly string[] = ['queued','running','cancelling'];
export interface Run {
  id: string; workspace_id: string; user_id: string | null; day: string; requested_steps: StepName[];
  refresh_hn: boolean; origin: 'manual' | 'schedule'; status: string; created_at: Date; started_at: Date | null; finished_at: Date | null;
  /** Set by requestRun when the workspace already had an active run. */
  existing?: boolean;
}
export interface Step {
  run_id: string; name: StepName; position: number; status: string; counts: Record<string,number>;
  message: string; started_at: Date | null; finished_at: Date | null;
}
/** One graphile-worker queue per workspace: jobs in a queue run one at a time, in order. */
export const workspaceQueue = (workspaceId: string) => `workspace:${workspaceId}`;
/** Re-embedding is instance-wide, so it has one dedicated serial queue. */
export const REEMBED_QUEUE = 'reembed';
export async function enqueueStep(db: Kysely<Database>, id: string, name: StepName, workspaceId: string): Promise<void> {
  await sql`select graphile_worker.add_job(${`pipeline_${name}`}, ${JSON.stringify({runId:id})}::json,
    queue_name := ${workspaceQueue(workspaceId)}, max_attempts := 1, job_key := ${`pipeline:${id}:${name}`})`.execute(db);
}
/** Called only after session authorization. Creation and enqueue commit together. */
export async function requestRun(db: Kysely<Database>, workspace: string, user: string, day: string,
  steps: readonly StepName[] = STEPS, refreshHn = false, opts: { origin?: 'manual' | 'schedule' } = {}): Promise<Run> {
  validateDay(day);
  if (!steps.length || new Set(steps).size !== steps.length || steps.some(s=>!STEPS.includes(s))) throw new Error('Invalid steps');
  const origin = opts.origin ?? 'manual';
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspace},51))`.execute(trx);
    if (!await workspaceEmailVerified(trx, workspace)) throw new EmailNotVerifiedError();
    const billingBlock = await billingRunCheck(trx, workspace);
    if (billingBlock.blocked) throw new BillingRunError(billingBlock.state, billingBlock.message!);
    const existing = (await sql<Run>`select * from pipeline_run where workspace_id=${workspace}
      and status in ('queued','running','cancelling')`.execute(trx)).rows[0];
    if (existing) return {...existing, existing: true};
    if (origin === 'manual' && steps.includes('build')) await checkManualBuildAllowed(trx, workspace);
    const run = (await sql<Run>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,refresh_hn,origin)
      values(${workspace},${user},${day},${[...steps]}::text[],${refreshHn},${origin}) returning *`.execute(trx)).rows[0]!;
    for (const [position,name] of steps.entries()) await sql`insert into pipeline_step(run_id,workspace_id,name,position)
      values(${run.id},${workspace},${name},${position})`.execute(trx);
    await enqueueStep(trx,run.id,steps[0]!,workspace);
    return run;
  });
}
export async function cancelRun(db: Kysely<Database>, workspace: string, id: string): Promise<void> {
  await sql`update pipeline_run set status='cancelling' where id=${id} and workspace_id=${workspace}
    and status in ('queued','running')`.execute(db);
}
export async function recoverRuns(db: Kysely<Database>): Promise<void> {
  await db.transaction().execute(async trx => {
    await sql`update pipeline_step set status='failed',message='Interrupted when the core stopped. Start a new run.',finished_at=now()
      where status in ('queued','running') and run_id in (select id from pipeline_run where status in ('running','cancelling'))`.execute(trx);
    await sql`update pipeline_run set status='failed',finished_at=now() where status in ('running','cancelling')`.execute(trx);
    await sql`update api_token set revoked_at=coalesce(revoked_at,now()) where pipeline_run_id in
      (select id from pipeline_run where status in ('failed','cancelled','done'))`.execute(trx);
    await sql`update hn_fetch_claim set run_id=null where run_id in
      (select id from pipeline_run where status in ('failed','cancelled','done'))`.execute(trx);
  });
}
export async function claimHn(db: Kysely<Database>, day: string, run: Run): Promise<boolean> {
  await sql`insert into hn_fetch_claim(day) values(${day}) on conflict do nothing`.execute(db);
  return (await sql`update hn_fetch_claim set run_id=${run.id} where day=${day} and run_id is null
    and (completed_at is null or ${run.refresh_hn}) returning day`.execute(db)).rows.length>0;
}
