import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichmentRow } from './db.ts';

/**
 * Shared work claims. Only one core runs jobs per database, but several jobs in that core run at
 * once. Work that touches a shared item or shared cache is serialised with transaction-scoped
 * advisory locks, so a second workspace waits for the first and then reuses its stored result
 * instead of paying for the same model call twice. Personal items belong to one workspace and need
 * no claim beyond the workspace's serial queue.
 */
const CLAIM_NAMESPACE = 53;

export async function withSharedClaim<T>(
  db: Kysely<Database>,
  shared: boolean,
  keys: readonly string[],
  work: (conn: Kysely<Database>) => Promise<T>,
): Promise<T> {
  if (!shared || keys.length === 0) return work(db);
  const lock = async (conn: Kysely<Database>) => {
    for (const key of [...new Set(keys)].sort()) {
      await sql`select pg_advisory_xact_lock(hashtextextended(${key}, ${CLAIM_NAMESPACE}))`.execute(conn);
    }
  };
  if (db.isTransaction) {
    await lock(db);
    return work(db);
  }
  return db.transaction().execute(async (trx) => {
    await lock(trx);
    return work(trx);
  });
}

export function enrichmentClaimKey(itemId: string, kind: string, hash: string, promptVersion: string, model: string): string {
  return JSON.stringify(['enrichment', itemId, kind, hash, promptVersion, model]);
}

export function themeDocumentClaimKey(model: string, norm: string): string {
  return JSON.stringify(['theme-document', model, norm]);
}

export function themeQueryClaimKey(model: string, template: string, norm: string): string {
  return JSON.stringify(['theme-query', model, template, norm]);
}

export function workspaceThemeClaimKey(workspaceId: string, modelKey: string, norm: string): string {
  return JSON.stringify(['workspace-theme', workspaceId, modelKey, norm]);
}

/** A stored row's identity and state, used to notice a result written while this caller waited. */
export function enrichmentSnapshot(row: EnrichmentRow | null): string | null {
  if (!row) return null;
  const updated = row.updated_at ? new Date(row.updated_at).getTime() : 0;
  return `${row.id}:${row.status}:${updated}`;
}

export function enrichmentChanged(before: string | null, after: EnrichmentRow | null): boolean {
  return after !== null && enrichmentSnapshot(after) !== before;
}

/** The status a caller reports when another caller stored the result while it waited. */
export function storedStatus(row: Pick<EnrichmentRow, 'status'>): 'done' | 'skipped' | 'unsupported' | 'failed' {
  return row.status === 'done' ? 'skipped' : row.status === 'failed' ? 'failed' : 'unsupported';
}
