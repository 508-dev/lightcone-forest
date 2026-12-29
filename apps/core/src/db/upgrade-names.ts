import type { ClientBase, Pool } from 'pg';

/**
 * `lf upgrade-names`: a one-time, idempotent rename of a database created
 * before Lightcone Forest's rename. The `gf` schema becomes `lf`, and the
 * `gf_owner`, `gf_app` and `gf_system` roles become `lf_owner`, `lf_app` and
 * `lf_system`. Both are renamed in place, so everything that refers to them by
 * OID (tables, policies, grants, default privileges, triggers, functions)
 * follows. Stored data, link tokens and feed tokens are not touched. The
 * database keeps its name; such installs set `LF_DB_NAME`.
 */

export interface DbNames {
  schema: string;
  owner: string;
  app: string;
  system: string;
}

export const OLD_NAMES: DbNames = { schema: 'gf', owner: 'gf_owner', app: 'gf_app', system: 'gf_system' };
export const NEW_NAMES: DbNames = { schema: 'lf', owner: 'lf_owner', app: 'lf_app', system: 'lf_system' };

const ROLE_KEYS = ['owner', 'app', 'system'] as const;
type RoleKey = typeof ROLE_KEYS[number];

export interface UpgradeOptions {
  from?: DbNames;
  to?: DbNames;
  /** Each renamed role gets the password the core is configured with. */
  passwords: Record<RoleKey, string>;
  /**
   * Drop a new-named role that already exists but owns nothing and holds no
   * privileges anywhere in the cluster (a test run's leftover), then rename
   * the old role in its place.
   */
  replaceUnusedRoles?: boolean;
  /**
   * Rename a new-named role that already exists (for example `lf_app`, used by
   * leftover test databases) aside to `lf_app_<suffix>`, then rename the old
   * role in its place. Nothing is dropped.
   */
  renameExistingRoles?: string;
  /** Whether LF_LINK_SECRET (or GF_LINK_SECRET) is set; when not, the result says how to keep old links. */
  linkSecretSet?: boolean;
}

export interface UpgradeResult {
  database: string;
  /** What this run changed; empty when the database was already upgraded. */
  changed: string[];
  /** Things the operator should know or do next. */
  notes: string[];
}

/** The upgrade did nothing, and says why. */
export class UpgradeRefused extends Error {}

/**
 * The schema comment `lf upgrade-names` leaves, so the core can tell a
 * database created before the rename from a new one.
 */
export const RENAMED_MARKER = 'Lightcone Forest: renamed from great-filter by lf upgrade-names';

/** The link secret's default before the rename. */
export const OLD_LINK_SECRET_DEFAULT = 'gf_link_secret_dev';

/**
 * Before the rename, an unset link secret defaulted to `gf_link_secret_dev`; now
 * it defaults to `lf_link_secret_dev`. Feedback links in past editions and feed
 * items were signed with the old default, so without this they stop working.
 */
export const LINK_SECRET_NOTE = 'LF_LINK_SECRET is not set, and this database was created before the rename. ' +
  `Feedback links in past editions and feed items were signed with the old default. To keep them working, set LF_LINK_SECRET=${OLD_LINK_SECRET_DEFAULT} ` +
  'for the core. Later, set a long random LF_LINK_SECRET instead: links older than that change stop working.';

/** True when the schema carries the marker `lf upgrade-names` leaves. */
export async function renamedBeforeRelease(client: ClientBase, schema = NEW_NAMES.schema): Promise<boolean> {
  const found = await rows<{ comment: string | null }>(client,
    `select obj_description(oid, 'pg_namespace') as comment from pg_namespace where nspname = $1`, [schema]);
  return (found[0]?.comment ?? '').startsWith(RENAMED_MARKER);
}

/**
 * The core's start-up warning when the link secret is unset on a database
 * created before the rename, or null. `env` is read after GF_ names were
 * copied to LF_ names, so GF_LINK_SECRET counts as set.
 */
export async function linkSecretWarning(pool: Pool, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (env.LF_LINK_SECRET !== undefined) return null;
  const client = await pool.connect();
  try {
    return await renamedBeforeRelease(client) ? `WARNING: ${LINK_SECRET_NOTE}` : null;
  } finally {
    client.release();
  }
}

const SUFFIX = /^[a-z0-9_]{1,20}$/;

async function rows<T>(client: ClientBase, text: string, values: unknown[] = []): Promise<T[]> {
  return (await client.query(text, values)).rows as T[];
}

async function roleOid(client: ClientBase, name: string): Promise<number | null> {
  const found = await rows<{ oid: number }>(client, 'select oid::int as oid from pg_roles where rolname = $1', [name]);
  return found[0]?.oid ?? null;
}

