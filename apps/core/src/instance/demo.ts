import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';

/** The instance setting that names the demo workspace; absent or blank means the demo is off. */
export const DEMO_WORKSPACE_SETTING = 'demo.workspace_id';

export interface DemoWorkspaceRow {
  id: string;
  name: string;
  slug: string;
}

/** Whether a workspace is the marked demo workspace. A tiny query, safe from every module. */
export async function isDemoWorkspace(db: Kysely<Database>, workspaceId: string | null | undefined): Promise<boolean> {
  if (!workspaceId) return false;
  const row = (await sql<{ ok: boolean }>`select is_demo as ok from workspace where id::text = ${workspaceId}`.execute(db)).rows[0];
  return row?.ok === true;
}

/** The one marked demo workspace, if `lf demo init` has been run. */
export async function demoWorkspace(db: Kysely<Database>): Promise<DemoWorkspaceRow | null> {
  const row = (await sql<DemoWorkspaceRow>`select id, name, slug from workspace where is_demo order by created_at, id limit 1`.execute(db)).rows[0];
  return row ?? null;
}

/** The demo workspace the public /demo pages show, or null when the setting is off or stale. */
export async function enabledDemoWorkspace(db: Kysely<Database>): Promise<DemoWorkspaceRow | null> {
  const row = (await sql<DemoWorkspaceRow>`select w.id, w.name, w.slug
    from instance_setting s join workspace w on w.id::text = s.value #>> '{}' and w.is_demo
    where s.key = ${DEMO_WORKSPACE_SETTING} limit 1`.execute(db)).rows[0];
  return row ?? null;
}

export async function demoWorkspaceId(db: Kysely<Database>): Promise<string | null> {
  return (await enabledDemoWorkspace(db))?.id ?? null;
}

export interface DemoSettingsView {
  workspaces: DemoWorkspaceRow[];
  selected: string;
}

export async function demoSettingsView(db: Kysely<Database>): Promise<DemoSettingsView> {
  const workspaces = (await sql<DemoWorkspaceRow>`select id, name, slug from workspace where is_demo order by created_at, id`.execute(db)).rows;
  const selected = (await enabledDemoWorkspace(db))?.id ?? '';
  return { workspaces, selected };
}

/** Turn the public demo on for a marked demo workspace, or off with an empty value. Logged. */
export async function saveDemoWorkspace(
  db: Kysely<Database>, rawWorkspaceId: string | null | undefined, actorUserId: string | null,
): Promise<string> {
  let wanted = (rawWorkspaceId ?? '').trim();
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 33)`.execute(trx);
    if (wanted) {
      const row = (await sql<{ id: string; is_demo: boolean }>`select id, is_demo from workspace where id::text = ${wanted} or slug = ${wanted}`.execute(trx)).rows[0];
      if (!row || !row.is_demo) throw new Error('That workspace is not a demo workspace. Create one with pnpm lf demo init.');
      wanted = row.id;
    }
    const old = (await sql<{ value: unknown }>`select value from instance_setting where key = ${DEMO_WORKSPACE_SETTING}`.execute(trx)).rows[0]?.value ?? null;
    const next = wanted || null;
    if (old === next) return wanted;
    if (next === null) await sql`delete from instance_setting where key = ${DEMO_WORKSPACE_SETTING}`.execute(trx);
    else await sql`insert into instance_setting(key, value) values (${DEMO_WORKSPACE_SETTING}, ${JSON.stringify(next)}::jsonb)
      on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(trx);
    await sql`insert into instance_setting_change(user_id, key, old_value, new_value)
      values (${actorUserId}, ${DEMO_WORKSPACE_SETTING}, ${JSON.stringify(old)}::jsonb, ${JSON.stringify(next)}::jsonb)`.execute(trx);
    return wanted;
  });
}

/**
 * Where a public sign-up link should go while the demo is on: the waitlist form when the
 * instance is in waitlist mode, otherwise /signup (which serves the open form or the waitlist
 * form when waitlist is on). Reads the feature setting directly so public pages stay cheap.
 */
export async function demoSignupTarget(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const raw = withLegacyEnv(env).LF_SIGNUP;
  let mode: unknown = raw;
  if (raw === undefined) {
    mode = (await sql<{ value: unknown }>`select value from instance_setting where key = 'feature.signup'`.execute(db)).rows[0]?.value;
  }
  return mode === 'waitlist' ? '/waitlist' : '/signup';
}
