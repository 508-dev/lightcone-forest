import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Kysely } from 'kysely';
import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration';
import type { Database } from './types.ts';

/**
 * Loads migration modules from a directory of `.ts` files, sorted by name. The
 * migrations are imported directly so Node's built-in type stripping runs them;
 * nothing is compiled.
 */
class TsMigrationProvider implements MigrationProvider {
  private readonly folder: string;

  constructor(folder: string) {
    this.folder = folder;
  }

  async getMigrations(): Promise<Record<string, Migration>> {
    const entries = (await fs.readdir(this.folder))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .sort();
    const migrations: Record<string, Migration> = {};
    for (const file of entries) {
      const url = pathToFileURL(join(this.folder, file)).href;
      const mod = (await import(url)) as Migration;
      migrations[file.replace(/\.ts$/, '')] = mod;
    }
    return migrations;
  }
}

export const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));

async function runMigration(ownerDb: Kysely<Database>, target?: string): Promise<void> {
  const migrator = new Migrator({
    db: ownerDb,
    provider: new TsMigrationProvider(migrationsFolder),
  });
  const { error, results } = target === undefined ? await migrator.migrateToLatest() : await migrator.migrateTo(target);
  for (const result of results ?? []) {
    console.log(`migration ${result.migrationName}: ${result.status}`);
  }
  if (error) throw error;
}

export async function migrate(ownerDb: Kysely<Database>): Promise<void> {
  await runMigration(ownerDb);
}

/** Test helper and upgrade checks: migrate up to and including one named migration. */
export async function migrateTo(ownerDb: Kysely<Database>, target: string): Promise<void> {
  await runMigration(ownerDb, target);
}

/** Read-only startup gate. A pre-UI database may not grant access yet. */
export async function migrationsPending(db: Kysely<Database>): Promise<boolean> {
  const { sql } = await import('kysely');
  const expected = Object.keys(await new TsMigrationProvider(migrationsFolder).getMigrations());
  try {
    const applied = (await sql<{name:string}>`select name from kysely_migration`.execute(db)).rows;
    return expected.some(name=>!applied.some(row=>row.name===name));
  } catch { return true; }
}
