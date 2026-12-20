import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser } from './helpers.ts';
import { readConfig } from '../src/config.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { requestRun } from '../src/pipeline/runs.ts';

test('two workspace runs share the same host request limit', { timeout: 30000 }, async () => {
  const t = await setupTestDb({ systemPoolMax: 10 });
  let jobs: Awaited<ReturnType<typeof startJobs>> | undefined;
  try {
    for (const name of ['Host run one', 'Host run two']) {
      const workspace = await createWorkspaceUser(t.systemDb, name, 'reader');
      const config = { url: `https://two-runs.example/${workspace.workspaceId}`, title: name, consecutiveErrors: 0 };
      const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
        values('rss','rss',${name},'personal',${workspace.workspaceId},${JSON.stringify(config)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
      await sql`insert into subscription(workspace_id,source_id) values(${workspace.workspaceId},${source.id})`.execute(t.systemDb);
      await requestRun(t.systemDb, workspace.workspaceId, workspace.userId, '2026-01-01', ['feeds']);
    }
    let active = 0, peak = 0, calls = 0, overlapped = false;
    const handlers = pipelineHandlers(t.systemDb, { ...readConfig(), db: t.config }, { network: {
      resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchFn: async () => {
        calls++; peak = Math.max(peak, ++active);
        try {
          if (calls === 1) {
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
              const row = (await sql<{n:number}>`select count(*)::int as n from pipeline_step where name='feeds' and status='running'`.execute(t.systemDb)).rows[0]!;
              if (row.n === 2) { overlapped = true; break; }
              await new Promise<void>(resolve => setTimeout(resolve, 20));
            }
          }
          await new Promise<void>(resolve => setTimeout(resolve, 80));
          return new Response('<rss version="2.0"><channel><title>Fixture</title></channel></rss>');
        } finally { active--; }
      },
    } });
    jobs = await startJobs(t.systemPool, t.systemDb, handlers, true, undefined, { concurrency: 2 });
    const deadline = Date.now() + 15_000;
    for (;;) {
      const rows = (await sql<{status:string}>`select status from pipeline_run`.execute(t.systemDb)).rows;
      if (rows.length === 2 && rows.every(row => row.status === 'done')) break;
      if (Date.now() >= deadline) throw new Error('workspace runs did not complete');
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
    assert.equal(calls, 2);
    assert.ok(overlapped, 'both workspace steps were running at once');
    assert.equal(peak, 1);
  } finally {
    await jobs?.stop();
    await teardownTestDb(t);
  }
});
