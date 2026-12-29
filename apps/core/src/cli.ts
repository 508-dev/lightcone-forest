import { addDays, catchUpHours, leadMinutes, listSchedules, nextSlot, wallClock } from './schedule.ts';
import { proposeInterests } from './interests/proposals.ts';
import { applyFilter, exportFilter, importMode, previewFilterReadOnly } from './filter/file.ts';
import { parseFilter } from './filter/schema.ts';
import { inviteUser, resetLink, disableLogin, listLogins, promoteAdmin } from './login-auth.ts';
import { deleteAccount } from './account/delete.ts';
import { reapplyDeletions } from './account/deletions.ts';
import { exportAccount } from './account/export.ts';
import { importAccountExport, MAX_IMPORT_ZIP_BYTES } from './account/import.ts';
import { normalizeEmail } from './passwords.ts';
import { createInterface } from 'node:readline/promises';
import { once } from 'node:events';
import { generateSecretsKey } from './social/crypto.ts';
import { listSocial } from './social/list.ts';
import { fetchSocial } from './social/poll.ts';
import { addFeed, listFeeds, unsubscribeFeed, workspaceId as resolveWorkspace } from './feeds/admin.ts';
import { exportOpml, importOpml } from './feeds/opml.ts';
import { enrichWindow } from './feeds/enrich.ts';
import { pollFeeds } from './feeds/poll.ts';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Client, Pool } from 'pg';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { assertSafeConfig, readConfig } from './config.ts';
import { createKysely, createPool } from './db/pool.ts';
import { withSystem } from './db/scope.ts';
import { migrate } from './db/migrate.ts';
import { upgradeNames } from './db/upgrade-names.ts';
import { applyLegacyEnv } from './env.ts';
import { migrateGraphileWorker } from './db/graphile.ts';
import * as admin from './admin.ts';
import { resolveEnrichConfig } from './models/settings.ts';
import { buildEditionForWorkspace, buildEditionsForDay } from './edition/build.ts';
import { assertNotGfDatabase, DEMO_DEFAULT_BASE_URL, DEMO_DEFAULT_TODAY, seedDemoDatabase } from './demo/seed.ts';
import { getSetting, setSetting, settingDefault, SETTING_KEYS } from './edition/settings.ts';
import { all, one, parseArgs } from './args.ts';
import type { Database } from './db/types.ts';
import { createPlan, editPlan, LIMIT_LABELS, listPlans, validatePlanLimits, workspaceUsage, type LimitKey } from './quotas.ts';
import { configureFetchPolicyDb, fetchPolicy, normalizeOptOut, saveFetchPolicy } from './instance/fetch-policy.ts';
import { ACCOUNT_SORTS, accountView, errorSummary24h, findAccountId, listAccounts, type AccountSort } from './console/queries.ts';
import { assignWorkspacePlanCli, suspendAccount, unsuspendAccount } from './console/actions.ts';
import { runChecks } from './operations/check.ts';
import { sendTestMessage } from './mail/send.ts';
import { inviteWaitlist, inviteWaitlistAddress, listWaitlist, removeWaitlistByOperator, waitlistAddressMessage } from './signup/waitlist.ts';
import { initDemoWorkspace } from './demo/workspace.ts';

