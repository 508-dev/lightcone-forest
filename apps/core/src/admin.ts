import { sql, type Kysely } from 'kysely';
import { tokenScopesSchema } from '@lightcone-forest/schema';
import type { Database } from './db/types.ts';
import { generateToken, hashToken } from './tokens.ts';
import { initializeSchedule } from './instance/features.ts';
import { initializeBilling } from './billing/state.ts';

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'workspace';
}

/** Pick the first free slug: `base`, `base-2`, `base-3`, and so on. */
export async function freeWorkspaceSlug(db: Kysely<Database>, baseInput: string): Promise<string> {
  const base = slugify(baseInput);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    if ((await sql`select 1 from workspace where slug = ${candidate}`.execute(db)).rows.length === 0) return candidate;
  }
}

export async function createWorkspace(
  db: Kysely<Database>,
  name: string,
): Promise<{ id: string; slug: string }> {
  const create = async (trx: Kysely<Database>) => {
    await sql`select pg_advisory_xact_lock(5151, 34)`.execute(trx);
    const slug = await freeWorkspaceSlug(trx, name);
    return (await sql<{ id: string; slug: string }>`
      insert into workspace (name, slug) values (${name}, ${slug})
      returning id, slug
    `.execute(trx)).rows[0]!;
  };
  const inTransaction = (db as unknown as { isTransaction?: boolean }).isTransaction === true;
  const workspace = inTransaction ? await create(db) : await db.transaction().execute(create);
  await initializeSchedule(db, workspace.id);
  await initializeBilling(db, workspace.id);
  return workspace;
}

export async function createUser(
  db: Kysely<Database>,
  workspaceSlug: string,
  handle: string,
  displayName?: string,
): Promise<{ id: string; handle: string }> {
  const ws = (await sql<{ id: string; is_demo: boolean }>`
    select id, is_demo from workspace where slug = ${workspaceSlug}
  `.execute(db)).rows[0];
  if (!ws) throw new Error(`workspace not found: ${workspaceSlug}`);
  if (ws.is_demo) throw new Error('That is the demo workspace. It has no sign-in.');
  const result = await sql<{ id: string; handle: string }>`
    insert into app_user (workspace_id, handle, display_name)
    values (${ws.id}, ${handle}, ${displayName ?? null})
    returning id, handle
  `.execute(db);
  const row = result.rows[0]!;
  // The first user in a workspace is its owner; later ones are members.
  const existing = await sql<{ n: string }>`
    select count(*)::text as n from membership where workspace_id = ${ws.id}
  `.execute(db);
  const role = Number(existing.rows[0]!.n) === 0 ? 'owner' : 'member';
  await sql`
    insert into membership (workspace_id, user_id, role)
    values (${ws.id}, ${row.id}, ${role})
  `.execute(db);
  return row;
}

export async function createSharedSource(
  db: Kysely<Database>,
  opts: { kind: string; platform: string; key: string },
): Promise<{ id: string; key: string }> {
  const result = await sql<{ id: string; key: string }>`
    insert into source (kind, platform, key, scope, owner_workspace_id)
    values (${opts.kind}, ${opts.platform}, ${opts.key}, 'shared', null)
    returning id, key
  `.execute(db);
  return result.rows[0]!;
}

export async function subscribe(
  db: Kysely<Database>,
  workspaceSlug: string,
  sourceKey: string,
): Promise<{ id: string }> {
  const result = await sql<{ id: string }>`
    insert into subscription (workspace_id, source_id)
    select w.id, s.id
    from workspace w, source s
    where w.slug = ${workspaceSlug} and s.key = ${sourceKey} and s.scope = 'shared'
    on conflict (workspace_id, source_id) do nothing
    returning id
  `.execute(db);
  const row = result.rows[0];
  if (!row) {
    throw new Error(`subscribe failed (workspace ${workspaceSlug} or shared source ${sourceKey} not found, or already subscribed)`);
  }
  return row;
}

