import { runProposalJob } from '../interests/jobs.ts';
import { parsePositiveInt } from '../config.ts';
import { withLegacyEnv } from '../env.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { resolveEnrichConfig } from '../models/settings.ts';
import { runReembedJob } from '../models/reembed.ts';
import { runMailJob } from '../mail/send.ts';
import { runBillingCleanupTask } from '../billing/cleanup.ts';
import { runDeferredEditionMail } from '../mail/edition.ts';
import { runSignupRequestJob } from '../signup/requests.ts';
import { run, Logger as WorkerLogger, type TaskList } from 'graphile-worker';
import type { Pool } from 'pg';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { STEPS, enqueueStep, recoverRuns, type Run, type StepName } from './runs.ts';
import { configureJobConcurrency } from '../enrich/claim.ts';
import { PREFETCH_ERROR_RETRY_MS, PREFETCH_WATCHDOG_MS, runSharedPrefetchJob, scheduleNextPrefetch, syncPrefetchSchedule, watchPrefetchSchedule } from '../prefetch/runner.ts';
import type { SsrfDeps } from '../enrich/ssrf.ts';
import { recordErrorSafely, unexpectedErrorCode } from '../operations/errors.ts';
export interface StepResult { status?: 'done'|'skipped'|'failed'; message: string; counts?: Record<string,number> }
export interface StepContext {
  run: Run; signal: AbortSignal; check: () => Promise<void>;
  progress: (counts: Record<string,number>, message: string) => Promise<void>;
}
export type StepHandler = (ctx: StepContext) => Promise<StepResult>;
export type Handlers = Partial<Record<StepName,StepHandler>>;
export class StepFailure extends Error {
  /** A fixed, safe error code recorded in error_event. */
  readonly code: string;
  /** Optional counts to store on the failed step (for example how many items were skipped). */
  readonly counts?: Record<string, number>;
  constructor(message: string, code = 'job-failed', counts?: Record<string, number>) {
    super(message);
    this.name = 'StepFailure';
    this.code = code;
    this.counts = counts;
  }
}
export function makePipelineTasks(db: Kysely<Database>, handlers: Handlers, shutdown: AbortSignal): TaskList {
  return Object.fromEntries(STEPS.map(name=>[`pipeline_${name}`,async (payload: unknown) => {
    const id = (payload as {runId?:unknown})?.runId;
    if (typeof id !== 'string') return;
    const row = (await sql<Run>`select * from pipeline_run where id::text=${id}
      and status in ('queued','running','cancelling')`.execute(db)).rows[0];
    if (!row) return;
    const claimed = await db.transaction().execute(async trx=> {
      await sql`select id from pipeline_run where id=${row.id} for update`.execute(trx);
      const result = await sql`update pipeline_step set status='running',started_at=now(),message='Starting.'
        where run_id=${row.id} and name=${name} and status='queued' returning name`.execute(trx);
      if (!result.rows.length) return false;
      await sql`update pipeline_run set status=case when status='cancelling' then status else 'running' end,
        started_at=coalesce(started_at,now()) where id=${row.id}`.execute(trx);
      return true;
    });
    if (!claimed) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    shutdown.addEventListener('abort',abort,{once:true});
    // Per-item Stop checks reuse a status read less than 250 ms old; the timer below forces a fresh
    // read at that rate, so a run still notices Stop within one timer tick without a query per item.
    let lastCheckAt = 0;
    const check = async (force = false) => {
      if (shutdown.aborted) abort();
      const now = Date.now();
      if (force || now - lastCheckAt >= 250) {
        lastCheckAt = now;
        const current = (await sql<{status:string}>`select status from pipeline_run where id=${row.id}`.execute(db)).rows[0];
        if (current?.status !== 'running') abort();
      }
      controller.signal.throwIfAborted();
    };
    // Also interrupt a child process while it is waiting on I/O.
    let checking = false;
    const timer = setInterval(()=> {
      if (!checking) { checking=true; void check(true).catch(abort).finally(()=>{checking=false;}); }
    },250);
    let result: StepResult;
    try {
      await check(true);
      const handler = handlers[name];
      if (!handler) throw new StepFailure('This step is not available.');
      result = await handler({run:row,signal:controller.signal,check,
        progress: async (counts,message)=> { await sql`update pipeline_step set counts=${JSON.stringify(counts)}::jsonb,
          message=${message} where run_id=${row.id} and name=${name}`.execute(db); }});
      await check();
    } catch (error) {
      if (!shutdown.aborted && !controller.signal.aborted) {
        await recordErrorSafely(db, { place: `task:pipeline_${name}`,
          code: error instanceof StepFailure ? error.code : unexpectedErrorCode(error, 'unexpected-error'), error });
      }
      result={status:'failed',message:shutdown.aborted?'Interrupted when the core stopped. Start a new run.':
        controller.signal.aborted?'Stopped by the reader.':error instanceof StepFailure?error.message:'This step failed. Check its settings and try again.',
        ...(error instanceof StepFailure && error.counts ? {counts:error.counts} : {})};
    } finally { clearInterval(timer); shutdown.removeEventListener('abort',abort); }
    await db.transaction().execute(async trx=> {
      const current=(await sql<Run>`select * from pipeline_run where id=${row.id} for update`.execute(trx)).rows[0]!;
      const cancelled=current.status==='cancelling' && !shutdown.aborted;
      const status=cancelled?'cancelled':result.status??'done';
      await sql`update pipeline_step set status=${status},message=${result.message},
        counts=coalesce(${result.counts?JSON.stringify(result.counts):null}::jsonb,counts),finished_at=now()
        where run_id=${row.id} and name=${name}`.execute(trx);
      const stop=cancelled||shutdown.aborted||(status==='failed'&&['enrich','build'].includes(name));
      if (stop) await sql`update pipeline_step set status=${cancelled?'cancelled':'skipped'},
        message=${cancelled?'Stopped by the reader.':'Skipped because the run could not continue.'},finished_at=now()
        where run_id=${row.id} and status='queued'`.execute(trx);
      const next=(await sql<{name:StepName}>`select name from pipeline_step where run_id=${row.id}
        and status='queued' order by position limit 1`.execute(trx)).rows[0];
      if (next) await enqueueStep(trx,row.id,next.name,row.workspace_id);
      else await sql`update pipeline_run set status=${cancelled?'cancelled':stop?'failed':'done'},finished_at=now() where id=${row.id}`.execute(trx);
    });
  }]));
}
/**
 * Logs only failed/warned task names and the level; drops debug/info and every message/meta/stack,
 * which may hold data. Point operators at lf errors for details (#30).
 */
