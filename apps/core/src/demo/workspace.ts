import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { canonicalTimezone } from '../edition/window.ts';
import { getSetting, setSetting } from '../edition/settings.ts';
import { addPack } from '../packs/actions.ts';
import { PACKS, packById, type Pack } from '../packs/schema.ts';
import { DEFAULT_TIME, latestPastSlot } from '../schedule.ts';

/** The fixed slug and handle of the one demo workspace per instance. */
export const DEMO_WORKSPACE_SLUG = 'demo';
export const DEMO_OWNER_HANDLE = 'demo';
export const DEMO_DEFAULT_PACK = 'tech-news';

/** Resolve the --pack flag: an id, a name slug, or a unique id prefix such as "tech". */
export function resolveDemoPack(input: string | undefined): Pack {
  const raw = (input ?? DEMO_DEFAULT_PACK).trim();
  if (!raw) throw new Error(`--pack needs a pack id. Choose from: ${PACKS.map(pack => pack.id).join(', ')}.`);
  const direct = packById(raw);
  if (direct) return direct;
  const byName = PACKS.find(pack => pack.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') === raw.toLowerCase());
  if (byName) return byName;
  const prefixes = PACKS.filter(pack => pack.id.startsWith(raw.toLowerCase()));
  if (prefixes.length === 1) return prefixes[0]!;
  throw new Error(`Unknown starter pack "${raw}". Choose from: ${PACKS.map(pack => pack.id).join(', ')}.`);
}

export interface DemoInitOptions {
  pack?: string;
  timezone?: string;
  now?: Date;
}

export interface DemoInitResult {
  created: boolean;
  workspace: { id: string; name: string; slug: string };
  owner: { id: string; handle: string; login: false };
  pack: { id: string; name: string; feeds: number };
  timezone: string;
  schedule: { enabled: boolean; localTime: string; lastDay: string | null };
}

/**
 * Create the public demo workspace, or bring an existing one to its intended shape without
 * duplicating anything. The owner is a minimal non-login app_user needed by pipeline_run and the
 * scheduler; it has no login_identity, email or password and cannot be signed in to.
 */
export async function initDemoWorkspace(db: Kysely<Database>, options: DemoInitOptions = {}): Promise<DemoInitResult> {
  const pack = resolveDemoPack(options.pack);
  const explicitZone = options.timezone?.trim();
  const wantedZone = explicitZone === undefined ? 'UTC' : canonicalTimezone(explicitZone);
  if (!wantedZone) throw new Error(`Unknown time zone "${explicitZone}". Use an IANA name such as UTC or Europe/Berlin.`);
  const now = options.now ?? new Date();

  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 33)`.execute(trx);
    let existing = (await sql<{ id: string; name: string; slug: string; is_demo: boolean }>`
      select id, name, slug, is_demo from workspace where is_demo limit 1
    `.execute(trx)).rows[0];
    let created = false;
    if (!existing) {
      const clash = (await sql<{ id: string; is_demo: boolean }>`select id, is_demo from workspace where slug = ${DEMO_WORKSPACE_SLUG}`.execute(trx)).rows[0];
      if (clash) throw new Error(`A workspace already uses the slug "${DEMO_WORKSPACE_SLUG}" but is not the demo workspace. Rename it first.`);
      existing = (await sql<{ id: string; name: string; slug: string; is_demo: boolean }>`
        insert into workspace(name, slug, is_demo) values ('Demo edition', ${DEMO_WORKSPACE_SLUG}, true)
        returning id, name, slug, is_demo
      `.execute(trx)).rows[0]!;
      created = true;
    }
    const workspaceId = existing.id;

    let owner = (await sql<{ id: string }>`select id from app_user where workspace_id = ${workspaceId} and handle = ${DEMO_OWNER_HANDLE}`.execute(trx)).rows[0];
    if (!owner) {
      owner = (await sql<{ id: string }>`insert into app_user(workspace_id, handle) values (${workspaceId}, ${DEMO_OWNER_HANDLE})
        returning id`.execute(trx)).rows[0]!;
    }
    await sql`insert into membership(workspace_id, user_id, role) values (${workspaceId}, ${owner.id}, 'owner')
      on conflict (workspace_id, user_id) do nothing`.execute(trx);

    // Time zone: stored explicitly on creation; later only an explicit flag may change it.
    if (created || explicitZone !== undefined) {
      const current = await getSetting(trx, workspaceId, 'edition.timezone');
      if (created || current !== wantedZone) await setSetting(trx, workspaceId, 'edition.timezone', wantedZone);
    }
    const timezone = String(await getSetting(trx, workspaceId, 'edition.timezone'));

    // Hacker News shared source and subscription.
    await sql`insert into source(kind, platform, key, scope, config)
      values ('hn', 'hacker-news', 'hn:front', 'shared', '{"title":"Hacker News"}'::jsonb)
      on conflict do nothing`.execute(trx);
    const hn = (await sql<{ id: string }>`select id from source where key = 'hn:front' and scope = 'shared'`.execute(trx)).rows[0]!;
    await sql`insert into subscription(workspace_id, source_id, folder, folder_order)
      values (${workspaceId}, ${hn.id}, null, 0)
      on conflict (workspace_id, source_id) do nothing`.execute(trx);

    // One starter pack, once. addPack subscribes to shared RSS sources only.
    const hasPack = (await sql<{ ok: boolean }>`select exists(select 1 from subscription
      where workspace_id = ${workspaceId} and pack_id = ${pack.id}) as ok`.execute(trx)).rows[0]?.ok === true;
    if (!hasPack) await addPack(trx, workspaceId, pack.id);

    // Daily schedule, on at 06:00 in the workspace's zone, created once. last_day starts at the
    // latest past slot so the first run is the next one, not a catch-up for today.
    await sql`insert into edition_schedule(workspace_id, enabled, local_time, last_day)
      values (${workspaceId}, true, ${DEFAULT_TIME}, ${latestPastSlot(now, DEFAULT_TIME, timezone)})
      on conflict (workspace_id) do nothing`.execute(trx);
    const schedule = (await sql<{ enabled: boolean; local_time: string; last_day: string | null }>`
      select enabled, local_time, last_day from edition_schedule where workspace_id = ${workspaceId}
    `.execute(trx)).rows[0]!;

    return {
      created,
      workspace: { id: workspaceId, name: existing.name, slug: existing.slug },
      owner: { id: owner.id, handle: DEMO_OWNER_HANDLE, login: false as const },
      pack: { id: pack.id, name: pack.name, feeds: pack.feeds.length },
      timezone,
      schedule: { enabled: schedule.enabled, localTime: schedule.local_time, lastDay: schedule.last_day },
    };
  });
}
