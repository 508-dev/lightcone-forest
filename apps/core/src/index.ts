import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { assertSafeConfig, checkBindAddress, readConfig, systemPoolSize } from './config.ts';
import { applyLegacyEnv, withLegacyEnv } from './env.ts';
import { noteEmbeddingModel, resolveEnrichConfig } from './models/settings.ts';
import { configureModelConcurrency } from './models/concurrency.ts';
import { createKysely, createPool } from './db/pool.ts';
import { firstRunMessage, issueFirstRunToken } from './first-run.ts';
import { linkSecretWarning } from './db/upgrade-names.ts';
import { migrationsPending } from './db/migrate.ts';
import { pipelineHandlers } from './pipeline/steps.ts';
import { startJobs } from './pipeline/runner.ts';
import { startScheduler } from './schedule.ts';
import { createApp } from './server/app.ts';
import { trustedProxyWarning } from './server/ui/protection.ts';
import type { JobsOff } from './server/ui/system-actions.ts';
import { configureFetchPolicyDb } from './instance/fetch-policy.ts';
import { startMaintenance } from './operations/maintenance.ts';
import { recordError } from './operations/errors.ts';
import { recordCrashAndExit } from './operations/crash.ts';
import { billingEnabled } from './billing/config.ts';
import { ensureBillingStarted } from './billing/state.ts';
import { legalEnvWarning } from './legal/settings.ts';

export async function main(): Promise<void> {
  applyLegacyEnv();
  const config = readConfig();
  const legalWarning = legalEnvWarning(process.env);
  if (legalWarning) console.warn(legalWarning);
  configureModelConcurrency({ chat: config.modelConcurrencyChat, embedding: config.modelConcurrencyEmbedding });
  assertSafeConfig(config, { superuser: false });
  const warning = checkBindAddress(config);
  if (warning) console.warn(warning);
  const proxyWarning = trustedProxyWarning(config.publicBaseUrl);
  if (proxyWarning) console.warn(proxyWarning);
  const appPool = createPool(config.db, config.db.app);
  const systemPool = createPool(config.db, config.db.system, { max: systemPoolSize(config.jobConcurrency) });

  const systemDb = createKysely(systemPool);
  const linkWarning = await linkSecretWarning(systemPool, process.env);
  if (linkWarning) console.warn(linkWarning);
  const jobsOff: JobsOff | undefined = process.env.LF_JOBS === 'off' ? 'LF_JOBS' : await migrationsPending(systemDb) ? 'migrations' : undefined;
  if (jobsOff !== 'migrations') configureFetchPolicyDb(systemDb);
  // The environment may name another embedding model than last time: if so, reset the absolute thresholds.
  if (jobsOff !== 'migrations') {
    const change = await noteEmbeddingModel(systemDb, (await resolveEnrichConfig(systemDb)).embedding.model, null);
    if (change) console.warn(`The embedding model changed; ${change.reset} similarity thresholds went back to their defaults. Re-embed recent items under Settings → Models.`);
  }
  // No account yet: a one-time link for the first run in the browser, new at each start until it is used.
  const setupToken = jobsOff === 'migrations' ? null : await issueFirstRunToken(systemDb);
  if (jobsOff !== 'migrations') {
    await ensureBillingStarted(systemDb).catch(() => {});
    if (await billingEnabled(systemDb).catch(() => false) && !config.publicBaseUrl.startsWith('https://')) {
      console.warn('Billing is on but LF_PUBLIC_BASE_URL is not HTTPS; Stripe Checkout and Customer Portal will return to a plain HTTP address.');
    }
  }
  const jobs = await startJobs(systemPool, systemDb, pipelineHandlers(systemDb, config), !jobsOff, undefined, { concurrency: config.jobConcurrency });
  // The daily schedule runs beside the job runner, never without it (LF_JOBS=off or pending migrations).
  const scheduler = startScheduler(systemDb, { active: jobs.active });
  const maintenance = startMaintenance(systemDb, { active: jobs.active });
  // Process-level unexpected errors are recorded sanitised in error_event (never with their message),
  // then the process exits: at most 3 s after the error even if the insert hangs.
  const recordCrash = (place: string, code: string, error: unknown) => {
    recordCrashAndExit({
      record: () => recordError(systemDb, { place, code, error }),
      exit: code => process.exit(code),
    });
  };
  process.on('uncaughtException', (error) => {
    console.error('Uncaught exception recorded.');
    recordCrash('process:uncaught-exception', 'uncaught-exception', error);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection recorded.');
    recordCrash('process:unhandled-rejection', 'unhandled-rejection', reason);
  });
  // The UI offers runs only when this process's runner really started.
  const app = createApp({
    config,
    appDb: createKysely(appPool),
    systemDb,
  }, {}, { jobsEnabled: jobs.active, jobsOff }, { expectsJobs: withLegacyEnv(process.env).LF_JOBS !== 'off' });

  const server = serve(
    { fetch: app.fetch, hostname: config.host, port: config.port },
    (info) => {
      console.log(`Lightcone Forest core listening on http://${info.address}:${info.port}`);
      if (setupToken) console.log(firstRunMessage(config.publicBaseUrl, setupToken));
    },
  );
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await scheduler.stop();
    await maintenance.stop();
    await jobs.stop();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    configureFetchPolicyDb(undefined);
    await Promise.all([appPool.end(), systemPool.end()]);
  };
  process.once('SIGINT', () => { void stop(); });
  process.once('SIGTERM', () => { void stop(); });
}

const invokedPath = process.argv[1];
const isMain =
  typeof invokedPath === 'string' && import.meta.url === pathToFileURL(invokedPath).href;
if (isMain) {
  main().catch((error: unknown) => {
    // Our own refusals are written for the operator and carry no secrets; anything else stays generic.
    const own = error instanceof Error && /^(Refusing to start|A core job runner is already active)/.test(error.message);
    console.error(own ? (error as Error).message : 'Core could not start. Check database migrations and job runner status.');
    process.exitCode = 1;
  });
}
