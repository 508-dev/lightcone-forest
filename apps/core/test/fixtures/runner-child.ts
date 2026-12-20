// Child process for the crash-recovery test: starts a runner and hangs inside its first step until
// the parent kills it with SIGKILL, leaving graphile-worker's locks in the database.
import { readConfig } from '../../src/config.ts';
import { createPool, createKysely } from '../../src/db/pool.ts';
import { startJobs } from '../../src/pipeline/runner.ts';

const config = readConfig();
const pool = createPool(config.db, config.db.system);
const db = createKysely(pool);
await startJobs(pool, db, {
  feeds: async () => {
    process.stdout.write('STEP_STARTED\n');
    await new Promise(() => {});
    return { message: 'never' };
  },
});