const USAGE = `Lightcone Forest CLI (lf)

  lf interests propose               --workspace W
  lf filter export                   --workspace W [--private-examples] [--out FILE]
  lf filter import                   --workspace W <file> [--mode merge|replace] [--apply]
                                    shows the changes; --apply makes them
  lf secrets generate-key            print a new LF_SECRETS_KEY (does not store it)
  lf social list                     --workspace W
  lf social fetch                    --workspace W [--feed ID]

  lf users invite                    --workspace W --email E
  lf users reset-link                --email E
  lf users list                      --workspace W
  lf users promote                   --email E
  lf users disable                   --email E (same as accounts suspend)
  lf accounts list                   [--search Q] [--sort email|created|plan|last-edition|workspaces|suspended|last-sign-in]
                                     [--dir asc|desc] [--page N] [--page-size N]
  lf accounts show                   <email-or-id>   account facts, plan usage, and recent runs
  lf accounts suspend                <email-or-id> [--note TEXT]
  lf accounts unsuspend              <email-or-id> [--note TEXT]
  lf account delete                  <email> [--yes]
                                    permanently delete an account and its personal data
                                    (asks for confirmation unless --yes)
  lf account export                  <email> [--workspace W] > file.zip
                                    export a reader's workspace data as a zip (version 1)
  lf account import                  <zip> --email <email> [--workspace W]
                                    import an export into that reader's workspace
  lf account reapply-deletions       --backup-at <ISO time> [--require-ledger] [--ledger-incoming FILE]
                                    restore helper: merge/re-apply ledger deletions newer than a backup
  lf schedule status                 each workspace's daily edition schedule and next run
  lf check                           exit 1 with one line per operational problem
  lf errors                          unexpected errors from the last 24 hours, grouped by code
  lf plans list                      list quota plans and how many workspaces use each
  lf plans create <name> [--active-feeds N] [--new-feeds-per-day N] [--social-accounts N]
                                     [--newsletters-per-day N] [--captures-per-day N]
                                     [--model-tokens-per-day N] [--manual-builds-per-day N]
  lf plans edit <name> [--limit N|unlimited ...]
                                     change one or more limits; "unlimited" removes a limit
  lf plans assign --workspace W --plan P
  lf plans usage --workspace W       today's usage against the workspace's plan
  lf feeds poll                      [--workspace W] [--source ID]
  lf feeds import-opml               --workspace W <file> [--personal]
  lf feeds export-opml               --workspace W [--include-personal] [--out FILE]
  lf feeds add                       --workspace W <url> [--folder F] [--personal]
  lf feeds list                      --workspace W
  lf feeds unsubscribe               --workspace W <source ID>
  lf fetch-policy list                list the information URL and opt-out hosts
  lf fetch-policy add <host>          never fetch a host or its subdomains
  lf fetch-policy remove <host>       remove a host from the opt-out list
  lf mail test <address>              send a test message with the saved mail settings
  lf waitlist list                    list waitlist entries with their dates
  lf waitlist invite --oldest N | --email E ... | --id ID ...
                                    invite confirmed waitlist entries (oldest N or chosen)
  lf waitlist invite --email E --add
                                    confirm (if needed) and invite an address not on the waitlist
  lf waitlist remove --email E | --id ID
                                    remove a waitlist entry and send the confirmation
  lf bootstrap                       create roles/schemas (superuser; idempotent)
  lf upgrade-names                   [--rename-existing-roles SUFFIX | --replace-unused-roles]
                                    one-time rename of a database from before the rename:
                                    schema gf -> lf, roles gf_* -> lf_* (superuser; idempotent).
                                    Existing lf_* roles: SUFFIX renames them aside to lf_*_SUFFIX;
                                    --replace-unused-roles drops them if they are unused
  lf migrate                         run app + graphile-worker migrations
  lf demo init                       [--pack PACK] [--timezone IANA]
                                    create the public demo workspace (idempotent): Hacker News and
                                    one starter pack, daily at 06:00, UTC unless --timezone.
                                    It has no sign-in; turn it on under Settings → Instance → Demo edition.
  lf demo seed                       [--today YYYY-MM-DD] [--public-base-url URL]
                                    fill a scratch or demo database with 5 days of demo data
                                    (default URL: ${DEMO_DEFAULT_BASE_URL}; refuses gf and non-demo DBs)
  lf enrich --day YYYY-MM-DD --workspace W
                                    enrich the feed/newsletter window once
  lf edition build                   --day <YYYY-MM-DD> [--workspace <slug>] [--wait-ms <ms>]
  lf settings get                    --workspace <slug> <key>
  lf settings set                    --workspace <slug> <key> <value>
  lf admin create-workspace          --name <name>
  lf admin create-user               --workspace <slug> --handle <handle> [--name <display>]
  lf admin create-personal-source    --workspace W --key newsletters
  lf admin create-shared-source      --kind <kind> --platform <platform> --key <key>
  lf admin subscribe                 --workspace <slug> --source <key>
  lf admin create-token              --workspace <slug> --user <handle> --name <name> --scope <scope>... [--source <key>]
  lf admin revoke-token              --name <name>

Settings keys: ${SETTING_KEYS.join(', ')}
`;

function printJson(value: unknown): void {
  console.log(JSON.stringify(value));
}

/** Resolve an account email and workspace for operator account commands. */
async function resolveAccountWorkspace(
  db: Kysely<Database>, email: string, workspaceFlag?: string,
): Promise<{ user_id: string; workspace_id: string }> {
  const user = (await sql<{ user_id: string; home_workspace_id: string }>`
    select l.user_id, u.workspace_id as home_workspace_id
    from login_identity l join app_user u on u.id = l.user_id
    where l.normalized_email = ${normalizeEmail(email)}
  `.execute(db)).rows[0];
  if (!user) throw new Error('Account not found.');
  const memberships = (await sql<{ workspace_id: string; slug: string; name: string }>`
    select m.workspace_id, w.slug, w.name
    from membership m join workspace w on w.id = m.workspace_id
    where m.user_id = ${user.user_id}
    order by w.name, w.id
  `.execute(db)).rows;
  if (workspaceFlag) {
    const match = memberships.find(m => m.slug === workspaceFlag || m.workspace_id === workspaceFlag);
    if (!match) throw new Error(`Account is not a member of workspace: ${workspaceFlag}`);
    return { user_id: user.user_id, workspace_id: match.workspace_id };
  }
  if (!memberships.length) throw new Error('Account has no workspace.');
  if (memberships.length === 1) return { user_id: user.user_id, workspace_id: memberships[0]!.workspace_id };
  const home = memberships.find(m => m.workspace_id === user.home_workspace_id);
  if (home) return { user_id: user.user_id, workspace_id: home.workspace_id };
  throw new Error(`This account belongs to several workspaces (${memberships.map(m => m.slug).join(', ')}). Pass --workspace <slug>.`);
}

