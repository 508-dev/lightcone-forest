import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { sql } from 'kysely';
import { fileURLToPath } from 'node:url';
import { setupTestDb, teardownTestDb, createWorkspaceUser } from './helpers.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { waitFor } from './run-fixtures.ts';

test('a runner killed mid-step leaves no queue lock for the next runner', { timeout: 30_000 }, async () => {
  const t = await setupTestDb();
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Crash workspace', 'reader');
    await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-04', ['feeds']);
    const fixture = fileURLToPath(new URL('./fixtures/runner-child.ts', import.meta.url));
    child = spawn(process.execPath, [fixture], {
      env: { ...process.env, LF_DB_NAME: t.name, LF_DB_HOST: t.config.host, LF_DB_PORT: String(t.config.port), LF_JOBS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error(`child never started a step: ${output}`)), 10_000);
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('STEP_STARTED')) { clearTimeout(timer); resolve(); }
      };
      child!.stdout!.on('data', onData);
      child!.stderr!.on('data', onData);
      child!.once('exit', (code, signal) => {
        if (!output.includes('STEP_STARTED')) { clearTimeout(timer); reject(new Error(`child exited before step: ${code}/${signal} ${output}`)); }
      });
    });
    const locked = (await sql<{ locked_by: string | null }>`select locked_by from graphile_worker._private_job_queues
      where queue_name = ${`workspace:${ws.workspaceId}`}`.execute(t.systemDb)).rows[0];
    assert.ok(locked?.locked_by, 'the dead worker still holds the queue lock');
    child.kill('SIGKILL');
    await new Promise<void>(resolve => child!.once('exit', () => resolve()));
    child = undefined;

    jobs = await startJobs(t.systemPool, t.systemDb, { feeds: async () => ({ message: 'Polled.' }) });
    assert.equal((await sql`select * from graphile_worker._private_job_queues where locked_by is not null`.execute(t.systemDb)).rows.length, 0,
      'start-up released every stale worker lock');
    const run = await requestRun(t.systemDb, ws.workspaceId, ws.userId, '2026-03-04', ['feeds']);
    await waitFor(
      async () => (await sql<{ status: string }>`select status from pipeline_run where id = ${run.id}`.execute(t.systemDb)).rows[0]!.status,
      status => status === 'done',
      10_000,
    );
  } finally {
    if (child) { child.kill('SIGKILL'); await new Promise<void>(resolve => child!.once('exit', () => resolve())); }
    if (jobs) await jobs.stop();
    await teardownTestDb(t);
  }
});