/** Where a role is used: owned objects, privileges, policies, memberships. */
async function roleUses(client: ClientBase, oid: number): Promise<string[]> {
  const deps = await rows<{ place: string; n: number }>(client, `
    select coalesce(d.datname, 'cluster-wide objects') as place, count(*)::int as n
    from pg_shdepend s left join pg_database d on d.oid = s.dbid
    where s.refclassid = 'pg_authid'::regclass and s.refobjid = $1
    group by 1 order by 1`, [oid]);
  const members = await rows<{ n: number }>(client,
    'select count(*)::int as n from pg_auth_members where roleid = $1 or member = $1', [oid]);
  const uses = deps.map((d) => `${d.n} in ${d.place}`);
  if (members[0]!.n) uses.push(`${members[0]!.n} role memberships`);
  return uses;
}

/** `search_path=gf, public` → `lf, public`, or null when `from` isn't in it. */
export function renamedSearchPath(setting: string, from: string, to: string): string[] | null {
  const match = /^search_path=(.*)$/s.exec(setting);
  if (!match) return null;
  const parts = match[1]!.split(',').map((p) => p.trim()).filter(Boolean);
  const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1).replaceAll('""', '"') : p);
  if (!parts.some((p) => unquote(p) === from)) return null;
  return parts.map((p) => (unquote(p) === from ? to : unquote(p)));
}