export interface CreateTokenOptions {
  workspaceSlug: string;
  userHandle: string;
  name: string;
  scopes: string[];
  sourceKey?: string;
}

export async function createToken(
  db: Kysely<Database>,
  opts: CreateTokenOptions,
): Promise<{ token: string; id: string; name: string }> {
  const scopes = tokenScopesSchema.safeParse(opts.scopes);
  if (!scopes.success) {
    throw new Error('invalid scopes; must be one or more of ingest, read, admin, feed');
  }
  const ws = await sql<{ id: string }>`
    select id from workspace where slug = ${opts.workspaceSlug}
  `.execute(db);
  const workspaceId = ws.rows[0]?.id;
  if (!workspaceId) throw new Error(`workspace not found: ${opts.workspaceSlug}`);

  const user = await sql<{ id: string }>`
    select id from app_user where workspace_id = ${workspaceId} and handle = ${opts.userHandle}
  `.execute(db);
  const userId = user.rows[0]?.id;
  if (!userId) throw new Error(`user not found: ${opts.userHandle}`);

  let sourceId: string | null = null;
  if (opts.sourceKey != null) {
    const src = await sql<{ id: string }>`
      select id from source where (key = ${opts.sourceKey} or id::text = ${opts.sourceKey})
        and (scope = 'shared' or owner_workspace_id = ${workspaceId})
    `.execute(db);
    sourceId = src.rows[0]?.id ?? null;
    if (!sourceId) throw new Error(`source not found for workspace: ${opts.sourceKey}`);
  }

  const token = generateToken();
  const hash = hashToken(token);
  const inserted = await sql<{ id: string }>`
    insert into api_token (user_id, workspace_id, name, scopes, token_hash, source_id)
    values (${userId}, ${workspaceId}, ${opts.name}, ${scopes.data}, ${hash}, ${sourceId})
    returning id
  `.execute(db);
  return { token, id: inserted.rows[0]!.id, name: opts.name };
}

export async function revokeTokenByName(db: Kysely<Database>, name: string): Promise<boolean> {
  const result = await sql<{ id: string }>`
    update api_token set revoked_at = now(), updated_at = now()
    where name = ${name} and revoked_at is null
    returning id
  `.execute(db);
  return result.rows.length > 0;
}

export interface SourceRow {
  id: string;
  kind: string;
  platform: string;
  key: string;
  scope: 'shared' | 'personal';
  owner_workspace_id: string | null;
}

export async function getSource(db: Kysely<Database>, sourceId: string): Promise<SourceRow | null> {
  const result = await sql<SourceRow>`
    select id, kind, platform, key, scope, owner_workspace_id from source where id = ${sourceId}
  `.execute(db);
  return result.rows[0] ?? null;
}

/**
 * Find or create the personal `capture:<platform>` source for a workspace. Runs
 * under the caller's scope: within `withUserScope` this creates/reads only the
 * current workspace's source (enforced by the source RLS policies).
 */
export async function getOrCreateCaptureSource(
  db: Kysely<Database>,
  workspaceId: string,
  platform: string,
): Promise<string> {
  const key = `capture:${platform}`;
  const existing = await sql<{ id: string }>`
    select id from source
    where key = ${key} and scope = 'personal' and owner_workspace_id = ${workspaceId}
  `.execute(db);
  if (existing.rows[0]) return existing.rows[0].id;

  await sql`
    insert into source (kind, platform, key, scope, owner_workspace_id)
    values ('capture', ${platform}, ${key}, 'personal', ${workspaceId})
    on conflict (owner_workspace_id, key) where scope = 'personal' do nothing
  `.execute(db);

  const created = await sql<{ id: string }>`
    select id from source
    where key = ${key} and scope = 'personal' and owner_workspace_id = ${workspaceId}
  `.execute(db);
  return created.rows[0]!.id;
}