async function runAdmin(
  db: Kysely<Database>,
  sub: string,
  flags: Map<string, string[]>,
): Promise<void> {
  switch (sub) {
    case 'create-workspace': {
      const name = one(flags, 'name');
      if (!name) throw new Error('create-workspace requires --name');
      printJson(await admin.createWorkspace(db, name));
      return;
    }
    case 'create-user': {
      const workspace = one(flags, 'workspace');
      const handle = one(flags, 'handle');
      if (!workspace || !handle) {
        throw new Error('create-user requires --workspace and --handle');
      }
      printJson(await admin.createUser(db, workspace, handle, one(flags, 'name')));
      return;
    }
    case 'create-personal-source': {
      const workspace = one(flags,'workspace');
      const key = one(flags,'key');
      if (!workspace || !key) throw new Error('create-personal-source requires --workspace --key');
      const id = await resolveWorkspace(db,workspace);
      printJson((await sql`insert into source(kind,platform,key,scope,owner_workspace_id)
        values ('imap','email',${key},'personal',${id}) returning id,key`.execute(db)).rows[0]);
      return;
    }
    case 'create-shared-source': {
      const kind = one(flags, 'kind');
      const platform = one(flags, 'platform');
      const key = one(flags, 'key');
      if (!kind || !platform || !key) {
        throw new Error('create-shared-source requires --kind --platform --key');
      }
      printJson(await admin.createSharedSource(db, { kind, platform, key }));
      return;
    }
    case 'subscribe': {
      const workspace = one(flags, 'workspace');
      const source = one(flags, 'source');
      if (!workspace || !source) {
        throw new Error('subscribe requires --workspace and --source');
      }
      printJson(await admin.subscribe(db, workspace, source));
      return;
    }
    case 'create-token': {
      const workspace = one(flags, 'workspace');
      const user = one(flags, 'user');
      const name = one(flags, 'name');
      if (!workspace || !user || !name) {
        throw new Error('create-token requires --workspace --user --name');
      }
      const scopes = all(flags, 'scope');
      if (scopes.length === 0) {
        throw new Error('create-token requires at least one --scope');
      }
      printJson(
        await admin.createToken(db, {
          workspaceSlug: workspace,
          userHandle: user,
          name,
          scopes,
          sourceKey: one(flags, 'source'),
        }),
      );
      return;
    }
    case 'revoke-token': {
      const name = one(flags, 'name');
      if (!name) throw new Error('revoke-token requires --name');
      printJson({ revoked: await admin.revokeTokenByName(db, name) });
      return;
    }
    default:
      throw new Error(`unknown admin command: ${sub}\n${USAGE}`);
  }
}

const LIMIT_FLAGS: Record<string, LimitKey> = {
  'active-feeds': 'active_feeds',
  'new-feeds': 'new_feeds_per_day', 'new-feeds-per-day': 'new_feeds_per_day',
  'social-accounts': 'social_accounts',
  'newsletters': 'newsletters_per_day', 'newsletters-per-day': 'newsletters_per_day',
  'captures': 'captures_per_day', 'captures-per-day': 'captures_per_day',
  'model-tokens': 'model_tokens_per_day', 'model-tokens-per-day': 'model_tokens_per_day',
  'manual-builds': 'manual_builds_per_day', 'manual-builds-per-day': 'manual_builds_per_day',
};

function parsePlanLimitFlags(flags: Map<string, string[]>): Partial<Record<LimitKey, number | null>> {
  const changes: Partial<Record<LimitKey, number | null>> = {};
  for (const [flag, values] of flags) {
    const key = LIMIT_FLAGS[flag];
    if (!key) throw new Error(`Unknown plan limit option: --${flag}`);
    if (values.length !== 1) throw new Error(`Pass --${flag} once.`);
    const raw = values[0]!.trim().toLowerCase();
    if (raw === 'unlimited') {
      changes[key] = null;
      continue;
    }
    if (!/^\d+$/.test(raw)) throw new Error(`${LIMIT_LABELS[key]} must be a whole number of 0 or more, or "unlimited".`);
    const value = Number(raw);
    const checked = validatePlanLimits({ [key]: value });
    if (!checked.ok) throw new Error(checked.error);
    changes[key] = value;
  }
  return changes;
}

async function runPlans(
  db: Kysely<Database>,
  sub: string,
  positional: string[],
  flags: Map<string, string[]>,
): Promise<void> {
  const rejectUnknown = (allowed: string[]) => {
    for (const flag of flags.keys()) if (!allowed.includes(flag) && !(flag in LIMIT_FLAGS) && sub !== 'assign' && sub !== 'usage') {
      throw new Error(`Unknown plan limit option: --${flag}`);
    }
  };
  if (sub === 'list') {
    rejectUnknown([]);
    printJson(await listPlans(db));
    return;
  }
  if (sub === 'create') {
    const name = positional[2];
    if (!name) throw new Error('plans create requires a <name>');
    rejectUnknown([]);
    const limits = Object.fromEntries(Object.entries(parsePlanLimitFlags(flags)).filter(([, v]) => v !== null));
    printJson(await createPlan(db, name, limits));
    return;
  }
  if (sub === 'edit') {
    const name = positional[2];
    if (!name) throw new Error('plans edit requires a <name>');
    rejectUnknown([]);
    const changes = parsePlanLimitFlags(flags);
    if (!Object.keys(changes).length) throw new Error('plans edit needs at least one limit option.');
    printJson(await editPlan(db, name, changes));
    return;
  }
  if (sub === 'assign') {
    for (const flag of flags.keys()) if (!['workspace', 'plan'].includes(flag)) throw new Error(`Unknown option: --${flag}`);
    const workspace = one(flags, 'workspace'), plan = one(flags, 'plan');
    if (!workspace || !plan) throw new Error('plans assign requires --workspace W and --plan P');
    printJson(await assignWorkspacePlanCli(db, workspace, plan));
    return;
  }
  if (sub === 'usage') {
    for (const flag of flags.keys()) if (flag !== 'workspace') throw new Error(`Unknown option: --${flag}`);
    const workspace = one(flags, 'workspace');
    if (!workspace) throw new Error('plans usage requires --workspace W');
    const row = (await sql<{ id: string; slug: string; name: string }>`select id, slug, name from workspace
      where slug = ${workspace} or id::text = ${workspace}`.execute(db)).rows[0];
    if (!row) throw new Error(`workspace not found: ${workspace}`);
    const usage = await workspaceUsage(db, row.id);
    printJson({
      workspace: { id: row.id, slug: row.slug, name: row.name },
      plan: usage.plan, timezone: usage.timezone, day: usage.day,
      resetsAt: usage.dayEnd.toISOString(), limits: usage.limits,
      usage: Object.fromEntries(usage.entries.map(entry => [entry.key,
        { used: entry.used, limit: entry.limit, resetsAt: entry.resetAt?.toISOString() ?? null }])),
      entries: usage.entries,
    });
    return;
  }
  throw new Error(`unknown plans command: ${sub ?? ''}\n${USAGE}`);
}