export function workerLogger(): WorkerLogger {
  return new WorkerLogger((scope) => (level) => {
    if (level !== 'error' && level !== 'warning') return;
    const raw = typeof scope.taskIdentifier === 'string' ? scope.taskIdentifier : '';
    const task = /^[A-Za-z0-9_:.-]{1,80}$/.test(raw) ? raw : 'unknown';
    const line = `Job runner: ${level}: task ${task} (see lf errors)`;
    if (level === 'error') console.error(line);
    else console.warn(line);
  });
}
export interface StartJobsOptions { concurrency?: number; extraTasks?: TaskList; network?: SsrfDeps; prefetchIdleMs?: number; prefetchWatchdogMs?: number; pollIntervalMs?: number }
export async function startJobs(pool: Pool, db: Kysely<Database>, handlers: Handlers, enabled = process.env.LF_JOBS !== 'off', enrich?: EnrichConfig, options: StartJobsOptions = {}) {
  if (!enabled) return {active:false,stop:async()=>{}};
  const concurrency = options.concurrency ?? parsePositiveInt(withLegacyEnv(process.env).LF_JOB_CONCURRENCY, 1);
  configureJobConcurrency(concurrency);
  // One core runner per database; prevents startup recovery racing another core.
  const lease=await pool.connect();
  if (!(await lease.query('select pg_try_advisory_lock(5151,1) as ok')).rows[0].ok) {
    lease.release(); throw new Error('A core job runner is already active.');
  }
  const shutdown=new AbortController();
  let watchdog: ReturnType<typeof setInterval> | undefined;
  try {
    await recoverRuns(db);
    // The lease guarantees no other runner is active, so any graphile-worker locks left behind
    // belong to a process that died without a clean stop. Release them now instead of waiting
    // graphile-worker's four-hour stale-lock expiry, which would leave those workspaces queued.
    await sql`select graphile_worker.force_unlock_workers(array(
      select locked_by from graphile_worker._private_jobs where locked_by is not null
      union
      select locked_by from graphile_worker._private_job_queues where locked_by is not null
    ))`.execute(db);
    await sql`update interest_job set status='failed',message='Interrupted when the core stopped. Make proposals again.',finished_at=now() where status='running'`.execute(db);
    await sql`update embedding_job set status='failed',message='Interrupted when the core stopped. Start it again.',finished_at=now() where status='running'`.execute(db);
    await sql`delete from work_claim where expires_at < now() - interval '1 day'`.execute(db);
    await syncPrefetchSchedule(db);
    const runner=await run({pgPool:pool,taskList:{...makePipelineTasks(db,handlers,shutdown.signal),
      interest_proposals:async payload=>runProposalJob(db,await resolveEnrichConfig(db,enrich),payload,()=>shutdown.signal.throwIfAborted()),
      reembed:async payload=>runReembedJob(db,await resolveEnrichConfig(db,enrich),payload,()=>shutdown.signal.throwIfAborted()),
      mail_send:async (payload,helpers)=>runMailJob(db,payload,{attempt:helpers.job.attempts,maxAttempts:helpers.job.max_attempts}),
      edition_mail_deferred:async payload=>runDeferredEditionMail(db,payload),
      billing_cleanup:async payload=>runBillingCleanupTask(db,payload),
      signup_request:async payload=>runSignupRequestJob(db,payload),
      shared_prefetch:async ()=>{
        try {
          const config=await resolveEnrichConfig(db,enrich);
          await runSharedPrefetchJob(db,config,{network:options.network,idleMs:options.prefetchIdleMs,signal:shutdown.signal});
        } catch(error) {
          if (shutdown.signal.aborted) return;
          await recordErrorSafely(db, { place: 'task:shared_prefetch', code: unexpectedErrorCode(error, 'job-failed'), error });
          console.warn('Job runner: warning: task shared_prefetch (see lf errors)');
          await scheduleNextPrefetch(db,PREFETCH_ERROR_RETRY_MS).catch(()=>{});
        } finally {
          // Keep the task handler total even when model settings cannot be read.
        }
      },
      ...(options.extraTasks ?? {})},
      logger: workerLogger(), concurrency,parsedCronItems:[],crontab:'',noHandleSignals:true,
      ...(options.pollIntervalMs !== undefined ? {pollInterval:Math.max(1,options.pollIntervalMs)} : {})});
    const watchdogMs=Math.max(10,options.prefetchWatchdogMs??PREFETCH_WATCHDOG_MS);
    watchdog=setInterval(()=>{ void watchPrefetchSchedule(db).catch(()=>{}); },watchdogMs);
    watchdog.unref?.();
    return {active:true,stop:async()=> { shutdown.abort(); if(watchdog)clearInterval(watchdog); try { await runner.stop(); } finally {
      await lease.query('select pg_advisory_unlock(5151,1)'); lease.release();
    } }};
  } catch (error) { if(watchdog)clearInterval(watchdog); await lease.query('select pg_advisory_unlock(5151,1)'); lease.release(); throw error; }
}
