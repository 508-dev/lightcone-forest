import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { assignPlan } from '../quotas.ts';
import { cancelRun } from '../pipeline/runs.ts';
import type { AccountRow } from './queries.ts';

export type ConsoleSource = 'console' | 'cli';
export type ConsoleAction = 'suspend' | 'unsuspend' | 'plan_assign' | 'export' | 'waitlist_invite' | 'waitlist_remove' | 'billing_comp' | 'billing_uncomp';

export interface ActionInput {
  /** Signed-in admin for web actions; null for the CLI or a deleted account. */
  actorUserId?: string | null;
  /** The account the action is about, when there is one. */
  targetUserId?: string | null;
  source?: ConsoleSource;
  action: ConsoleAction;
  note?: string | null;
  detail?: unknown;
}

function cleanNote(note: string | null | undefined): string | null {
  const text = note?.trim() ?? '';
  if (!text) return null;
  if (text.length > 1000) throw new Error('The note must be 1000 characters or fewer.');
  return text;
}

/** Append one row to the operator action log. */
export async function logAdminAction(db: Kysely<Database>, input: ActionInput): Promise<void> {
  const note = cleanNote(input.note);
  await sql`insert into admin_action (actor_user_id, target_user_id, source, action, note, detail)
    values (${input.actorUserId ?? null}, ${input.targetUserId ?? null}, ${input.source ?? 'console'},
      ${input.action}, ${note}, ${JSON.stringify(input.detail ?? {})}::jsonb)
  `.execute(db);
}

export interface AccountActionOptions {
  actorUserId?: string | null;
  source?: ConsoleSource;
  note?: string | null;
}

export type AccountActionError = 'not-found' | 'last-admin' | 'not-suspended';

export interface AccountActionOutcome {
  ok: boolean;
  error?: AccountActionError;
  changed?: boolean;
}

/**
 * Suspend an account by disabling its sign-in identity (the same `disabled_at` state `lf users
 * disable` uses). The account is signed out everywhere, its API tokens and ingest stop working, and
 * scheduled runs for a workspace where it is the only member pause. Nothing is deleted.
 */
export async function suspendAccount(
  db: Kysely<Database>,
  userId: string,
  opts: AccountActionOptions = {},
): Promise<AccountActionOutcome> {
  const note = cleanNote(opts.note);
  return db.transaction().execute(async trx => {
    // Same lock as account deletion and the old disableLogin, so concurrent admins cannot both go.
    await sql`select pg_advisory_xact_lock(5151, 7)`.execute(trx);
    const row = (await sql<{ id: string; is_admin: boolean; disabled_at: Date | null }>`
      select u.id, u.is_admin, l.disabled_at
      from app_user u join login_identity l on l.user_id = u.id
      where u.id::text = ${userId}
      for update of u, l
    `.execute(trx)).rows[0];
    if (!row) return { ok: false, error: 'not-found' };
    if (row.is_admin && !row.disabled_at) {
      const others = Number((await sql<{ n: string }>`
        select count(*)::text as n from app_user a join login_identity al on al.user_id = a.id
        where a.is_admin and a.id <> ${row.id} and al.disabled_at is null
      `.execute(trx)).rows[0]!.n);
      if (others === 0) return { ok: false, error: 'last-admin' };
    }
    await sql`update login_identity set disabled_at = coalesce(disabled_at, now()), updated_at = now()
      where user_id = ${row.id}`.execute(trx);
    await sql`update user_session set revoked_at = now() where user_id = ${row.id} and revoked_at is null`.execute(trx);
    // Stop spending on this account's sole workspaces: cancel their queued or running runs. Shared
    // workspaces keep running for their other active members.
    const soleWorkspaces = (await sql<{ id: string }>`
      select w.id from workspace w
      where (exists (select 1 from membership m where m.workspace_id = w.id and m.user_id = ${row.id})
          or exists (select 1 from app_user u where u.workspace_id = w.id and u.id = ${row.id}))
        and not exists (select 1 from membership m where m.workspace_id = w.id and m.user_id <> ${row.id})
        and not exists (select 1 from app_user u where u.workspace_id = w.id and u.id <> ${row.id})
    `.execute(trx)).rows;
    for (const workspace of soleWorkspaces) {
      const runs = (await sql<{ id: string }>`select id from pipeline_run
        where workspace_id = ${workspace.id} and status in ('queued','running')`.execute(trx)).rows;
      for (const run of runs) await cancelRun(trx, workspace.id, run.id);
    }
    await logAdminAction(trx, {
      actorUserId: opts.actorUserId ?? null, targetUserId: row.id, source: opts.source ?? 'console',
      action: 'suspend', note,
    });
    return { ok: true, changed: !row.disabled_at };
  });
}

