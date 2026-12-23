import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

export class EmailNotVerifiedError extends Error {
  constructor() {
    super('Verify your email address before making an edition.');
    this.name = 'EmailNotVerifiedError';
  }
}

/**
 * Whether the workspace may build editions. A workspace is blocked while it has unverified
 * sign-in accounts and no verified active member; workspaces with no sign-in identity at all
 * (CLI-only fixtures and internal workspaces) keep working as before.
 */
export async function workspaceEmailVerified(db: Kysely<Database>, workspaceId: string): Promise<boolean> {
  const row = (await sql<{ verified: boolean; unverified: boolean }>`
    select
      exists (
        select 1 from membership m join login_identity l on l.user_id = m.user_id
        where m.workspace_id = ${workspaceId} and l.disabled_at is null and l.email_verified_at is not null
      ) as verified,
      exists (
        select 1 from membership m join login_identity l on l.user_id = m.user_id
        where m.workspace_id = ${workspaceId} and l.disabled_at is null and l.email_verified_at is null
      ) as unverified
  `.execute(db)).rows[0];
  return !row?.unverified || Boolean(row.verified);
}
