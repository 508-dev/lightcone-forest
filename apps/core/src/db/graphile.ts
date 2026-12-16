import type { Pool } from 'pg';
import { runMigrations } from 'graphile-worker';

/** Run graphile-worker's own migrations, as the worker role (lf_system). */
export async function migrateGraphileWorker(pool: Pool): Promise<void> {
  await runMigrations({ pgPool: pool });
}