async function runSettings(
  db: Kysely<Database>,
  sub: string,
  positional: string[],
  flags: Map<string, string[]>,
): Promise<void> {
  const workspaceSlug = one(flags, 'workspace');
  if (!workspaceSlug) throw new Error('settings requires --workspace <slug>');
  const ws = await sql<{ id: string }>`
    select id from workspace where slug = ${workspaceSlug}
  `.execute(db);
  const workspaceId = ws.rows[0]?.id;
  if (!workspaceId) throw new Error(`workspace not found: ${workspaceSlug}`);

  const key = positional[2];
  if (!key) throw new Error('settings requires a <key>');

  if (sub === 'get') {
    printJson({ key, value: await getSetting(db, workspaceId, key) });
    return;
  }
  if (sub === 'set') {
    const raw = positional[3];
    if (raw == null) throw new Error('settings set requires a <value>');
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      // keep as a raw string
    }
    await setSetting(db, workspaceId, key, value);
    printJson({ key, value: await getSetting(db, workspaceId, key) });
    return;
  }
  if (sub === 'defaults') {
    printJson(Object.fromEntries(SETTING_KEYS.map((k) => [k, settingDefault(k)])));
    return;
  }
  throw new Error(`unknown settings command: ${sub}\n${USAGE}`);
}

