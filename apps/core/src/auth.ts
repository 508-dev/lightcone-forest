import { sql, type Kysely } from 'kysely';
import type { Database } from './db/types.ts';
import { hashToken } from './tokens.ts';

export interface AuthToken {
  id: string;
  userId: string;
  workspaceId: string;
  scopes: string[];
  sourceId: string | null;
  name: string;
}

export async function resolveToken(
  systemDb: Kysely<Database>,
  token: string,
): Promise<AuthToken | null> {
  const hash = hashToken(token);
  const result = await sql<{
    id: string;
    user_id: string;
    workspace_id: string;
    scopes: string[];
    source_id: string | null;
    name: string;
    revoked_at: string | null;
  }>`
    select id, user_id, workspace_id, scopes, source_id, name, revoked_at
    from api_token
    where token_hash = ${hash}
  `.execute(systemDb);
  const row = result.rows[0];
  if (!row || row.revoked_at != null) return null;

  // Best-effort last_used_at update; never fail the request over it.
  await sql`update api_token set last_used_at = now() where id = ${row.id}`
    .execute(systemDb)
    .catch(() => {});

  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    scopes: row.scopes,
    sourceId: row.source_id,
    name: row.name,
  };
}

/**
 * Resolve a bearer token to its user/workspace/scopes. Runs on the system
 * handle (lf_system, BYPASSRLS) because we are authenticating before any user
 * scope exists. Only the SHA-256 hash of the token is ever compared.
 */
export async function authenticate(
  systemDb: Kysely<Database>,
  authorization: string | undefined,
): Promise<AuthToken | null> {
  if (authorization == null || !authorization.startsWith('Bearer ')) return null;
  const token = authorization.slice('Bearer '.length).trim();
  if (token === '') return null;
  return resolveToken(systemDb, token);
}
