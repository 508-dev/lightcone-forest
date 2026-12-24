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
  isAdmin: boolean;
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
    disabled_at: Date | null;
    is_admin: boolean;
  }>`
    select t.id, t.user_id, t.workspace_id, t.scopes, t.source_id, t.name, t.revoked_at, l.disabled_at, u.is_admin
    from api_token t
    join app_user u on u.id = t.user_id
    left join login_identity l on l.user_id = t.user_id
    where t.token_hash = ${hash}
  `.execute(systemDb);
  const row = result.rows[0];
  if (!row || row.revoked_at != null || row.disabled_at != null) return null;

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
    isAdmin: row.is_admin,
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
