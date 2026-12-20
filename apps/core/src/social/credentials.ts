import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { encryptSecret, type Network } from './crypto.ts';
import { checkSocialAccountAllowed, lockQuota } from '../quotas.ts';

export interface Credential {
  id: string; workspace_id: string; user_id: string; network: Network;
  account_id: string; handle: string; server: string; secret: string | null;
  session_tokens: string | null; created_at: Date; last_used_at: Date | null;
  last_error: string | null; disconnected_at: Date | null;
  next_allowed_at: Date | null;
}
export async function storeCredential(db: Kysely<Database>, input: {
  workspaceId: string; userId: string; network: Network; accountId: string;
  handle: string; server: string; secret: string; tokens?: unknown;
}): Promise<string> {
  const id = randomUUID();
  const context = { id, workspaceId: input.workspaceId, network: input.network };
  // Encrypt before the first database write; a missing key stores nothing.
  const secret = encryptSecret(input.secret, context);
  const tokens = input.tokens ? encryptSecret(JSON.stringify(input.tokens), context) : null;
  const run = async (tx: Kysely<Database>): Promise<string> => {
    await lockQuota(tx, 'social', input.workspaceId);
    await checkSocialAccountAllowed(tx, input.workspaceId);
    await sql`insert into source_credential(id,workspace_id,user_id,network,account_id,handle,server,secret,session_tokens)
      values (${id},${input.workspaceId},${input.userId},${input.network},${input.accountId},${input.handle},${input.server},${secret},${tokens})`.execute(tx);
    return id;
  };
  return db.isTransaction ? run(db) : db.transaction().execute(run);
}
export async function disconnectCredential(db: Kysely<Database>, workspaceId: string, id: string): Promise<void> {
  await sql`update source_credential set secret=null,session_tokens=null,disconnected_at=now()
    where id::text=${id} and workspace_id=${workspaceId}`.execute(db);
}