export async function upgradeNames(client: ClientBase, options: UpgradeOptions): Promise<UpgradeResult> {
  const from = options.from ?? OLD_NAMES;
  const to = options.to ?? NEW_NAMES;
  const id = (name: string) => client.escapeIdentifier(name);
  const suffix = options.renameExistingRoles;
  if (suffix !== undefined && !SUFFIX.test(suffix)) {
    throw new UpgradeRefused('--rename-existing-roles needs a suffix of 1 to 20 lowercase letters, digits, or underscores, ' +
      'for example --rename-existing-roles tests.');
  }
  if (suffix !== undefined && options.replaceUnusedRoles) {
    throw new UpgradeRefused('Use either --rename-existing-roles or --replace-unused-roles, not both.');
  }

  const me = (await rows<{ superuser: boolean; database: string }>(client,
    `select rolsuper as superuser, current_database() as database from pg_roles where rolname = current_user`))[0]!;
  if (!me.superuser) throw new UpgradeRefused('Run lf upgrade-names as the database superuser (LF_ADMIN_PASSWORD).');
  const database = me.database;

  const roleNames = ROLE_KEYS.flatMap((k) => [from[k], to[k]]);
  const connected = await rows<{ usename: string; datname: string | null; n: number }>(client, `
    select usename, datname, count(*)::int as n from pg_stat_activity
    where pid <> pg_backend_pid() and usename = any($1::text[])
    group by 1, 2 order by 1, 2`, [roleNames]);
  if (connected.length) {
    const list = connected.map((c) => `${c.n} as ${c.usename}${c.datname ? ` on ${c.datname}` : ''}`).join(', ');
    throw new UpgradeRefused(`The core or another client is connected (${list}). Stop it first, then run lf upgrade-names again.`);
  }

  const changed: string[] = [];
  const notes: string[] = [];
  await client.query('begin');
  try {
    // Role passwords appear in ALTER ROLE statements; keep them out of the server log.
    await client.query(`set local log_statement = 'none'`);

    const schemas = await rows<{ nspname: string }>(client,
      'select nspname from pg_namespace where nspname = any($1::text[])', [[from.schema, to.schema]]);
    const hasOld = schemas.some((s) => s.nspname === from.schema);
    const hasNew = schemas.some((s) => s.nspname === to.schema);
    if (hasOld && hasNew) {
      throw new UpgradeRefused(`Database ${database} has both a ${from.schema} and a ${to.schema} schema. ` +
        'Nothing was changed. Check which one holds your data before going on.');
    }
    if (!hasOld && !hasNew) {
      throw new UpgradeRefused(`Database ${database} has neither a ${from.schema} nor a ${to.schema} schema. ` +
        'Check LF_DB_NAME: installs from before the rename use the database gf.');
    }
    if (hasOld) {
      await client.query(`alter schema ${id(from.schema)} rename to ${id(to.schema)}`);
      // Remember that this database predates the rename (see LINK_SECRET_NOTE).
      await client.query(`comment on schema ${id(to.schema)} is ${client.escapeLiteral(`${RENAMED_MARKER}, ${new Date().toISOString()}`)}`);
      changed.push(`schema ${from.schema} → ${to.schema}`);
    }

    const renamedRoleOids: number[] = [];
    const asideRoles: string[] = [];
    for (const key of ROLE_KEYS) {
      const oldOid = await roleOid(client, from[key]);
      const newOid = await roleOid(client, to[key]);
      if (oldOid == null && newOid == null) {
        throw new UpgradeRefused(`Neither role ${from[key]} nor ${to[key]} exists. Nothing was changed. ` +
          'Is this the right Postgres server?');
      }
      if (oldOid == null) continue;
      if (newOid != null && suffix !== undefined) {
        const aside = `${to[key]}_${suffix}`;
        if (await roleOid(client, aside) != null) {
          throw new UpgradeRefused(`Role ${aside} already exists. Nothing was changed. Choose another suffix.`);
        }
        await client.query(`alter role ${id(to[key])} rename to ${id(aside)}`);
        changed.push(`role ${to[key]} → ${aside} (set aside; it keeps what it owns and its privileges)`);
        asideRoles.push(aside);
      } else if (newOid != null) {
        const uses = await roleUses(client, newOid);
        if (uses.length) {
          throw new UpgradeRefused(`Both ${from[key]} and ${to[key]} exist, and ${to[key]} is in use (${uses.join('; ')}). ` +
            'Nothing was changed. Another Lightcone Forest database on this server already uses the new names: ' +
            `often leftover lf_test_* databases from the test suite. To keep them and go ahead, run again with ` +
            `--rename-existing-roles <suffix>, which renames ${to[key]} to ${to[key]}_<suffix> and drops nothing.`);
        }
        if (!options.replaceUnusedRoles) {
          throw new UpgradeRefused(`Both ${from[key]} and ${to[key]} exist. ${to[key]} owns nothing and holds no privileges; ` +
            'a test run on this server probably created it. Nothing was changed. Run again with --replace-unused-roles ' +
            `to drop the unused ${to[key]} and rename ${from[key]} in its place.`);
        }
        await client.query(`drop role ${id(to[key])}`);
        changed.push(`dropped the unused role ${to[key]}`);
      }
      await client.query(`alter role ${id(from[key])} rename to ${id(to[key])}`);
      // A rename clears an MD5 password, and the development default changed
      // with the name, so set the password the core is configured with.
      await client.query(`alter role ${id(to[key])} password ${client.escapeLiteral(options.passwords[key])}`);
      changed.push(`role ${from[key]} → ${to[key]} (password set from LF_${key.toUpperCase()}_PASSWORD or its default)`);
      renamedRoleOids.push(oldOid);
    }

    // Role settings are stored as text, so the search path doesn't follow the rename.
    const settings = await rows<{ role: string; database: string | null; config: string[] }>(client, `
      select r.rolname as role, d.datname as database, s.setconfig as config
      from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
      left join pg_database d on d.oid = s.setdatabase
      where r.rolname = any($1::text[]) and (s.setdatabase = 0 or d.datname = current_database())`,
    [ROLE_KEYS.map((k) => to[k])]);
    for (const setting of settings) {
      for (const entry of setting.config ?? []) {
        const path = renamedSearchPath(entry, from.schema, to.schema);
        if (!path) continue;
        const scope = setting.database ? ` in database ${id(setting.database)}` : '';
        await client.query(`alter role ${id(setting.role)}${scope} set search_path = ${path.map(id).join(', ')}`);
        changed.push(`search_path of ${setting.role} → ${path.join(', ')}`);
      }
    }

    // Function bodies are text too. None of ours names the schema, but say so if one does.
    const bodies = await rows<{ fn: string }>(client, `
      select p.oid::regprocedure::text as fn from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = $1 and (p.prosrc ~ ('\\m' || $2 || '\\.') or array_to_string(p.proconfig, ',') ~ ('\\m' || $2 || '\\M'))`,
    [to.schema, from.schema]);
    if (asideRoles.length) {
      notes.push(`Set aside: ${asideRoles.join(', ')}. Databases that used them (such as leftover lf_test_* databases) ` +
        'now belong to them. Renaming a role clears an MD5 password, so they may not be able to sign in; that only matters ' +
        'if you still use those databases. Nothing was dropped.');
    }
    for (const body of bodies) notes.push(`Function ${body.fn} still names the ${from.schema} schema in its text. Update it by hand.`);

    if (renamedRoleOids.length) {
      const others = await rows<{ datname: string }>(client, `
        select distinct d.datname from pg_shdepend s join pg_database d on d.oid = s.dbid
        where s.refclassid = 'pg_authid'::regclass and s.refobjid = any($1::oid[]) and d.datname <> current_database()
        order by 1`, [renamedRoleOids]);
      for (const other of others) {
        notes.push(`Database ${other.datname} uses the same roles. If it still has a ${from.schema} schema, ` +
          `run lf upgrade-names again with LF_DB_NAME=${other.datname}.`);
      }
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }

  if (changed.length === 0) {
    notes.unshift('Already upgraded. Nothing was changed. Role passwords were not set again; ' +
      'lf bootstrap sets them from LF_OWNER_PASSWORD, LF_APP_PASSWORD, and LF_SYSTEM_PASSWORD.');
  }
  else {
    if (database !== 'lightcone') notes.push(`Set LF_DB_NAME=${database} for the core and the CLI.`);
    notes.push('Next: lf migrate, then start the core. Everyone signs in again once.');
  }
  if (options.linkSecretSet === false && await renamedBeforeRelease(client, to.schema)) notes.push(LINK_SECRET_NOTE);
  return { database, changed, notes };
}