export async function main(): Promise<void> {
  applyLegacyEnv();
  const argv = process.argv.slice(2);
  const { positional, flags } = parseArgs(argv);
  const command = positional[0];
  if (command === 'secrets' && positional[1] === 'generate-key') {
    console.log(generateSecretsKey());
    return;
  }
  const config = readConfig();
  assertSafeConfig(config);

  if (command === 'social') {
    const workspace=one(flags,'workspace');
    if(!workspace || !['list','fetch'].includes(positional[1]??'')) throw new Error('Use social list or fetch --workspace W [--feed ID]');
    const pool=createPool(config.db,config.db.system);
    try {
      const db=createKysely(pool),id=await resolveWorkspace(db,workspace);
      configureFetchPolicyDb(db);
      printJson(positional[1]==='list'?await listSocial(db,id):await fetchSocial(db,id,{feedId:one(flags,'feed')}));
    } finally { configureFetchPolicyDb(undefined); await pool.end(); }
    return;
  }

  if (command === 'fetch-policy') {
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      const policy = await fetchPolicy(db);
      const action = positional[1];
      if (action === 'list') printJson(policy);
      else if ((action === 'add' || action === 'remove') && positional[2]) {
        const domain = normalizeOptOut(positional[2]);
        const optOut = action === 'add' ? [...policy.optOut, domain] : policy.optOut.filter(item => item !== domain);
        await saveFetchPolicy(db, { ...policy, optOut }, null);
        printJson(await fetchPolicy(db));
      } else throw new Error('Use fetch-policy list, add <host>, or remove <host>.');
    } finally { await pool.end(); }
    return;
  }

  if (command === 'mail' && positional[1] === 'test') {
    const address = positional[2];
    if (!address) throw new Error('mail test requires <address>');
    const pool = createPool(config.db, config.db.system);
    try {
      const result = await sendTestMessage(createKysely(pool), { to: address });
      if (result.ok) console.log('Test message sent.');
      else {
        console.error(`Test message not sent: ${result.message}`);
        process.exitCode = 1;
      }
    } finally { await pool.end(); }
    return;
  }

  if (command === 'waitlist') {
    const sub = positional[1];
    if (!sub) throw new Error(`waitlist requires a subcommand\n${USAGE}`);
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      if (sub === 'list') {
        printJson(await listWaitlist(db));
      } else if (sub === 'invite') {
        const oldestRaw = one(flags, 'oldest') ?? one(flags, 'count');
        const ids = all(flags, 'id');
        const emails = all(flags, 'email');
        const addRaw = all(flags, 'add');
        if (addRaw.length) {
          if (addRaw.some(value => value !== 'true')) throw new Error('Use --add as a flag, with no value.');
          if (oldestRaw !== undefined || ids.length || emails.length !== 1) {
            throw new Error('Use --add with one --email E address.');
          }
          const result = await inviteWaitlistAddress(db, emails[0]!, { actorUserId: null, source: 'cli' });
          if (result.failed) process.exitCode = 1;
          console.log(waitlistAddressMessage(result));
          return;
        }
        if (oldestRaw === undefined && !ids.length && !emails.length) emails.push(...positional.slice(2));
        if (oldestRaw !== undefined && (ids.length || emails.length)) throw new Error('Use either --oldest N or chosen entries, not both.');
        let oldest: number | undefined;
        if (oldestRaw !== undefined) {
          if (!/^\d+$/.test(oldestRaw)) throw new Error('Use --oldest N with a whole number.');
          oldest = Number(oldestRaw);
        }
        printJson(await inviteWaitlist(db, { ...(oldest !== undefined ? { oldest } : {}), ids, emails, actorUserId: null, source: 'cli' }));
      } else if (sub === 'remove') {
        const id = one(flags, 'id');
        const email = one(flags, 'email') ?? positional[2];
        if (!id && !email) throw new Error('waitlist remove requires --email E or --id ID');
        const result = await removeWaitlistByOperator(db, { id, email }, { actorUserId: null, source: 'cli' });
        printJson({ removed: true, id: result.id, email: result.email });
      } else {
        throw new Error(`unknown waitlist command: ${sub}\n${USAGE}`);
      }
    } finally { await pool.end(); }
    return;
  }

  if (command === 'bootstrap') {
    const adminPool = new Pool({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: config.db.admin.user,
      password: config.db.admin.password,
    });
    try {
      const sqlText = readFileSync(new URL('./db/bootstrap.sql', import.meta.url), 'utf8');
      await adminPool.query(sqlText);
      // The SQL creates the roles with development passwords; set the configured ones, so an install never
      // keeps those. Idempotent, and never logged.
      const client = await adminPool.connect();
      try {
        await client.query("set log_statement = 'none'");
        for (const role of [config.db.owner, config.db.app, config.db.system]) {
          const statement = (await client.query<{ q: string }>('select format($f$alter role %I password %L$f$, $1::text, $2::text) as q',
            [role.user, role.password])).rows[0]!.q;
          await client.query(statement);
        }
      } finally { client.release(); }
      console.log('bootstrap complete');
    } finally {
      await adminPool.end();
    }
    return;
  }

  if (command === 'upgrade-names') {
    const client = new Client({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: config.db.admin.user,
      password: config.db.admin.password,
    });
    try {
      await client.connect();
    } catch (error) {
      if ((error as { code?: string }).code === '3D000' && !process.env.LF_DB_NAME) {
        throw new Error(`Database ${config.db.database} doesn't exist. Installs from before the rename use the database gf: ` +
          'run LF_DB_NAME=gf pnpm lf upgrade-names, and keep LF_DB_NAME=gf for the core.');
      }
      throw error;
    }
    try {
      const aside = flags.get('rename-existing-roles');
      if (aside && (aside.length !== 1 || aside[0] === 'true')) {
        throw new Error('--rename-existing-roles needs one suffix, for example --rename-existing-roles tests.');
      }
      printJson(await upgradeNames(client, {
        passwords: { owner: config.db.owner.password, app: config.db.app.password, system: config.db.system.password },
        replaceUnusedRoles: flags.has('replace-unused-roles'),
        renameExistingRoles: aside?.[0],
        // GF_LINK_SECRET was copied into LF_LINK_SECRET at start, when set.
        linkSecretSet: process.env.LF_LINK_SECRET !== undefined,
      }));
    } finally {
      await client.end();
    }
    return;
  }

  if (command === 'migrate') {
    const ownerPool = createPool(config.db, config.db.owner);
    const systemPool = createPool(config.db, config.db.system);
    try {
      await migrate(createKysely(ownerPool));
      await migrateGraphileWorker(systemPool);
      console.log('migrations complete');
    } finally {
      await ownerPool.end();
      await systemPool.end();
    }
    return;
  }

  if (command === 'demo' && positional[1] === 'init') {
    assertNotGfDatabase(config.db.database);
    for (const flag of flags.keys()) {
      if (!['pack', 'timezone'].includes(flag)) throw new Error(`Unknown option: --${flag}`);
    }
    if (flags.has('pack') && flags.get('pack')!.length !== 1) throw new Error('Pass --pack once.');
    if (flags.has('timezone') && flags.get('timezone')!.length !== 1) throw new Error('Pass --timezone once.');
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      const result = await initDemoWorkspace(db, { pack: one(flags, 'pack'), timezone: one(flags, 'timezone') });
      printJson(result);
    } finally {
      await pool.end();
    }
    return;
  }

  if (command === 'demo' && positional[1] === 'seed') {
    assertNotGfDatabase(config.db.database);
    const today = one(flags, 'today') ?? DEMO_DEFAULT_TODAY;
    const publicBaseUrl = one(flags, 'public-base-url') ?? process.env.LF_PUBLIC_BASE_URL ?? DEMO_DEFAULT_BASE_URL;
    const ownerPool = createPool(config.db, config.db.owner);
    const systemPool = createPool(config.db, config.db.system);
    try {
      const result = await seedDemoDatabase(createKysely(systemPool), {
        today,
        databaseName: config.db.database,
        publicBaseUrl,
        linkSecret: config.linkSecret,
        ownerPool,
      });
      printJson({
        ...result,
        setupUrl: new URL(result.setupPath, result.publicBaseUrl).href,
      });
    } finally {
      await ownerPool.end();
      await systemPool.end();
    }
    return;
  }

  if (command === 'users') {
    const pool = createPool(config.db, config.db.system);
    try {
      const root = createKysely(pool);
      const sub = positional[1]; const email = one(flags, 'email');
      const workspace = one(flags, 'workspace');
      if (sub === 'disable' && email) {
        await disableLogin(root, email);
        printJson({ disabled: true });
      } else {
        await withSystem(root, async db => {
          if (sub === 'list' && workspace) printJson(await listLogins(db, workspace));
          else if (sub === 'promote' && email) { await promoteAdmin(db, email); printJson({ promoted: true }); }
          else if ((sub === 'invite' && email && workspace) || (sub === 'reset-link' && email)) {
            const token = sub === 'invite' ? await inviteUser(db, workspace!, email!) : await resetLink(db, email!);
            printJson({ link: new URL(`/setup/${token}`, config.publicBaseUrl).href, expiresIn: '24 hours' });
          } else throw new Error('users requires invite --workspace W --email E, reset-link --email E, list --workspace W, promote --email E, or disable --email E');
        });
      }
    } finally { await pool.end(); }
    return;
  }

  if (command === 'accounts') {
    const sub = positional[1];
    if (!sub) throw new Error(`accounts requires a subcommand\n${USAGE}`);
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      {
        if (sub === 'list') {
          for (const flag of flags.keys()) {
            if (!['search', 'sort', 'dir', 'page', 'page-size'].includes(flag)) throw new Error(`Unknown option: --${flag}`);
          }
          const search = one(flags, 'search');
          const sortRaw = one(flags, 'sort');
          const sort = sortRaw ? sortRaw.replace(/-/g, '_') : 'email';
          if (!(ACCOUNT_SORTS as readonly string[]).includes(sort)) throw new Error(`Unknown sort field: ${sortRaw}`);
          const dir = one(flags, 'dir') ?? 'asc';
          if (dir !== 'asc' && dir !== 'desc') throw new Error('Use --dir asc or desc.');
          const pageRaw = one(flags, 'page') ?? '1';
          const sizeRaw = one(flags, 'page-size') ?? '25';
          if (!/^\d+$/.test(pageRaw) || Number(pageRaw) < 1 || Number(pageRaw) > 1_000_000) throw new Error('Use --page from 1 to 1000000.');
          if (!/^\d+$/.test(sizeRaw) || Number(sizeRaw) < 1 || Number(sizeRaw) > 1000) throw new Error('Use --page-size from 1 to 1000.');
          const page = Number(pageRaw), pageSize = Number(sizeRaw);
          const result = await listAccounts(db, { search, sort: sort as AccountSort, dir, limit: pageSize, offset: (page - 1) * pageSize });
          printJson({ accounts: result.rows, total: result.total, page, pageSize });
          return;
        }
        if (sub === 'show' || sub === 'suspend' || sub === 'unsuspend') {
          for (const flag of flags.keys()) {
            if (!['email', 'id', 'note'].includes(flag)) throw new Error(`Unknown option: --${flag}`);
          }
          const identifier = positional[2] ?? one(flags, 'email') ?? one(flags, 'id');
          if (!identifier) throw new Error(`accounts ${sub} requires <email-or-id>`);
          const userId = await findAccountId(db, identifier);
          if (!userId) throw new Error('Account not found.');
          if (sub === 'show') {
            printJson(await accountView(db, userId));
            return;
          }
          const note = one(flags, 'note');
          if (sub === 'suspend') {
            const result = await suspendAccount(db, userId, { actorUserId: null, source: 'cli', note });
            if (!result.ok) {
              if (result.error === 'last-admin') throw new Error('This is the last active instance admin and cannot be suspended. Make another account the instance admin first.');
              throw new Error('Account not found.');
            }
            printJson({ suspended: true, changed: result.changed });
            return;
          }
          const result = await unsuspendAccount(db, userId, { actorUserId: null, source: 'cli', note });
          if (!result.ok) {
            if (result.error === 'not-suspended') throw new Error('Account is not suspended.');
            throw new Error('Account not found.');
          }
          printJson({ suspended: false });
          return;
        }
        throw new Error(`unknown accounts command: ${sub}\n${USAGE}`);
      }
    } finally {
      await pool.end();
    }
    return;
  }

  if (command === 'account' && positional[1] === 'delete') {
    const address = positional[2] ?? one(flags, 'email');
    if (!address) throw new Error('account delete requires <email> (or use --email E)');
    if (!flags.has('yes')) {
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = (await prompt.question(
          `Delete the account for ${address!} and its sole workspaces? This cannot be undone. Type "yes" to continue: `,
        )).trim().toLowerCase();
        if (answer !== 'yes' && answer !== normalizeEmail(address!)) throw new Error('Account deletion cancelled.');
      } finally { prompt.close(); }
    }
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      const row = (await sql<{ user_id: string }>`
        select user_id from login_identity where normalized_email = ${normalizeEmail(address!)}
      `.execute(db)).rows[0];
      if (!row) throw new Error('Account not found.');
      const result = await deleteAccount(db, row.user_id);
      if (!result.ok) {
        if (result.error === 'last-admin') {
          throw new Error('This is the last instance admin account and cannot be deleted. Make another account the instance admin first.');
        }
        throw new Error('Account not found.');
      }
      printJson({ deleted: true, ...result });
    } finally { await pool.end(); }
    return;
  }

  if (command === 'account' && positional[1] === 'export') {
    const email = positional[2] ?? one(flags, 'email');
    if (!email) throw new Error('account export requires <email> (or --email E)');
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      const row = await resolveAccountWorkspace(db, email, one(flags, 'workspace'));
      const archive = await exportAccount(db, row.workspace_id, row.user_id);
      for await (const chunk of archive.chunks) {
        if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
      }
    } finally { await pool.end(); }
    return;
  }

  if (command === 'account' && positional[1] === 'import') {
    const path = positional[2];
    const email = one(flags, 'email') ?? positional[3];
    if (!path || !email) throw new Error('account import requires <zip> --email <email>');
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      const row = await resolveAccountWorkspace(db, email, one(flags, 'workspace'));
      if (statSync(path).size > MAX_IMPORT_ZIP_BYTES) {
        throw new Error(`This export is too large. The maximum archive size is ${Math.floor(MAX_IMPORT_ZIP_BYTES / (1024 * 1024))} MB.`);
      }
      const zip = readFileSync(path);
      const summary = await importAccountExport(db, row.workspace_id, row.user_id, zip, await resolveEnrichConfig(db));
      printJson(summary);
    } finally { await pool.end(); }
    return;
  }

  if (command === 'account' && positional[1] === 'reapply-deletions') {
    const raw = one(flags, 'backup-at');
    if (!raw || !Number.isFinite(Date.parse(raw))) throw new Error('account reapply-deletions requires --backup-at <ISO time>');
    const pool = createPool(config.db, config.db.system);
    try {
      const result = await reapplyDeletions(createKysely(pool), new Date(raw), {
        now: new Date(), requireLedger: flags.has('require-ledger'),
        incomingPath: one(flags, 'ledger-incoming'),
      });
      printJson(result);
      for (const id of result.lastAdmin) {
        console.error(`warning: could not re-apply deletion ${id} because it is the last active instance admin`);
      }
    } finally { await pool.end(); }
    return;
  }

  if (command === 'schedule' && positional[1] === 'status') {
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool), now = new Date(), hours = await catchUpHours(db), lead = await leadMinutes(db);
      printJson({ catchUpHours: hours, leadMinutes: lead, workspaces: (await listSchedules(db)).map(s => {
        const next = nextSlot(s, s.timezone, now, hours, lead);
        const wall = next ? wallClock(next.at, s.timezone) : null;
        return { workspace: s.slug, enabled: s.enabled, time: s.local_time, timezone: s.timezone,
          nextRun: next && wall ? { edition: addDays(next.day, -1), at: next.at.toISOString(),
            local: `${wall.date} ${String(Math.floor(wall.minutes / 60)).padStart(2, '0')}:${String(wall.minutes % 60).padStart(2, '0')}`, due: next.due } : null,
          last: s.last_day ? { day: s.last_day, outcome: s.last_outcome, message: s.last_message } : null };
      }) });
    } finally { await pool.end(); }
    return;
  }

  if (command === 'check') {
    const pool = createPool(config.db, config.db.system);
    try {
      const problems = await runChecks(createKysely(pool));
      for (const problem of problems) console.log(problem);
      if (problems.length) process.exitCode = 1;
    } finally {
      await pool.end();
    }
    return;
  }

  if (command === 'errors') {
    const pool = createPool(config.db, config.db.system);
    try {
      const rows = await errorSummary24h(createKysely(pool));
      printJson({ windowHours: 24, codes: rows });
    } finally {
      await pool.end();
    }
    return;
  }

  if (command === 'plans') {
    const sub = positional[1];
    if (!sub) throw new Error(`plans requires a subcommand\n${USAGE}`);
    const systemPool = createPool(config.db, config.db.system);
    try {
      await runPlans(createKysely(systemPool), sub, positional, flags);
    } finally {
      await systemPool.end();
    }
    return;
  }

  if (command === 'admin') {
    const sub = positional[1];
    if (!sub) throw new Error(`admin requires a subcommand\n${USAGE}`);
    const systemPool = createPool(config.db, config.db.system);
    try {
      await withSystem(createKysely(systemPool), (db) => runAdmin(db, sub, flags));
    } finally {
      await systemPool.end();
    }
    return;
  }

  if (command === 'interests' && positional[1] === 'propose') {
    const workspace=one(flags,'workspace');if(!workspace)throw new Error('interests propose requires --workspace W');
    const pool=createPool(config.db,config.db.system);
    try {
      const db=createKysely(pool),id=await resolveWorkspace(db,workspace);
      const user=(await sql<{user_id:string}>`select user_id from membership where workspace_id=${id} order by user_id limit 1`.execute(db)).rows[0];
      if(!user)throw new Error('Workspace has no reader.');
      printJson({proposed:await proposeInterests(db,id,user.user_id,await resolveEnrichConfig(db))});
    } finally {await pool.end();}
    return;
  }

  if (command === 'filter' && (positional[1] === 'export' || positional[1] === 'import')) {
    const workspace=one(flags,'workspace');if(!workspace)throw new Error(`filter ${positional[1]} requires --workspace W`);
    const pool=createPool(config.db,config.db.system);
    try {
      const db=createKysely(pool),id=await resolveWorkspace(db,workspace);
      if(positional[1]==='export') {
        const {file,skippedMutes}=await exportFilter(db,id,flags.has('private-examples'));
        const text=JSON.stringify(file,null,2)+'\n';const out=one(flags,'out');
        if(out){writeFileSync(out,text,{mode:0o600});chmodSync(out,0o600);printJson({written:out,interests:file.interests.length,mutes:file.mutes.length,skippedMutes});}
        else process.stdout.write(text);
      } else {
        // `--apply file.json` reads the file as the flag's value; accept it either way.
        const path=positional[2]??flags.get('apply')?.find(v=>v!=='true');if(!path)throw new Error('filter import requires a <file>');
        const {file,ignored}=parseFilter(readFileSync(path,'utf8'));const mode=importMode(one(flags,'mode')??'merge');
        const preview=await previewFilterReadOnly(db,id,file,mode);
        if(!flags.has('apply'))printJson({applied:false,ignored,...preview});
        else {
          const user=(await sql<{user_id:string}>`select user_id from membership where workspace_id=${id} order by user_id limit 1`.execute(db)).rows[0];
          if(!user)throw new Error('Workspace has no reader.');
          printJson({applied:true,ignored,...await applyFilter(db,id,user.user_id,file,mode,preview.token,await resolveEnrichConfig(db))});
        }
      }
    } finally {await pool.end();}
    return;
  }

  if (command === 'feeds' && positional[1] !== 'poll') {
    const pool = createPool(config.db, config.db.system);
    try {
      await withSystem(createKysely(pool), async (db) => {
        const workspace = one(flags, 'workspace');
        if (!workspace) throw new Error('feeds requires --workspace');
        const id = await resolveWorkspace(db, workspace);
        const value = positional[2];
        if (positional[1] === 'list') printJson(await listFeeds(db, id));
        else if (positional[1] === 'add' && value) printJson({sourceId:await addFeed(db,id,value,{personal:flags.has('personal'),folder:one(flags,'folder')})});
        else if (positional[1] === 'unsubscribe' && value) printJson({unsubscribed:await unsubscribeFeed(db,id,value)});
        else if (positional[1] === 'import-opml' && value) printJson(await importOpml(db,id,readFileSync(value,'utf8'),flags.has('personal')));
        else if (positional[1] === 'export-opml') {
          const {xml,feeds,skipped}=await exportOpml(db,id,{includePersonal:flags.has('include-personal')});const out=one(flags,'out');
          if (out) { writeFileSync(out,xml,{mode:0o600}); chmodSync(out,0o600); printJson({written:out,feeds,skipped}); } else process.stdout.write(xml);
        }
        else throw new Error('unknown feeds command or missing argument');
      });
    } finally { await pool.end(); }
    return;
  }

  if (command === 'feeds' && positional[1] === 'poll') {
    const pool = createPool(config.db, config.db.system);
    try {
      const db = createKysely(pool);
      configureFetchPolicyDb(db);
      const slug = one(flags, 'workspace');
      let workspaceId: string | undefined;
      if (slug) {
        workspaceId = (await sql<{ id: string }>`select id from workspace where slug = ${slug} or id::text = ${slug}`.execute(db)).rows[0]?.id;
        if (!workspaceId) throw new Error('workspace not found');
      }
      printJson(await pollFeeds(db, { workspaceId, sourceId: one(flags, 'source') }));
    } finally { configureFetchPolicyDb(undefined); await pool.end(); }
    return;
  }

  if (command === 'enrich' && one(flags,'day')) {
    const workspace = one(flags,'workspace');
    if (!workspace) throw new Error('enrich --day requires --workspace');
    const pool = createPool(config.db,config.db.system);
    try {
      const db = createKysely(pool);
      configureFetchPolicyDb(db);
      printJson(await enrichWindow(db,await resolveWorkspace(db,workspace),one(flags,'day')!,await resolveEnrichConfig(db)));
    } finally { configureFetchPolicyDb(undefined); await pool.end(); }
    return;
  }

  if (command === 'enrich') {
    // The per-item job queue belonged to the removed worker; the core no longer runs it.
    throw new Error('lf enrich needs --workspace W --day YYYY-MM-DD: it enriches that day (feeds, newsletters, and the HN listing) right away.');
  }

  if (command === 'edition' && positional[1] === 'build') {
    const day = one(flags, 'day');
    if (!day) throw new Error('edition build requires --day YYYY-MM-DD');
    const workspaceSlug = one(flags, 'workspace');
    const waitMs = Number(one(flags, 'wait-ms') ?? process.env.LF_EDITION_WAIT_MS ?? 0);

    const systemPool = createPool(config.db, config.db.system);
    try {
      const systemDb = createKysely(systemPool);
      const opts = {
        waitMs,
        linkSecret: config.linkSecret,
        publicBaseUrl: config.publicBaseUrl,
        enrichConfig: await resolveEnrichConfig(systemDb),
      };
      if (workspaceSlug != null) {
        const workspaceId = await withSystem(systemDb, async (db) => {
          const result = await sql<{ id: string }>`
            select id from workspace where slug = ${workspaceSlug}
          `.execute(db);
          return result.rows[0]?.id;
        });
        if (!workspaceId) throw new Error(`workspace not found: ${workspaceSlug}`);
        printJson((await buildEditionForWorkspace(systemDb, workspaceId, day, opts)) ?? { skipped: true });
      } else {
        printJson(await buildEditionsForDay(systemDb, day, opts));
      }
    } finally {
      await systemPool.end();
    }
    return;
  }

  if (command === 'settings') {
    const sub = positional[1];
    if (!sub) throw new Error(`settings requires a subcommand\n${USAGE}`);
    const systemPool = createPool(config.db, config.db.system);
    try {
      await withSystem(createKysely(systemPool), (db) => runSettings(db, sub, positional, flags));
    } finally {
      await systemPool.end();
    }
    return;
  }

  console.error(USAGE);
  process.exitCode = 1;
}

const invokedPath = process.argv[1];
const isMain =
  typeof invokedPath === 'string' && import.meta.url === pathToFileURL(invokedPath).href;
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