/** Lift a suspension. The account can sign in and use its tokens and schedules again; old sessions stay signed out. */
export async function unsuspendAccount(
  db: Kysely<Database>,
  userId: string,
  opts: AccountActionOptions = {},
): Promise<AccountActionOutcome> {
  const note = cleanNote(opts.note);
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 7)`.execute(trx);
    const row = (await sql<{ id: string; disabled_at: Date | null }>`
      select u.id, l.disabled_at
      from app_user u join login_identity l on l.user_id = u.id
      where u.id::text = ${userId}
      for update of u, l
    `.execute(trx)).rows[0];
    if (!row) return { ok: false, error: 'not-found' };
    if (!row.disabled_at) return { ok: false, error: 'not-suspended' };
    await sql`update login_identity set disabled_at = null, failed_attempts = 0, next_allowed_at = null, updated_at = now()
      where user_id = ${row.id}`.execute(trx);
    await logAdminAction(trx, {
      actorUserId: opts.actorUserId ?? null, targetUserId: row.id, source: opts.source ?? 'console',
      action: 'unsuspend', note,
    });
    return { ok: true, changed: true };
  });
}

export interface AssignPlanOptions {
  actorUserId?: string | null;
  targetUserId: string;
  planName: string;
  source?: ConsoleSource;
  note?: string | null;
}

/** Assign a plan to the account's home workspace using #26's assignPlan, then log the action. */
export async function assignAccountPlan(
  db: Kysely<Database>,
  opts: AssignPlanOptions,
): Promise<{ ok: true; plan: string; previous: string; workspaceId: string } | { ok: false; error: 'not-found' }> {
  const note = cleanNote(opts.note);
  return db.transaction().execute(async trx => {
    const row = (await sql<{ workspace_id: string; plan: string }>`
      select u.workspace_id, w.plan
      from app_user u
      join login_identity l on l.user_id = u.id
      join workspace w on w.id = u.workspace_id
      where u.id::text = ${opts.targetUserId} and not w.is_demo
      for update of w
    `.execute(trx)).rows[0];
    if (!row) return { ok: false, error: 'not-found' as const };
    const assigned = await assignPlan(trx, row.workspace_id, opts.planName);
    await logAdminAction(trx, {
      actorUserId: opts.actorUserId ?? null, targetUserId: opts.targetUserId, source: opts.source ?? 'console',
      action: 'plan_assign', note, detail: { plan: assigned.plan, previous: row.plan },
    });
    return { ok: true as const, plan: assigned.plan, previous: row.plan, workspaceId: row.workspace_id };
  });
}

/** Same plan assignment for the existing `lf plans assign` CLI, logging it as a CLI action too. */
export async function assignWorkspacePlanCli(
  db: Kysely<Database>,
  workspaceInput: string,
  planName: string,
  opts: { actorUserId?: string | null; note?: string | null } = {},
): Promise<{ workspace: string; plan: string }> {
  return db.transaction().execute(async trx => {
    const row = (await sql<{ id: string; slug: string; plan: string; is_demo: boolean }>`
      select id, slug, plan, is_demo from workspace where id::text = ${workspaceInput} or slug = ${workspaceInput} for update
    `.execute(trx)).rows[0];
    if (!row) throw new Error(`workspace not found: ${workspaceInput}`);
    if (row.is_demo) throw new Error('That is the demo workspace. It has no plan.');
    const owner = (await sql<{ user_id: string }>`
      select m.user_id from membership m join app_user u on u.id = m.user_id
      join login_identity l on l.user_id = u.id
      where m.workspace_id = ${row.id}
      order by (m.role = 'owner') desc, m.created_at, m.user_id limit 1
    `.execute(trx)).rows[0];
    const assigned = await assignPlan(trx, row.id, planName);
    await logAdminAction(trx, {
      actorUserId: opts.actorUserId ?? null, targetUserId: owner?.user_id ?? null, source: 'cli',
      action: 'plan_assign', note: opts.note, detail: { plan: assigned.plan, previous: row.plan },
    });
    return { workspace: assigned.workspace, plan: assigned.plan };
  });
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Spreadsheet formula injection: a leading apostrophe keeps the cell text.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n\t]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const iso = (value: Date | null): string => value ? value.toISOString() : '';

/** The accounts CSV, with the same columns as the accounts table. */
export function accountsCsv(rows: readonly AccountRow[]): string {
  const header = ['Email', 'Created', 'Verified', 'Plan', 'Billing status', 'Last edition', 'Workspaces', 'Suspended', 'Last sign-in'];
  const lines = [header.map(csvCell).join(',')];
  for (const row of rows) {
    lines.push([
      row.email, iso(row.created_at), iso(row.verified_at), row.plan, row.billing_status ?? '', iso(row.last_edition_at),
      row.workspaces, row.suspended_at ? 'yes' : 'no', iso(row.last_sign_in_at),
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
