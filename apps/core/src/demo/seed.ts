import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Database } from '../db/types.ts';
import { withLegacyEnv } from '../env.ts';
import { hashPassword, normalizeEmail } from '../passwords.ts';
import { hashToken } from '../tokens.ts';
import { waitlistRemovalToken } from '../signup/tokens.ts';
import { encryptSecret, secretsAvailable } from '../social/crypto.ts';
import { inputHash } from '../enrich/hash.ts';
import { articleSummarySchema, NEWSLETTER_BLURB } from '../enrich/article-summary.ts';
import { discussionSummarySchema } from '../enrich/discussion-summary.ts';
import { filterQuotes, verifyQuotes, type IncludedComment } from '../enrich/quotes.ts';
import { EMBEDDING_KIND, EMBEDDING_QUERY_KIND, normalizeTheme, storyEmbeddingInput } from '../enrich/embedding.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { loadEditionSettings } from '../edition/settings.ts';
import { renderEdition } from '../edition/render.ts';
import { buildEditionForWorkspace, loadEnrichments, loadListingId, loadStories } from '../edition/build.ts';
import { loadWindowItems, validateDay } from '../edition/window.ts';
import { dayCandidate, SAME_STORY_PROMPT } from '../edition/group-store.ts';
import { groupStories, pairKey } from '../edition/group.ts';
import { canonicalUrl } from '../feeds/canonical.ts';
import { addDays } from '../schedule.ts';
import type { SocialDigest } from '../signals/types.ts';
import {
  buildAllDayPlans,
  DEMO_FEEDS,
  type DemoDayPlan,
  type DemoStorySpec,
} from './content.ts';
import { demoUuid, eventPairVectors, meanVector, socialTopicVector, topicBasis, topicVector } from './vectors.ts';

export const DEMO_MARKER_KEY = 'demo.seed';
export const DEMO_DEFAULT_TODAY = '2026-12-18';
export const DEMO_DEFAULT_BASE_URL = 'http://127.0.0.1:47811';
export const DEMO_PASSWORD = 'demo-lightcone-2026';
export const DEMO_SETUP_TOKEN = 'demo-setup-lightcone-forest-2026';
export const DEMO_RESET_TOKEN = 'demo-reset-lightcone-forest-2026';
export const DEMO_WAITLIST_INVITE_TOKEN = 'demo-waitlist-invite-lightcone-forest-2026';
export const DEMO_FEED_TOKEN = 'lf_demo_feed_token_morning_desk_2026';
export const DEMO_CHAT_MODEL = 'demo-chat-v1';
export const DEMO_EMBEDDING_MODEL = 'demo-embed-v1';
export const DEMO_MODEL_BASE_URL = 'http://127.0.0.1:47899/v1';

export const DEMO_ACCOUNTS = {
  admin: { email: 'admin@demo.example', workspace: 'Admin Desk', slug: 'admin-desk', role: 'Instance admin (failed run state on Today)' },
  reader: { email: 'reader@demo.example', workspace: 'Morning Desk', slug: 'morning-desk', role: 'Main reader (5 days of editions, full sources & taste)' },
  fresh: { email: 'fresh@demo.example', workspace: 'Blank Slate', slug: 'blank-slate', role: 'Today state: never run (no sources)' },
  running: { email: 'running@demo.example', workspace: 'Live Build', slug: 'live-build', role: 'Today state: run in progress with earlier edition' },
  failed: { email: 'failed@demo.example', workspace: 'Broken Step', slug: 'broken-step', role: 'Today state: failed step with earlier edition' },
  stopped: { email: 'stopped@demo.example', workspace: 'Stopped Build', slug: 'stopped-build', role: 'Today state: stopped (cancelled) run with earlier edition' },
  stale: { email: 'stale@demo.example', workspace: 'Stale Desk', slug: 'stale-desk', role: 'Today state: stale earlier edition' },
  sourced: { email: 'sourced@demo.example', workspace: 'Ready to Build', slug: 'ready-to-build', role: 'Today state: never run (with sources)' },
  unverified: { email: 'unverified@demo.example', workspace: 'New Reader', slug: 'new-reader', role: 'Today state: unverified email' },
  partial: { email: 'partial@demo.example', workspace: 'Coastal Desk', slug: 'coastal-desk', role: 'Today state: partial success (ready with warning)' },
  hostedTimezone: { email: 'hosted-tz@demo.example', workspace: 'Step Two Desk', slug: 'hosted-tz', role: 'Hosted onboarding step 2: time zone (sources added)' },
  hostedExtras: { email: 'hosted-extras@demo.example', workspace: 'Step Three Desk', slug: 'hosted-extras', role: 'Hosted onboarding step 3: optional extras (re-entry mid-way)' },
  hostedReady: { email: 'hosted-ready@demo.example', workspace: 'Step Four Desk', slug: 'hosted-ready', role: 'Hosted onboarding step 4: ready for the first edition' },
  hostedBuilding: { email: 'hosted-building@demo.example', workspace: 'Building Desk', slug: 'hosted-building', role: 'Hosted onboarding step 4: first edition building' },
  hostedEmpty: { email: 'hosted-empty@demo.example', workspace: 'Quiet Start', slug: 'quiet-start', role: 'Hosted onboarding empty first build (one quiet source)' },
  hostedBlocked: { email: 'hosted-blocked@demo.example', workspace: 'Blocked Desk', slug: 'hosted-blocked', role: 'Hosted onboarding step 4: first edition blocked by billing' },
  thin: { email: 'thin@demo.example', workspace: 'Quiet Corner', slug: 'quiet-corner', role: 'Thin edition state (one quiet source)' },
  invited: { email: 'invited@demo.example', workspace: 'Invited Reader', slug: 'invited-reader', role: 'Pending invite (valid one-time setup link)' },
  consentPending: { email: 'consent-pending@demo.example', workspace: 'Pending Consent Desk', slug: 'pending-consent', role: 'Version-change notice (accepted an older legal version)' },
} as const;

export interface DemoSeedOptions {
  today?: string;
  databaseName: string;
  publicBaseUrl?: string;
  linkSecret: string;
  /** Optional lf_owner pool used to truncate an already-marked demo database before re-seeding. */
  ownerPool?: Pool;
  /** Environment override for testing `gf` refusal paths. */
  env?: NodeJS.ProcessEnv;
}

export interface DemoSeedResult {
  today: string;
  publicBaseUrl: string;
  days: string[];
  password: string;
  setupPath: string;
  feedToken: string;
  accounts: typeof DEMO_ACCOUNTS;
  editions: Array<{ day: string; editionId: string; storyCount: number; wordCount: number; leads: number }>;
  runningRunId: string;
  failedRunId: string;
}

export interface DemoMarker {
  version: number;
  today: string;
  publicBaseUrl?: string;
}

function realArray(values: readonly number[]): string {
  return `{${values.map((v) => (Number.isFinite(v) ? String(v) : '0')).join(',')}}`;
}

function demoEnrichConfig(): EnrichConfig {
  const chat = { baseUrl: DEMO_MODEL_BASE_URL, model: DEMO_CHAT_MODEL };
  return {
    articleSummary: chat,
    discussionSummary: { ...chat },
    embedding: { baseUrl: DEMO_MODEL_BASE_URL, model: DEMO_EMBEDDING_MODEL, queryTemplate: '' },
    articleSummaryMaxInput: 12000,
    discussionMaxChars: 24000,
    discussionMaxReplies: 3,
    discussionCommentTruncate: 1200,
    embeddingBatchSize: 32,
    waybackFallback: false,
  };
}

/** Tables that must all be empty before seeding a database without a `demo.seed` marker. */
const FRESHNESS_TABLES = [
  'workspace',
  'app_user',
  'login_identity',
  'source',
  'subscription',
  'instance_setting',
  'setup_token',
  'api_token',
  'edition',
  'item',
  'theme_embedding',
  'llm_usage',
  'waitlist_entry',
] as const;

function databaseFromUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const name = decodeURIComponent(parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? '');
    return name || null;
  } catch {
    return null;
  }
}

/** Refuse `gf` however it is named: explicit databaseName, LF_DB_NAME, GF_DB_NAME, PGDATABASE, or connection URL. */
export function assertNotGfDatabase(databaseName: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  const merged = withLegacyEnv(env);
  const candidates = [
    databaseName,
    merged.LF_DB_NAME,
    env.LF_DB_NAME,
    env.GF_DB_NAME,
    env.PGDATABASE,
    databaseFromUrl(env.DATABASE_URL),
    databaseFromUrl(env.LF_DATABASE_URL),
    databaseFromUrl(env.GF_DATABASE_URL),
  ];
  if (candidates.some((name) => name?.trim().toLowerCase() === 'gf')) {
    throw new Error('Refusing to touch database "gf". Demo seeding and screenshots must only target a scratch or demo database.');
  }
}

/** Validate a public base URL for demo seeding (http:// or https://). */
export function normalizeDemoBaseUrl(raw: string | undefined): string {
  const value = (raw ?? DEMO_DEFAULT_BASE_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid public base URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Public base URL must use http:// or https://: ${value}`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/**
 * Refuse `gf` outright (including Postgres's own `current_database()`), and refuse any database
 * that is neither genuinely fresh (every guarded table empty) nor already marked as a demo database.
 */
export async function assertDemoDatabaseSafe(
  db: Kysely<Database>,
  databaseName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ alreadyMarked: boolean; marker: DemoMarker | null; nonEmptyTables: string[] }> {
  assertNotGfDatabase(databaseName, env);
  const liveDb = (await sql<{ name: string }>`select current_database() as name`.execute(db)).rows[0]?.name;
  assertNotGfDatabase(liveDb, env);

  const markerRow = (await sql<{ value: DemoMarker }>`
    select value from instance_setting where key = ${DEMO_MARKER_KEY}
  `.execute(db)).rows[0];
  const alreadyMarked = Boolean(markerRow);

  const nonEmptyTables: string[] = [];
  for (const table of FRESHNESS_TABLES) {
    const exists = (await sql<{ found: number }>`
      select 1 as found from ${sql.table(table)} limit 1
    `.execute(db)).rows.length > 0;
    if (exists) nonEmptyTables.push(table);
  }

  if (!alreadyMarked && nonEmptyTables.length > 0) {
    throw new Error(
      `Refusing to seed "${liveDb ?? databaseName}": database is not fresh (found rows in ${nonEmptyTables.join(', ')}) and is not marked as a demo database.`,
    );
  }
  return { alreadyMarked, marker: markerRow?.value ?? null, nonEmptyTables };
}

/**
 * Wipe all application tables in schema `lf` (keeping migrations and `instance_setting`, so the
 * `demo.seed` marker survives until the subsequent `lf_system` transaction replaces it atomically).
 */
async function resetDemoTables(ownerPool: Pool): Promise<void> {
  const res = await ownerPool.query<{ tablename: string }>(
    `select tablename from pg_tables
     where schemaname = 'lf'
       and tablename not in ('kysely_migration', 'kysely_migration_lock', 'instance_setting', 'quota_plan')
     order by tablename`,
  );
  if (!res.rows.length) return;
  const quoted = res.rows.map((r) => `"lf"."${r.tablename.replace(/"/g, '""')}"`).join(', ');
  await ownerPool.query(`truncate table ${quoted} restart identity cascade`);
}

/** Clear all Graphile Worker queue/job tables (preserving `graphile_worker.migrations`) as `lf_system`. */
async function clearGraphileWorkerJobs(db: Kysely<Database>): Promise<void> {
  const res = await sql<{ tablename: string }>`
    select tablename from pg_tables
    where schemaname = 'graphile_worker'
      and tablename <> 'migrations'
    order by tablename
  `.execute(db);
  if (!res.rows.length) return;
  const quoted = res.rows.map((r) => `"graphile_worker"."${r.tablename.replace(/"/g, '""')}"`).join(', ');
  await sql.raw(`truncate table ${quoted} restart identity cascade`).execute(db);
}

function isoAt(day: string, hour: number, minute = 0): string {
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return `${day}T${hh}:${mm}:00.000Z`;
}

function storyVector(story: DemoStorySpec, day: string): number[] {
  if (story.customVec) return story.customVec;
  return topicVector(story.topic, `${day}:${story.slug}`, {
    secondary: story.secondaryTopic,
    secondaryWeight: 0.2,
    topicWeight: 0.62,
  });
}

async function seedAccount(
  db: Kysely<Database>,
  spec: {
    key: string;
    workspaceName: string;
    workspaceSlug: string;
    handle: string;
    email: string;
    passwordHash: string | null;
    isAdmin: boolean;
    emailVerified?: boolean;
    createdAt: string;
  },
): Promise<{ workspaceId: string; userId: string }> {
  const workspaceId = demoUuid('workspace', spec.key);
  const userId = demoUuid('user', spec.key);
  const membershipId = demoUuid('membership', spec.key);
  await sql`
    insert into workspace (id, name, slug, created_at, updated_at)
    values (${workspaceId}, ${spec.workspaceName}, ${spec.workspaceSlug}, ${spec.createdAt}::timestamptz, ${spec.createdAt}::timestamptz)
  `.execute(db);
  await sql`
    insert into app_user (id, workspace_id, handle, display_name, is_admin, created_at, updated_at)
    values (${userId}, ${workspaceId}, ${spec.handle}, ${spec.workspaceName}, ${spec.isAdmin}, ${spec.createdAt}::timestamptz, ${spec.createdAt}::timestamptz)
  `.execute(db);
  await sql`
    insert into membership (id, workspace_id, user_id, role, created_at)
    values (${membershipId}, ${workspaceId}, ${userId}, 'owner', ${spec.createdAt}::timestamptz)
  `.execute(db);
  await sql`
    insert into login_identity (user_id, email, normalized_email, password_hash, password_changed_at, email_verified_at, created_at, updated_at)
    values (
      ${userId}, ${spec.email}, ${normalizeEmail(spec.email)}, ${spec.passwordHash},
      ${spec.passwordHash ? spec.createdAt : null}::timestamptz, ${spec.emailVerified === false ? null : spec.createdAt}::timestamptz, ${spec.createdAt}::timestamptz, ${spec.createdAt}::timestamptz
    )
  `.execute(db);
  return { workspaceId, userId };
}

/**
 * Seed a complete, deterministic 5-day demo database and build every edition using the real build pipeline.
 * Makes zero external network or model calls.
 */
export async function seedDemoDatabase(
  rootDb: Kysely<Database>,
  opts: DemoSeedOptions,
): Promise<DemoSeedResult> {
  const today = opts.today ?? DEMO_DEFAULT_TODAY;
  validateDay(today);
  const publicBaseUrl = normalizeDemoBaseUrl(opts.publicBaseUrl);
  assertNotGfDatabase(opts.databaseName, opts.env);

  // Hash the demo password before taking database advisory locks.
  const passwordHash = await hashPassword(DEMO_PASSWORD);

  return rootDb.connection().execute(async (conn) => {
    // Serialize concurrent demo seeds (5151, 9) and first-run setup (5151, 4).
    await sql`select pg_advisory_lock(5151, 9), pg_advisory_lock(5151, 4)`.execute(conn);
    try {
      const state = await assertDemoDatabaseSafe(conn, opts.databaseName, opts.env);
      if (state.alreadyMarked) {
        if (!opts.ownerPool) {
          throw new Error('Re-seeding a marked demo database requires owner credentials to reset tables.');
        }
        await resetDemoTables(opts.ownerPool);
      }

      return await conn.transaction().execute(async (trx) => {
        // Re-check inside the transaction as defense in depth before any writes.
        await assertDemoDatabaseSafe(trx, opts.databaseName, opts.env);
        if (state.alreadyMarked) {
          await sql`delete from instance_setting`.execute(trx);
        }
        await clearGraphileWorkerJobs(trx);
        return populateDemoData(trx, {
          today,
          publicBaseUrl,
          linkSecret: opts.linkSecret,
          passwordHash,
        });
      });
    } finally {
      await sql`select pg_advisory_unlock(5151, 4), pg_advisory_unlock(5151, 9)`.execute(conn);
    }
  });
}

async function populateDemoData(
  db: Kysely<Database>,
  opts: { today: string; publicBaseUrl: string; linkSecret: string; passwordHash: string },
): Promise<DemoSeedResult> {
  const { today, publicBaseUrl, passwordHash } = opts;
  const days = [-4, -3, -2, -1, 0].map((offset) => addDays(today, offset));
  const firstDay = days[0]!;
  const baseTs = isoAt(firstDay, 6, 0);
  const latestTs = isoAt(today, 22, 0);
  const enrichConfig = demoEnrichConfig();

  // 1. Instance settings (demo models and reader schedule; demo.seed marker written last).
  await sql`
    insert into instance_setting (key, value, updated_at)
    values
      ('models', ${JSON.stringify({
        chat: { baseUrl: DEMO_MODEL_BASE_URL, model: DEMO_CHAT_MODEL },
        embedding: { baseUrl: DEMO_MODEL_BASE_URL, model: DEMO_EMBEDDING_MODEL, queryTemplate: '' },
      })}::jsonb, ${latestTs}::timestamptz),
      ('models.last_embedding_model', ${JSON.stringify(DEMO_EMBEDDING_MODEL)}::jsonb, ${latestTs}::timestamptz),
      ('schedule.catch_up_hours', ${JSON.stringify(12)}::jsonb, ${latestTs}::timestamptz),
      ('feature.reader_schedules', 'true'::jsonb, ${latestTs}::timestamptz),
      ('feature.signup', ${JSON.stringify('waitlist')}::jsonb, ${latestTs}::timestamptz),
      ('mail.smtp', ${JSON.stringify({
        host: '127.0.0.1', port: 2525, security: 'none', username: '', fromAddress: 'noreply@demo.example',
        fromName: 'Lightcone Forest', replyTo: '', allowSelfSigned: false, globalHourlyLimit: 100,
      })}::jsonb, ${latestTs}::timestamptz)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at
  `.execute(db);

  // 2. Accounts & workspaces covering every UI state.
  const adminAcc = await seedAccount(db, {
    key: 'admin',
    workspaceName: DEMO_ACCOUNTS.admin.workspace,
    workspaceSlug: DEMO_ACCOUNTS.admin.slug,
    handle: 'admin',
    email: DEMO_ACCOUNTS.admin.email,
    passwordHash,
    isAdmin: true,
    createdAt: baseTs,
  });
  const readerAcc = await seedAccount(db, {
    key: 'reader',
    workspaceName: DEMO_ACCOUNTS.reader.workspace,
    workspaceSlug: DEMO_ACCOUNTS.reader.slug,
    handle: 'mira',
    email: DEMO_ACCOUNTS.reader.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const freshAcc = await seedAccount(db, {
    key: 'fresh',
    workspaceName: DEMO_ACCOUNTS.fresh.workspace,
    workspaceSlug: DEMO_ACCOUNTS.fresh.slug,
    handle: 'fresh',
    email: DEMO_ACCOUNTS.fresh.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const runningAcc = await seedAccount(db, {
    key: 'running',
    workspaceName: DEMO_ACCOUNTS.running.workspace,
    workspaceSlug: DEMO_ACCOUNTS.running.slug,
    handle: 'running',
    email: DEMO_ACCOUNTS.running.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const failedAcc = await seedAccount(db, {
    key: 'failed',
    workspaceName: DEMO_ACCOUNTS.failed.workspace,
    workspaceSlug: DEMO_ACCOUNTS.failed.slug,
    handle: 'failed',
    email: DEMO_ACCOUNTS.failed.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const stoppedAcc = await seedAccount(db, {
    key: 'stopped',
    workspaceName: DEMO_ACCOUNTS.stopped.workspace,
    workspaceSlug: DEMO_ACCOUNTS.stopped.slug,
    handle: 'stopped',
    email: DEMO_ACCOUNTS.stopped.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const staleAcc = await seedAccount(db, {
    key: 'stale',
    workspaceName: DEMO_ACCOUNTS.stale.workspace,
    workspaceSlug: DEMO_ACCOUNTS.stale.slug,
    handle: 'stale',
    email: DEMO_ACCOUNTS.stale.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const sourcedAcc = await seedAccount(db, {
    key: 'sourced',
    workspaceName: DEMO_ACCOUNTS.sourced.workspace,
    workspaceSlug: DEMO_ACCOUNTS.sourced.slug,
    handle: 'sourced',
    email: DEMO_ACCOUNTS.sourced.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const hostedTimezoneAcc = await seedAccount(db, {
    key: 'hosted:timezone',
    workspaceName: DEMO_ACCOUNTS.hostedTimezone.workspace,
    workspaceSlug: DEMO_ACCOUNTS.hostedTimezone.slug,
    handle: 'hosted-tz',
    email: DEMO_ACCOUNTS.hostedTimezone.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const hostedExtrasAcc = await seedAccount(db, {
    key: 'hosted:extras',
    workspaceName: DEMO_ACCOUNTS.hostedExtras.workspace,
    workspaceSlug: DEMO_ACCOUNTS.hostedExtras.slug,
    handle: 'hosted-extras',
    email: DEMO_ACCOUNTS.hostedExtras.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const hostedReadyAcc = await seedAccount(db, {
    key: 'hosted:ready',
    workspaceName: DEMO_ACCOUNTS.hostedReady.workspace,
    workspaceSlug: DEMO_ACCOUNTS.hostedReady.slug,
    handle: 'hosted-ready',
    email: DEMO_ACCOUNTS.hostedReady.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const hostedBuildingAcc = await seedAccount(db, {
    key: 'hosted:building',
    workspaceName: DEMO_ACCOUNTS.hostedBuilding.workspace,
    workspaceSlug: DEMO_ACCOUNTS.hostedBuilding.slug,
    handle: 'hosted-building',
    email: DEMO_ACCOUNTS.hostedBuilding.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const hostedEmptyAcc = await seedAccount(db, {
    key: 'hosted:empty',
    workspaceName: DEMO_ACCOUNTS.hostedEmpty.workspace,
    workspaceSlug: DEMO_ACCOUNTS.hostedEmpty.slug,
    handle: 'hosted-empty',
    email: DEMO_ACCOUNTS.hostedEmpty.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const hostedBlockedAcc = await seedAccount(db, {
    key: 'hosted:blocked',
    workspaceName: DEMO_ACCOUNTS.hostedBlocked.workspace,
    workspaceSlug: DEMO_ACCOUNTS.hostedBlocked.slug,
    handle: 'hosted-blocked',
    email: DEMO_ACCOUNTS.hostedBlocked.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const thinAcc = await seedAccount(db, {
    key: 'thin',
    workspaceName: DEMO_ACCOUNTS.thin.workspace,
    workspaceSlug: DEMO_ACCOUNTS.thin.slug,
    handle: 'thin',
    email: DEMO_ACCOUNTS.thin.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  await seedAccount(db, {
    key: 'unverified',
    workspaceName: DEMO_ACCOUNTS.unverified.workspace,
    workspaceSlug: DEMO_ACCOUNTS.unverified.slug,
    handle: 'unverified',
    email: DEMO_ACCOUNTS.unverified.email,
    passwordHash,
    isAdmin: false,
    emailVerified: false,
    createdAt: baseTs,
  });
  const partialAcc = await seedAccount(db, {
    key: 'partial',
    workspaceName: DEMO_ACCOUNTS.partial.workspace,
    workspaceSlug: DEMO_ACCOUNTS.partial.slug,
    handle: 'partial',
    email: DEMO_ACCOUNTS.partial.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });
  const invitedAcc = await seedAccount(db, {
    key: 'invited',
    workspaceName: DEMO_ACCOUNTS.invited.workspace,
    workspaceSlug: DEMO_ACCOUNTS.invited.slug,
    handle: 'invited',
    email: DEMO_ACCOUNTS.invited.email,
    passwordHash: null,
    isAdmin: false,
    createdAt: baseTs,
  });
  await seedAccount(db, {
    key: 'consent:pending',
    workspaceName: DEMO_ACCOUNTS.consentPending.workspace,
    workspaceSlug: DEMO_ACCOUNTS.consentPending.slug,
    handle: 'consent-pending',
    email: DEMO_ACCOUNTS.consentPending.email,
    passwordHash,
    isAdmin: false,
    createdAt: baseTs,
  });

  // Valid one-time setup link for invited@demo.example (opening it does not consume it).
  await sql`
    insert into setup_token (id, user_id, token_hash, purpose, expires_at, created_at)
    values (
      ${demoUuid('setup-token', 'invited')},
      ${invitedAcc.userId},
      ${hashToken(DEMO_SETUP_TOKEN)},
      'setup',
      now() + interval '30 days',
      ${latestTs}::timestamptz
    )
  `.execute(db);

  // Waitlist entries for the console and waitlist pages, plus a demo reset link and invitation link.
  const waitlistRows = [
    { key: 'confirmed', email: 'waitlist@demo.example', confirmed: isoAt(days[2]!, 9, 0), invited: null, created: isoAt(days[3]!, 14, 0) },
    { key: 'invited', email: 'waitlist-invite@demo.example', confirmed: isoAt(days[1]!, 10, 30), invited: isoAt(days[1]!, 11, 0), created: isoAt(days[3]!, 15, 0) },
    { key: 'unconfirmed', email: 'waitlist-new@demo.example', confirmed: null, invited: null, created: isoAt(today, 8, 0) },
  ] as const;
  const waitlistIds = new Map<string, string>();
  for (const row of waitlistRows) {
    const id = demoUuid('waitlist', row.key);
    waitlistIds.set(row.key, id);
    const nonce = demoUuid('waitlist-nonce', row.key);
    const removalHash = hashToken(waitlistRemovalToken(nonce, { LF_LINK_SECRET: opts.linkSecret }));
    await sql`
      insert into waitlist_entry (id, email, removal_nonce, removal_token_hash, confirmed_at, invited_at, created_at, updated_at)
      values (${id}, ${row.email}, ${nonce}, ${removalHash},
        ${row.confirmed}::timestamptz, ${row.invited}::timestamptz, ${row.created}::timestamptz, ${row.created}::timestamptz)
    `.execute(db);
  }
  await sql`
    insert into setup_token (id, waitlist_entry_id, token_hash, purpose, expires_at, created_at)
    values (
      ${demoUuid('waitlist-invite-token', 'invited')},
      ${waitlistIds.get('invited')!},
      ${hashToken(DEMO_WAITLIST_INVITE_TOKEN)},
      'waitlist_invite',
      now() + interval '365 days',
      ${latestTs}::timestamptz
    )
  `.execute(db);
  await sql`
    insert into setup_token (id, user_id, token_hash, purpose, expires_at, created_at)
    values (
      ${demoUuid('reset-token', 'reader')},
      ${readerAcc.userId},
      ${hashToken(DEMO_RESET_TOKEN)},
      'password_reset',
      now() + interval '365 days',
      ${latestTs}::timestamptz
    )
  `.execute(db);

  // 2b. Demo billing rows for the Billing page and operator console screenshots: reader and admin
  // have active fake subscriptions; the other workspaces are comped so their Today pages are unchanged.
  // Only shown when Stripe is configured in the environment and hosted billing is on.
  const demoPeriodEnd = isoAt(addDays(today, 20), 0, 0);
  for (const [wsId, key] of [[readerAcc.workspaceId, 'reader'], [adminAcc.workspaceId, 'admin']] as const) {
    await sql`
      insert into workspace_billing(workspace_id, customer_id, subscription_id, subscription_status, current_period_end, updated_at)
      values (${wsId}, ${`cus_fake_demo_${key}`}, ${`sub_fake_demo_${key}`}, 'active', ${demoPeriodEnd}::timestamptz, ${latestTs}::timestamptz)
    `.execute(db);
    await sql`update workspace set plan = 'hosted' where id = ${wsId}`.execute(db);
  }
  for (const wsId of [freshAcc.workspaceId, runningAcc.workspaceId, failedAcc.workspaceId]) {
    await sql`
      insert into workspace_billing(workspace_id, comped_at, updated_at)
      values (${wsId}, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
    `.execute(db);
    await sql`update workspace set plan = 'hosted' where id = ${wsId}`.execute(db);
  }
  // The blocked onboarding reader is a new hosted workspace with no subscription or trial.
  await sql`
    insert into workspace_billing(workspace_id, updated_at)
    values (${hostedBlockedAcc.workspaceId}, ${latestTs}::timestamptz)
  `.execute(db);

  // 3. Schedules (admin schedule page shows multiple workspaces in on/off states).
  await sql`
    insert into edition_schedule (workspace_id, enabled, local_time, last_day, last_outcome, last_message, last_at, updated_by, updated_at)
    values
      (${readerAcc.workspaceId}, true, '06:30', ${today}, 'queued', 'Started the daily run.', ${isoAt(today, 6, 30)}::timestamptz, ${adminAcc.userId}, ${isoAt(today, 6, 30)}::timestamptz),
      (${adminAcc.workspaceId}, false, '07:00', null, null, null, null, ${adminAcc.userId}, ${baseTs}::timestamptz),
      (${hostedExtrasAcc.workspaceId}, true, '06:00', ${addDays(today, 1)}, null, null, null, ${hostedExtrasAcc.userId}, ${baseTs}::timestamptz),
      (${hostedReadyAcc.workspaceId}, true, '06:00', ${addDays(today, 1)}, null, null, null, ${hostedReadyAcc.userId}, ${baseTs}::timestamptz),
      (${hostedBuildingAcc.workspaceId}, true, '06:00', ${addDays(today, 1)}, null, null, null, ${hostedBuildingAcc.userId}, ${baseTs}::timestamptz),
      (${hostedEmptyAcc.workspaceId}, true, '06:00', ${addDays(today, 1)}, null, null, null, ${hostedEmptyAcc.userId}, ${baseTs}::timestamptz),
      (${hostedBlockedAcc.workspaceId}, true, '06:00', ${addDays(today, 1)}, null, null, null, ${hostedBlockedAcc.userId}, ${baseTs}::timestamptz)
  `.execute(db);

  // 4. Sources & subscriptions.
  const sourceIds = new Map<string, string>();

  // Shared Hacker News source.
  const hnSourceId = demoUuid('source', 'hn:front');
  sourceIds.set('hn:front', hnSourceId);
  await sql`
    insert into source (id, kind, platform, key, scope, owner_workspace_id, config, created_at, updated_at)
    values (${hnSourceId}, 'hn', 'hacker-news', 'hn:front', 'shared', null, ${JSON.stringify({ title: 'Hacker News' })}::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
  `.execute(db);
  for (const [wsKey, wsId] of [
    ['reader', readerAcc.workspaceId],
    ['running', runningAcc.workspaceId],
    ['failed', failedAcc.workspaceId],
    ['stopped', stoppedAcc.workspaceId],
    ['stale', staleAcc.workspaceId],
    ['sourced', sourcedAcc.workspaceId],
    ['partial', partialAcc.workspaceId],
    ['hosted:timezone', hostedTimezoneAcc.workspaceId],
    ['hosted:extras', hostedExtrasAcc.workspaceId],
    ['hosted:ready', hostedReadyAcc.workspaceId],
    ['hosted:building', hostedBuildingAcc.workspaceId],
    ['hosted:empty', hostedEmptyAcc.workspaceId],
    ['hosted:blocked', hostedBlockedAcc.workspaceId],
    ['thin', thinAcc.workspaceId],
  ] as const) {
    await sql`
      insert into subscription (id, workspace_id, source_id, folder, folder_order, created_at)
      values (${demoUuid('sub', `${wsKey}:hn`)}, ${wsId}, ${hnSourceId}, null, -1, ${baseTs}::timestamptz)
    `.execute(db);
  }

  // RSS feeds across 4 folders (healthy, failing, dead, personal with masked query param, unsubscribed).
  for (const feed of DEMO_FEEDS) {
    const srcId = demoUuid('source', feed.key);
    sourceIds.set(feed.key, srcId);
    const scope = feed.personal ? 'personal' : 'shared';
    const owner = feed.personal ? readerAcc.workspaceId : null;
    const cfg: Record<string, unknown> = {
      url: feed.url,
      title: feed.title,
      siteUrl: feed.siteUrl,
      lastPollAt: isoAt(today, 21, 15),
    };
    if (feed.health === 'healthy') {
      cfg.lastSuccessAt = isoAt(today, 21, 15);
      cfg.lastStatus = 200;
      cfg.consecutiveErrors = 0;
    } else if (feed.health === 'failing') {
      cfg.lastSuccessAt = isoAt(days[2]!, 14, 0);
      cfg.lastStatus = feed.lastStatus ?? null;
      cfg.consecutiveErrors = feed.consecutiveErrors ?? 3;
      cfg.lastError = feed.lastError ?? 'timed out';
      cfg.lastErrorAt = isoAt(today, 21, 15);
      cfg.nextPollAt = isoAt(addDays(today, 1), 1, 15);
    } else if (feed.health === 'dead') {
      cfg.lastSuccessAt = isoAt(days[0]!, 9, 0);
      cfg.lastStatus = feed.lastStatus ?? 410;
      cfg.consecutiveErrors = feed.consecutiveErrors ?? 12;
      cfg.lastError = feed.lastError ?? 'gone (HTTP 410)';
      cfg.lastErrorAt = isoAt(today, 18, 0);
      cfg.dead = true;
    }
    await sql`
      insert into source (id, kind, platform, key, scope, owner_workspace_id, config, created_at, updated_at)
      values (${srcId}, 'rss', 'rss', ${feed.key}, ${scope}, ${owner}, ${JSON.stringify(cfg)}::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
    `.execute(db);
    await sql`
      insert into subscription (id, workspace_id, source_id, folder, folder_order, ended_at, created_at)
      values (
        ${demoUuid('sub', `reader:${feed.key}`)},
        ${readerAcc.workspaceId},
        ${srcId},
        ${feed.folder},
        ${feed.folderOrder},
        ${feed.ended ? isoAt(days[3]!, 10, 0) : null}::timestamptz,
        ${baseTs}::timestamptz
      )
    `.execute(db);
  }
  // Give running, failed, sourced, and partial workspaces feed subscriptions too.
  const firstFeedId = sourceIds.get('feed:harbor-ledger')!;
  const secondFeedId = sourceIds.get('feed:kernel-loom')!;
  for (const [wsKey, wsId] of [
    ['running', runningAcc.workspaceId],
    ['failed', failedAcc.workspaceId],
    ['stopped', stoppedAcc.workspaceId],
    ['stale', staleAcc.workspaceId],
    ['sourced', sourcedAcc.workspaceId],
    ['partial', partialAcc.workspaceId],
  ] as const) {
    await sql`
      insert into subscription (id, workspace_id, source_id, folder, folder_order, created_at)
      values (${demoUuid('sub', `${wsKey}:feed`)}, ${wsId}, ${firstFeedId}, 'Cities', 0, ${baseTs}::timestamptz)
    `.execute(db);
  }
  await sql`
    insert into subscription (id, workspace_id, source_id, folder, folder_order, created_at)
    values (${demoUuid('sub', 'sourced:feed-2')}, ${sourcedAcc.workspaceId}, ${secondFeedId}, 'Systems', 1, ${baseTs}::timestamptz)
  `.execute(db);

  // Personal Newsletter source & mailbox connection (no real credentials).
  const nlSourceId = demoUuid('source', 'reader:newsletters');
  sourceIds.set('newsletters', nlSourceId);
  await sql`
    insert into source (id, kind, platform, key, scope, owner_workspace_id, config, created_at, updated_at)
    values (${nlSourceId}, 'imap', 'email', 'newsletters', 'personal', ${readerAcc.workspaceId}, ${JSON.stringify({ title: 'Newsletters' })}::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
  `.execute(db);
  const nlConnId = demoUuid('newsletter-conn', 'reader');
  const nlSecret = secretsAvailable()
    ? encryptSecret('demo-mailbox-not-a-real-secret', { id: nlConnId, workspaceId: readerAcc.workspaceId, network: 'imap' })
    : 'demo-placeholder-no-secrets-key';
  await sql`
    insert into newsletter_connection (id, workspace_id, user_id, source_id, settings, secret, updated_at)
    values (
      ${nlConnId},
      ${readerAcc.workspaceId},
      ${readerAcc.userId},
      ${nlSourceId},
      ${JSON.stringify({ host: 'mail.demo.example', port: 993, user: 'newsletters@demo.example', folder: 'Newsletters', markSeen: true })}::jsonb,
      ${nlSecret},
      ${latestTs}::timestamptz
    )
  `.execute(db);

  // Personal Reddit capture source.
  const redditSourceId = demoUuid('source', 'reader:reddit');
  sourceIds.set('capture:reddit', redditSourceId);
  await sql`
    insert into source (id, kind, platform, key, scope, owner_workspace_id, config, created_at, updated_at)
    values (${redditSourceId}, 'capture', 'reddit', 'capture:reddit', 'personal', ${readerAcc.workspaceId}, ${JSON.stringify({ title: 'Reddit' })}::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
  `.execute(db);

  // Bluesky & Mastodon accounts + feeds.
  const bskyCredId = demoUuid('cred', 'reader:bluesky');
  const mastoCredId = demoUuid('cred', 'reader:mastodon');
  const bskySecret = secretsAvailable()
    ? encryptSecret('demo-bluesky-app-password', { id: bskyCredId, workspaceId: readerAcc.workspaceId, network: 'bluesky' })
    : null;
  const mastoSecret = secretsAvailable()
    ? encryptSecret('demo-mastodon-read-token', { id: mastoCredId, workspaceId: readerAcc.workspaceId, network: 'mastodon' })
    : null;

  await sql`
    insert into source_credential (id, workspace_id, user_id, network, account_id, handle, server, secret, created_at, last_used_at, last_fetch_at)
    values
      (${bskyCredId}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'bluesky', 'did:example:mira-chen', 'mira-chen.demo.example', 'https://pds.demo.example', ${bskySecret}, ${baseTs}::timestamptz, ${isoAt(today, 21, 0)}::timestamptz, ${isoAt(today, 21, 0)}::timestamptz),
      (${mastoCredId}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'mastodon', '10928374', 'mira@mastodon.demo.example', 'https://mastodon.demo.example', ${mastoSecret}, ${baseTs}::timestamptz, ${isoAt(today, 21, 5)}::timestamptz, ${isoAt(today, 21, 5)}::timestamptz)
  `.execute(db);

  const bskySourceId = demoUuid('source', 'reader:social:bluesky');
  const mastoSourceId = demoUuid('source', 'reader:social:mastodon');
  await sql`
    insert into source (id, kind, platform, key, scope, owner_workspace_id, config, created_at, updated_at)
    values
      (${bskySourceId}, 'capture', 'bluesky', ${`social:${bskyCredId}`}, 'personal', ${readerAcc.workspaceId}, '{}'::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz),
      (${mastoSourceId}, 'capture', 'mastodon', ${`social:${mastoCredId}`}, 'personal', ${readerAcc.workspaceId}, '{}'::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
  `.execute(db);

  const socialFeeds = [
    { key: 'bsky:following', id: demoUuid('sfeed', 'bsky:following'), credId: bskyCredId, sourceId: bskySourceId, network: 'bluesky' as const, kind: 'following', externalId: 'following', title: 'Following', enabled: true, lastError: null, weight: 1 },
    { key: 'bsky:civic', id: demoUuid('sfeed', 'bsky:civic'), credId: bskyCredId, sourceId: bskySourceId, network: 'bluesky' as const, kind: 'custom', externalId: 'at://did:example:civic/app.bsky.feed.generator/transit', title: 'Civic Tech & Transit', enabled: true, lastError: null, weight: 0.8 },
    { key: 'bsky:weekend', id: demoUuid('sfeed', 'bsky:weekend'), credId: bskyCredId, sourceId: bskySourceId, network: 'bluesky' as const, kind: 'list', externalId: 'at://did:example:mira-chen/app.bsky.graph.list/weekend', title: 'Weekend Reading', enabled: false, lastError: null, weight: 1 },
    { key: 'masto:home', id: demoUuid('sfeed', 'masto:home'), credId: mastoCredId, sourceId: mastoSourceId, network: 'mastodon' as const, kind: 'home', externalId: 'home', title: 'Home timeline', enabled: true, lastError: null, weight: 1 },
    { key: 'masto:urbanism', id: demoUuid('sfeed', 'masto:urbanism'), credId: mastoCredId, sourceId: mastoSourceId, network: 'mastodon' as const, kind: 'hashtag', externalId: 'urbanism', title: '#urbanism', enabled: true, lastError: null, weight: 0.6 },
    { key: 'masto:systems', id: demoUuid('sfeed', 'masto:systems'), credId: mastoCredId, sourceId: mastoSourceId, network: 'mastodon' as const, kind: 'list', externalId: '42', title: 'Systems Engineers', enabled: true, lastError: 'rate limited — retrying later', weight: 1 },
  ];
  const socialFeedMap = new Map(socialFeeds.map((f) => [f.key, f]));
  for (const f of socialFeeds) {
    await sql`
      insert into social_feed (id, workspace_id, credential_id, source_id, kind, external_id, title, enabled, last_fetch_at, last_error)
      values (${f.id}, ${readerAcc.workspaceId}, ${f.credId}, ${f.sourceId}, ${f.kind}, ${f.externalId}, ${f.title}, ${f.enabled}, ${isoAt(today, 21, 5)}::timestamptz, ${f.lastError})
    `.execute(db);
  }

  // Devices + feed reader token.
  await sql`
    insert into api_token (id, user_id, workspace_id, name, scopes, token_hash, last_used_at, revoked_at, created_at, updated_at)
    values
      (${demoUuid('token', 'reader:laptop')}, ${readerAcc.userId}, ${readerAcc.workspaceId}, 'Browser on laptop', array['ingest']::text[], ${hashToken('lf_demo_ingest_laptop_2026')}, ${isoAt(today, 20, 45)}::timestamptz, null, ${baseTs}::timestamptz, ${isoAt(today, 20, 45)}::timestamptz),
      (${demoUuid('token', 'reader:old-desktop')}, ${readerAcc.userId}, ${readerAcc.workspaceId}, 'Old desktop browser', array['ingest']::text[], ${hashToken('lf_demo_ingest_old_2026')}, ${isoAt(days[1]!, 14, 20)}::timestamptz, ${isoAt(days[2]!, 9, 10)}::timestamptz, ${baseTs}::timestamptz, ${isoAt(days[2]!, 9, 10)}::timestamptz),
      (${demoUuid('token', 'reader:feed')}, ${readerAcc.userId}, ${readerAcc.workspaceId}, 'Feed reader on tablet', array['feed']::text[], ${hashToken(DEMO_FEED_TOKEN)}, ${isoAt(today, 7, 12)}::timestamptz, null, ${baseTs}::timestamptz, ${isoAt(today, 7, 12)}::timestamptz)
  `.execute(db);

  // Workspace settings + realistic recent changes history.
  const readerSettings: Array<[string, unknown]> = [
    ['edition.timezone', 'UTC'],
    ['edition.word_budget', 3000],
    ['edition.min_leads', 3],
    ['edition.max_leads', 6],
    ['edition.style', 'editorial'],
    ['edition.show_theme_links', true],
    ['edition.widely_covered', 3],
    ['edition.section_order', ['Hacker News', 'Science', 'Open source', 'Cities', 'Policy', 'Newsletters', 'Reddit']],
    ['social.feed_weights', { [socialFeedMap.get('bsky:civic')!.id]: 0.8 }],
  ];
  for (const [key, value] of readerSettings) {
    await sql`
      insert into workspace_setting (workspace_id, key, value, created_at, updated_at)
      values (${readerAcc.workspaceId}, ${key}, ${JSON.stringify(value)}::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
    `.execute(db);
  }
  // Hosted onboarding states: step 3 has sources + time zone; step 4 adds the completed extras choice.
  for (const wsId of [hostedExtrasAcc.workspaceId, hostedReadyAcc.workspaceId, hostedBuildingAcc.workspaceId, hostedEmptyAcc.workspaceId, hostedBlockedAcc.workspaceId]) {
    await sql`
      insert into workspace_setting (workspace_id, key, value, created_at, updated_at)
      values (${wsId}, 'edition.timezone', '"UTC"'::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
    `.execute(db);
  }
  for (const wsId of [hostedReadyAcc.workspaceId, hostedBuildingAcc.workspaceId, hostedEmptyAcc.workspaceId, hostedBlockedAcc.workspaceId]) {
    await sql`
      insert into workspace_setting (workspace_id, key, value, created_at, updated_at)
      values (${wsId}, 'onboarding.extras_done', 'true'::jsonb, ${baseTs}::timestamptz, ${latestTs}::timestamptz)
    `.execute(db);
  }
  await sql`
    insert into setting_change (id, workspace_id, user_id, key, old_value, new_value, created_at)
    values
      (${demoUuid('setting-chg', '1')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'edition.word_budget', '2400'::jsonb, '3000'::jsonb, ${isoAt(days[1]!, 8, 15)}::timestamptz),
      (${demoUuid('setting-chg', '2')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'edition.max_leads', '5'::jsonb, '6'::jsonb, ${isoAt(days[2]!, 9, 40)}::timestamptz),
      (${demoUuid('setting-chg', '3')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'edition.widely_covered', '4'::jsonb, '3'::jsonb, ${isoAt(days[3]!, 11, 5)}::timestamptz)
  `.execute(db);

  // 5. Seed 5 consecutive days of items, comments, enrichments, embeddings, and social digests.
  const pairMeaningVecs = eventPairVectors('marine-ecology', 'd4-kelp-carbon', 0.94);
  const pairJudgedYesVecs = eventPairVectors('water-infra', 'd4-sluice-crest', 0.67);
  const pairJudgedNoVecs = eventPairVectors('compilers-os', 'd4-wasm-different', 0.66);
  const plans = buildAllDayPlans(pairMeaningVecs, pairJudgedYesVecs, pairJudgedNoVecs);

  const itemIdBySlug = new Map<string, string>();
  const storyBySlug = new Map<string, { story: DemoStorySpec; day: string; vec: number[] }>();
  const sharedThemes = new Map<string, { text: string; vec: number[] }>();

  const seedDayContent = async (plan: DemoDayPlan, day: string): Promise<void> => {
    // Create HN listing for this day.
    const listingId = demoUuid('listing', `hn:front:${day}`);
    await sql`
      insert into listing (id, source_id, key, created_at, updated_at)
      values (${listingId}, ${hnSourceId}, ${`hn:front:${day}`}, ${isoAt(day, 23, 0)}::timestamptz, ${isoAt(day, 23, 0)}::timestamptz)
    `.execute(db);

    // Seed parent issues for link-digest newsletters (M7 split issues).
    const digestIssues = new Set(plan.stories.map((s) => s.digestIssueId).filter((v): v is string => Boolean(v)));
    for (const issueId of digestIssues) {
      const sample = plan.stories.find((s) => s.digestIssueId === issueId)!;
      const issueItemId = demoUuid('item', `issue:${issueId}`);
      await sql`
        insert into item (
          id, source_id, source_platform, source_item_id, type, title, content_text,
          actor, published_at, fetched_at, provenance, raw, owner_workspace_id, created_at, updated_at
        ) values (
          ${issueItemId}, ${nlSourceId}, 'email', ${issueId}, 'article',
          ${`${sample.senderName ?? 'Link Digest'} — ${day}`},
          'Split link-digest issue.',
          ${JSON.stringify({ name: sample.senderName ?? 'Five Links from the Coast', handle: sample.senderHandle ?? 'links@coast-digest.example' })}::jsonb,
          ${isoAt(day, sample.hour, 0)}::timestamptz, ${isoAt(day, sample.hour, 5)}::timestamptz,
          ${JSON.stringify({ fetchedVia: 'imap' })}::jsonb,
          ${JSON.stringify({ digest: { split: true } })}::jsonb,
          ${readerAcc.workspaceId}, ${isoAt(day, sample.hour, 5)}::timestamptz, ${isoAt(day, sample.hour, 5)}::timestamptz
        )
      `.execute(db);
    }

    let hnRankCounter = 1;
    for (const story of plan.stories) {
      const srcId = sourceIds.get(story.sourceKey);
      if (!srcId) throw new Error(`Unknown demo source key: ${story.sourceKey}`);
      const itemId = demoUuid('item', `${day}:${story.slug}`);
      itemIdBySlug.set(story.slug, itemId);
      const vec = storyVector(story, day);
      storyBySlug.set(story.slug, { story, day, vec });

      const isHn = story.section === 'Hacker News';
      const isReddit = story.section === 'Reddit';
      const isEmail = story.section === 'Newsletters';
      const feedSpec = DEMO_FEEDS.find((f) => f.key === story.sourceKey);
      const ownerWs = isReddit || isEmail || feedSpec?.personal ? readerAcc.workspaceId : null;
      const platform = isHn ? 'hacker-news' : isReddit ? 'reddit' : isEmail ? 'email' : 'rss';
      const sourceItemId = isHn
        ? String(9000000 + (plan.dayOffset + 4) * 1000 + hnRankCounter)
        : story.digestIssueId
          ? `${story.digestIssueId}:entry-${story.digestIndex ?? 0}`
          : story.slug;
      const pubTs = isoAt(day, story.hour, 10);

      const engagement = isHn
        ? { points: story.points ?? 60, comments: story.commentsCount ?? 20 }
        : isReddit
          ? { score: story.points ?? 120, comments: story.commentsCount ?? 25 }
          : null;
      const actor = isEmail
        ? { name: story.senderName ?? 'Newsletter', handle: story.senderHandle ?? 'desk@demo.example' }
        : null;
      const raw: Record<string, unknown> = isReddit
        ? { capture: { kind: 'post', subreddit: story.subreddit ?? 'transitcraft', outboundUrl: story.url } }
        : story.digestIssueId
          ? { digestEntry: { issue: story.digestIssueId, index: story.digestIndex ?? 0, linkRecovered: true } }
          : {};
      const provenance = isReddit ? { device: 'Browser on laptop' } : isEmail ? { fetchedVia: 'imap' } : { fetchedVia: platform };

      await sql`
        insert into item (
          id, source_id, source_platform, source_item_id, type, url, title, content_text,
          actor, published_at, fetched_at, thread_root, thread_parent, engagement, provenance, raw,
          owner_workspace_id, created_at, updated_at
        ) values (
          ${itemId}, ${srcId}, ${platform}, ${sourceItemId}, 'article',
          ${isReddit ? (story.permalink ?? story.url) : story.url},
          ${story.title}, ${story.summary ?? null},
          ${actor ? JSON.stringify(actor) : null}::jsonb,
          ${pubTs}::timestamptz, ${pubTs}::timestamptz,
          ${story.digestIssueId ?? null}, null,
          ${engagement ? JSON.stringify(engagement) : null}::jsonb,
          ${JSON.stringify(provenance)}::jsonb,
          ${JSON.stringify(raw)}::jsonb,
          ${ownerWs}, ${pubTs}::timestamptz, ${pubTs}::timestamptz
        )
      `.execute(db);

      if (isHn) {
        const rank = story.hnRank ?? hnRankCounter;
        hnRankCounter++;
        await sql`
          insert into listing_entry (id, listing_id, item_id, rank, created_at, updated_at)
          values (${demoUuid('le', `${day}:${story.slug}`)}, ${listingId}, ${itemId}, ${rank}, ${pubTs}::timestamptz, ${pubTs}::timestamptz)
        `.execute(db);
      }

      // Seed comments (verbatim source for discussion quotes!).
      const includedComments: IncludedComment[] = [];
      if (story.comments?.length) {
        let idx = 0;
        for (const comment of story.comments) {
          idx++;
          const cItemId = demoUuid('comment', `${day}:${story.slug}:${comment.id}`);
          await sql`
            insert into item (
              id, source_id, source_platform, source_item_id, type, content_text,
              actor, published_at, fetched_at, thread_root, thread_parent, raw,
              owner_workspace_id, created_at, updated_at
            ) values (
              ${cItemId}, ${srcId}, ${platform}, ${comment.id}, 'comment', ${comment.text},
              ${isReddit ? null : JSON.stringify({ name: comment.author })}::jsonb,
              ${pubTs}::timestamptz, ${pubTs}::timestamptz,
              ${sourceItemId}, ${comment.parentId ?? sourceItemId},
              ${isReddit ? JSON.stringify({ capture: { kind: 'comment' } }) : JSON.stringify({ siblingRank: idx })}::jsonb,
              ${ownerWs}, ${pubTs}::timestamptz, ${pubTs}::timestamptz
            )
          `.execute(db);
          includedComments.push({
            ref: `c${idx}`,
            commentId: comment.id,
            author: isReddit ? 'a commenter' : comment.author,
            text: comment.text,
          });
        }
      }

      // Enrichments: article_text, article_summary (validated), discussion_summary (validated + quote-verified), embedding.
      if (story.fetchFailed) {
        await sql`
          insert into enrichment (id, item_id, kind, input_hash, prompt_version, model, status, output, error, created_at, updated_at)
          values (
            ${demoUuid('enr', `${day}:${story.slug}:text`)}, ${itemId}, 'article_text',
            ${inputHash('v1', story.url)}, 'v1', 'readability', 'failed', null, 'access denied (403)',
            ${pubTs}::timestamptz, ${pubTs}::timestamptz
          )
        `.execute(db);
      } else if (story.summary) {
        const textOutput: Record<string, unknown> = {
          text: `${story.title}\n\n${story.summary}`,
          excerpt: story.oneLine ?? story.summary.slice(0, 180),
          ...(story.archived
            ? { wayback: { url: `https://archive-mirror.example/web/${day.replace(/-/g, '')}120000/${story.url}`, timestamp: `${day.replace(/-/g, '')}120000` } }
            : {}),
        };
        if (!isEmail) {
          await sql`
            insert into enrichment (id, item_id, kind, input_hash, prompt_version, model, status, output, error, created_at, updated_at)
            values (
              ${demoUuid('enr', `${day}:${story.slug}:text`)}, ${itemId}, 'article_text',
              ${inputHash('v1', story.url)}, 'v1', 'readability', 'done', ${JSON.stringify(textOutput)}::jsonb, null,
              ${pubTs}::timestamptz, ${pubTs}::timestamptz
            )
          `.execute(db);
        }

        const validatedSummary = articleSummarySchema.parse({
          summary: story.summary,
          key_points: story.keyPoints ?? [],
          one_line: story.oneLine ?? '',
        });
        const summaryModel = story.digestIssueId ? NEWSLETTER_BLURB : DEMO_CHAT_MODEL;
        await sql`
          insert into enrichment (id, item_id, kind, input_hash, prompt_version, model, status, output, error, created_at, updated_at)
          values (
            ${demoUuid('enr', `${day}:${story.slug}:summary`)}, ${itemId}, 'article_summary',
            ${inputHash('v3', `${story.title}\n${story.summary}`)}, 'v3', ${summaryModel}, 'done',
            ${JSON.stringify(validatedSummary)}::jsonb, null,
            ${pubTs}::timestamptz, ${pubTs}::timestamptz
          )
        `.execute(db);
      }

      if (story.discussion) {
        const parsedDisc = discussionSummarySchema.parse(story.discussion);
        const verified = filterQuotes(verifyQuotes(parsedDisc.quotes, includedComments));
        if (parsedDisc.quotes.length > 0 && verified.length !== parsedDisc.quotes.length) {
          throw new Error(`Demo quote verification failed for ${story.slug}: ${verified.length}/${parsedDisc.quotes.length} passed`);
        }
        const discOutput = {
          narrative: parsedDisc.narrative,
          themes: parsedDisc.themes,
          pushback: parsedDisc.pushback,
          corrections: parsedDisc.corrections,
          quotes: verified,
          attempts: 1,
        };
        await sql`
          insert into enrichment (id, item_id, kind, input_hash, prompt_version, model, status, output, error, created_at, updated_at)
          values (
            ${demoUuid('enr', `${day}:${story.slug}:disc`)}, ${itemId}, 'discussion_summary',
            ${inputHash('v3', `disc:${day}:${story.slug}`)}, 'v3', ${DEMO_CHAT_MODEL}, 'done',
            ${JSON.stringify(discOutput)}::jsonb, null,
            ${pubTs}::timestamptz, ${pubTs}::timestamptz
          )
        `.execute(db);

        // Cache shared HN discussion theme embeddings so buildEditionForWorkspace never calls the embedding model.
        if (isHn) {
          for (const theme of parsedDisc.themes) {
            const norm = normalizeTheme(theme);
            if (norm && !sharedThemes.has(norm)) {
              sharedThemes.set(norm, {
                text: theme,
                vec: topicVector(story.topic, `theme:${norm}`, { topicWeight: 0.85 }),
              });
            }
          }
        }
      }

      // Story document embedding (even for no-summary stories, title provides embedding input).
      const embInput = storyEmbeddingInput(story.title, story.oneLine ?? '', story.summary ?? '');
      await sql`
        insert into enrichment (id, item_id, kind, input_hash, prompt_version, model, status, output, error, created_at, updated_at)
        values (
          ${demoUuid('enr', `${day}:${story.slug}:emb`)}, ${itemId}, ${EMBEDDING_KIND},
          ${inputHash('v1', embInput)}, 'v1', ${DEMO_EMBEDDING_MODEL}, 'done',
          ${JSON.stringify({ embedding: vec })}::jsonb, null,
          ${pubTs}::timestamptz, ${pubTs}::timestamptz
        )
      `.execute(db);
    }

    // Seed social posts + appearances + embeddings + social_digest for this day.
    const postItemIds = new Map<string, string>();
    const digestPosts: SocialDigest['posts'] = {};
    const postVecs = new Map<string, number[]>();

    for (let i = 0; i < plan.socialPosts.length; i++) {
      const post = plan.socialPosts[i]!;
      const feed = socialFeedMap.get(post.feedKey)!;
      const postItemId = demoUuid('social-item', `${day}:${post.id}`);
      postItemIds.set(post.id, postItemId);
      const postTs = isoAt(day, 10 + (i % 10), 15);
      const vec = socialTopicVector(post.topic, `${day}:${post.id}`);
      postVecs.set(post.id, vec);

      await sql`
        insert into item (
          id, source_id, source_platform, source_item_id, type, url, content_text,
          actor, published_at, fetched_at, engagement, provenance, raw, owner_workspace_id, created_at, updated_at
        ) values (
          ${postItemId}, ${feed.sourceId}, ${post.network}, ${post.id}, 'post', ${post.url}, ${post.text},
          ${JSON.stringify({ handle: post.handle, name: post.name })}::jsonb,
          ${postTs}::timestamptz, ${postTs}::timestamptz,
          ${JSON.stringify({ likes: post.engagement })}::jsonb,
          ${JSON.stringify({ network: post.network, feed: feed.title })}::jsonb,
          ${JSON.stringify({ social: { visibility: post.quotable ? 'public' : 'private', sensitive: Boolean(post.sensitive) } })}::jsonb,
          ${readerAcc.workspaceId}, ${postTs}::timestamptz, ${postTs}::timestamptz
        )
      `.execute(db);

      await sql`
        insert into item_appearance (id, workspace_id, item_id, social_feed_id, appearance_key, seen_at, first_seen_at, position)
        values (
          ${demoUuid('appearance', `${day}:${post.id}`)},
          ${readerAcc.workspaceId}, ${postItemId}, ${feed.id}, ${`${feed.id}:${post.id}`},
          ${postTs}::timestamptz, ${postTs}::timestamptz, ${i}
        )
      `.execute(db);

      await sql`
        insert into enrichment (id, item_id, kind, input_hash, prompt_version, model, status, output, error, created_at, updated_at)
        values (
          ${demoUuid('enr', `social:${day}:${post.id}:emb`)}, ${postItemId}, ${EMBEDDING_KIND},
          ${inputHash('v1', post.text)}, 'v1', ${DEMO_EMBEDDING_MODEL}, 'done',
          ${JSON.stringify({ embedding: vec })}::jsonb, null,
          ${postTs}::timestamptz, ${postTs}::timestamptz
        )
      `.execute(db);

      digestPosts[postItemId] = {
        id: postItemId,
        network: post.network,
        handle: post.handle,
        name: post.name,
        url: post.quotable ? post.url : null,
        text: post.quotable ? post.text : null,
        quotable: post.quotable,
        sensitive: Boolean(post.sensitive),
        engagement: post.engagement,
        weight: feed.weight,
        feeds: [feed.id],
      };
    }

    // Build digest stories (reactions + matched posts).
    const digestStories: SocialDigest['stories'] = [];
    for (const reactSpec of plan.reactions) {
      const targetId = itemIdBySlug.get(reactSpec.storySlug);
      const targetStory = storyBySlug.get(reactSpec.storySlug)?.story;
      if (!targetId || !targetStory) continue;
      const matched = plan.socialPosts.filter((p) => p.storySlug === reactSpec.storySlug);
      const authorWeights = new Map<string, number>();
      for (const p of matched) {
        const w = socialFeedMap.get(p.feedKey)!.weight;
        const ak = `${p.network}:${p.handle}`;
        authorWeights.set(ak, Math.max(authorWeights.get(ak) ?? 0, w));
      }
      const key = canonicalUrl(targetStory.url) ?? `item:${targetId}`;
      digestStories.push({
        key,
        itemIds: [targetId],
        title: targetStory.title,
        matches: matched.map((p) => ({
          post: postItemIds.get(p.id)!,
          method: p.matchMethod ?? 'link',
          score: p.matchMethod === 'link' ? 1 : 0.78,
        })),
        authors: authorWeights.size,
        attention: [...authorWeights.values()].reduce((a, b) => a + b, 0),
        networks: [...new Set(matched.map((p) => p.network))].sort(),
        reactions: reactSpec.reactions.map((r) => {
          const netPosts = matched.filter((p) => p.network === r.network);
          return {
            network: r.network,
            gist: r.gist,
            stance: r.stance,
            posts: netPosts.length,
            authors: new Set(netPosts.map((p) => p.handle)).size,
            quotes: r.quotePostIds.flatMap((pid) => {
              const p = plan.socialPosts.find((x) => x.id === pid);
              const dbId = postItemIds.get(pid);
              if (!p || !dbId || !p.quotable) return [];
              return [{ postId: dbId, handle: p.handle, url: p.url, text: p.text }];
            }),
          };
        }),
        reactionTrace: { input: `Demo reactions for ${targetStory.title}`, output: reactSpec.reactions.map((r) => ({ network: r.network, stance: r.stance })), rejected: {} },
      });
    }

    // Build digest clusters & topics.
    const digestClusters: SocialDigest['clusters'] = [];
    const digestTopics: SocialDigest['topics'] = [];
    for (let tIdx = 0; tIdx < plan.socialTopics.length; tIdx++) {
      const tSpec = plan.socialTopics[tIdx]!;
      const members = plan.socialPosts.filter((p) => p.clusterKey === tSpec.key);
      const memberIds = members.map((p) => postItemIds.get(p.id)!);
      const networks = [...new Set(members.map((p) => p.network))].sort();
      const authors = new Set(members.map((p) => `${p.network}:${p.handle}`)).size;
      const engagement = members.reduce((sum, p) => sum + p.engagement, 0);
      const centroid = meanVector(members.map((p) => postVecs.get(p.id)!));

      digestClusters.push({
        id: tSpec.key,
        members: memberIds,
        authors,
        networks,
        engagement,
      });
      digestTopics.push({
        id: tSpec.key,
        title: tSpec.title,
        summary: tSpec.summary,
        networks,
        counts: { posts: members.length, authors, networks: networks.length },
        links: tSpec.linkPostIds.flatMap((pid) => {
          const p = plan.socialPosts.find((x) => x.id === pid);
          const dbId = postItemIds.get(pid);
          if (!p || !dbId || !p.quotable) return [];
          return [{ postId: dbId, handle: p.handle, url: p.url, text: p.text }];
        }),
        score: Number((3.4 - tIdx * 0.45).toFixed(2)),
        reasons: [`${authors} people you follow`, `${members.length} posts`],
        centroid,
        trace: { input: `Cluster ${tSpec.key} (${members.length} posts)`, output: { title: tSpec.title }, rejected: {} },
      });
    }

    const activeFeedCounts = new Map<string, number>();
    for (const p of plan.socialPosts) activeFeedCounts.set(p.feedKey, (activeFeedCounts.get(p.feedKey) ?? 0) + 1);

    const settings = await loadEditionSettings(db, readerAcc.workspaceId);
    const digest: SocialDigest = {
      version: 1,
      day,
      timezone: 'UTC',
      builtAt: isoAt(day, 22, 30),
      embeddingModel: DEMO_EMBEDDING_MODEL,
      settings: settings.social,
      counts: {
        posts: plan.socialPosts.length,
        eligible: plan.socialPosts.length,
        matched: plan.socialPosts.filter((p) => Boolean(p.storySlug)).length,
        clustered: plan.socialPosts.filter((p) => Boolean(p.clusterKey)).length,
        clusters: digestClusters.length,
        topics: digestTopics.length,
        judged: 0,
      },
      feeds: socialFeeds
        .filter((f) => activeFeedCounts.has(f.key))
        .map((f) => ({ id: f.id, title: f.title, kind: f.kind, network: f.network, posts: activeFeedCounts.get(f.key)!, weight: f.weight })),
      posts: digestPosts,
      stories: digestStories,
      clusters: digestClusters,
      topics: digestTopics,
      leads: digestStories.map((s) => s.key),
      summary: {
        text: plan.openingSummary,
        fallback: false,
        sentences: plan.openingSummary
          .split(/(?<=[.!?])\s+/)
          .filter(Boolean)
          .map((text) => ({ ok: true as const, text })),
        trace: { input: 'Demo opening summary from digest', output: plan.openingSummary, rejected: {} },
      },
      judged: [],
      judgeCache: {},
      usage: { calls: 0, inputTokens: 0, outputTokens: 0, byFeature: {} },
      errors: [],
    };

    await sql`
      insert into social_digest (id, workspace_id, day, status, digest, message, created_at, updated_at)
      values (
        ${demoUuid('social-digest', day)},
        ${readerAcc.workspaceId},
        ${day},
        'done',
        ${JSON.stringify(digest)}::jsonb,
        'Done.',
        ${isoAt(day, 22, 30)}::timestamptz,
        ${isoAt(day, 22, 30)}::timestamptz
      )
    `.execute(db);
  };

  for (let i = 0; i < plans.length; i++) {
    await seedDayContent(plans[i]!, days[i]!);
  }

  // 6. Seed shared theme_embedding cache (all HN themes + explicit liked/disliked themes).
  for (const extraTheme of [
    { text: 'Right-to-repair firmware', topic: 'hardware-repair' as const },
    { text: 'Smart appliance subscriptions', topic: 'gadget-hype' as const },
  ]) {
    const norm = normalizeTheme(extraTheme.text);
    if (!sharedThemes.has(norm)) {
      sharedThemes.set(norm, { text: extraTheme.text, vec: topicBasis(extraTheme.topic) });
    }
  }
  for (const [norm, { text, vec }] of sharedThemes) {
    await sql`
      insert into theme_embedding (id, theme_text, theme_norm, model, input_hash, embedding, query_embedding, query_template, created_at, updated_at)
      values (
        ${demoUuid('theme-emb', norm)},
        ${text}, ${norm}, ${DEMO_EMBEDDING_MODEL}, ${inputHash('v1', norm)},
        ${realArray(vec)}::real[], ${realArray(vec)}::real[], '',
        ${baseTs}::timestamptz, ${baseTs}::timestamptz
      )
      on conflict (theme_norm) do update set
        model = excluded.model, embedding = excluded.embedding, query_embedding = excluded.query_embedding, query_template = excluded.query_template
    `.execute(db);
  }

  // 7. Seed reader's taste: accepted interests, retired interest, pending proposals, votes, muted topic, text mute.
  const interestTransitId = demoUuid('interest', 'transit-rail');
  const interestOsId = demoUuid('interest', 'compilers-os');
  const interestGadgetLessId = demoUuid('interest', 'gadget-hype-less');
  const interestRetiredId = demoUuid('interest', 'orbital-retired');

  const interests = [
    {
      id: interestTransitId,
      text: 'Regional commuter rail and ferry electrification',
      note: 'Electric ferries, level boarding, and transit signal priority.',
      direction: 'more',
      weight: 2.0,
      origin: 'clicks',
      status: 'accepted',
      vec: topicBasis('transit-rail'),
      examples: [
        { title: 'All-electric passenger catamarans complete first icy-fjord operating month', private: false },
        { title: 'Level-boarding platform humps speed commuter-train dwell times by 22 seconds', private: false },
      ],
    },
    {
      id: interestOsId,
      text: 'Open-source storage engines and local-first tools',
      note: 'Single-node SQL, crash safety, and reproducible builds.',
      direction: 'more',
      weight: 1.8,
      origin: 'manual',
      status: 'accepted',
      vec: topicBasis('compilers-os'),
      examples: [],
    },
    {
      id: interestGadgetLessId,
      text: 'Subscription smart-home gadgets and celebrity hardware launches',
      note: 'Skip cloud-locked appliances and monthly hardware clubs.',
      direction: 'less',
      weight: 2.5,
      origin: 'clicks',
      status: 'accepted',
      vec: topicBasis('gadget-hype'),
      examples: [
        { title: 'LuxeToast Pro unveils a $499 Wi-Fi toaster with a monthly crumb-alert subscription', private: false },
      ],
    },
    {
      id: interestRetiredId,
      text: 'Orbital debris tracking',
      note: 'Followed during a summer project.',
      direction: 'more',
      weight: 1.2,
      origin: 'manual',
      status: 'retired',
      vec: topicBasis('astronomy-optics'),
      examples: [],
    },
  ] as const;

  const wsThemeModelKey = JSON.stringify([DEMO_MODEL_BASE_URL, DEMO_EMBEDDING_MODEL, 'v1', '']);
  for (const intr of interests) {
    await sql`
      insert into interest (id, workspace_id, user_id, text, note, direction, weight, examples, origin, status, revision, created_at, updated_at)
      values (
        ${intr.id}, ${readerAcc.workspaceId}, ${readerAcc.userId}, ${intr.text}, ${intr.note},
        ${intr.direction}, ${intr.weight}, ${JSON.stringify(intr.examples)}::jsonb, ${intr.origin}, ${intr.status}, 1,
        ${isoAt(days[1]!, 10, 0)}::timestamptz, ${isoAt(days[3]!, 16, 0)}::timestamptz
      )
    `.execute(db);
    await sql`
      insert into workspace_theme_embedding (workspace_id, theme_norm, model, query_embedding, created_at)
      values (${readerAcc.workspaceId}, ${normalizeTheme(intr.text)}, ${wsThemeModelKey}, ${realArray(intr.vec)}::real[], ${baseTs}::timestamptz)
      on conflict do nothing
    `.execute(db);
  }

  // Pending interest proposals (new, support, and conflict) + completed interest_job.
  const proposalNewId = demoUuid('proposal', 'tool-libraries');
  const proposalSupportId = demoUuid('proposal', 'transit-more');
  const proposalConflictId = demoUuid('proposal', 'smart-meters');
  await sql`
    insert into interest_proposal (
      id, workspace_id, user_id, text, note, direction, weight, kind, status, support, centroid,
      flags, target_id, target_revision, prompt_version, created_at, updated_at
    ) values
      (
        ${proposalNewId}, ${readerAcc.workspaceId}, ${readerAcc.userId},
        'Municipal repair cafés and public tool libraries',
        'Community lending kits, thermal cameras, and neighborhood fix-it nights.',
        'more', 1.7, 'new', 'proposed',
        ${JSON.stringify([
          { id: demoUuid('pclick', '1'), title: 'Branch libraries extend evening hours and add quiet repair tables', direction: 'more', createdAt: isoAt(days[1]!, 9, 0), origin: 'edition', private: false },
          { id: demoUuid('pclick', '2'), title: 'Our neighborhood tool library’s most borrowed items of 2026', direction: 'more', createdAt: isoAt(days[2]!, 8, 30), origin: 'left_out', private: true },
          { id: demoUuid('pclick', '3'), title: 'Offline-first OPAC catalog software built for volunteer neighborhood libraries', direction: 'more', createdAt: isoAt(days[3]!, 10, 15), origin: 'edition', private: false },
        ])}::jsonb,
        ${realArray(topicBasis('public-libraries'))}::real[],
        ${['includes clicks from left out']}::text[],
        null, null, 'interest-wording-v1',
        ${isoAt(days[3]!, 19, 0)}::timestamptz, ${isoAt(days[3]!, 19, 0)}::timestamptz
      ),
      (
        ${proposalSupportId}, ${readerAcc.workspaceId}, ${readerAcc.userId},
        'Regional commuter rail and ferry electrification',
        'Three more recent clicks reinforce this interest.',
        'more', 2.3, 'support', 'proposed',
        ${JSON.stringify([
          { id: demoUuid('pclick', '4'), title: 'Signal priority cuts crosstown bus bunching by 31% on the Elm Street corridor', direction: 'more', createdAt: isoAt(days[2]!, 11, 0), origin: 'edition', private: false },
          { id: demoUuid('pclick', '5'), title: 'Overhead pantograph bus depot charges 80 coaches overnight', direction: 'more', createdAt: isoAt(days[3]!, 12, 20), origin: 'edition', private: false },
          { id: demoUuid('pclick', '6'), title: 'Regional rail compact mandates open real-time departure feeds', direction: 'more', createdAt: isoAt(days[1]!, 18, 0), origin: 'edition', private: false },
        ])}::jsonb,
        ${realArray(topicBasis('transit-rail'))}::real[],
        ${[]}::text[],
        ${interestTransitId}, 1, 'interest-wording-v1',
        ${isoAt(days[3]!, 19, 0)}::timestamptz, ${isoAt(days[3]!, 19, 0)}::timestamptz
      ),
      (
        ${proposalConflictId}, ${readerAcc.workspaceId}, ${readerAcc.userId},
        'Cloud-only appliance portals',
        'Disliked alongside connected-device subscriptions.',
        'less', 1.4, 'conflict', 'proposed',
        ${JSON.stringify([
          { id: demoUuid('pclick', '7'), title: 'Hands-on with the $799 smart mirror that streams curated posture reminders', direction: 'less', createdAt: isoAt(days[2]!, 16, 40), origin: 'left_out', private: false },
          { id: demoUuid('pclick', '8'), title: 'Smart-home doorbell brands push new AI porch-commentary subscriptions', direction: 'less', createdAt: isoAt(days[3]!, 14, 10), origin: 'edition', private: true },
        ])}::jsonb,
        ${realArray(topicBasis('gadget-hype'))}::real[],
        ${['conflicts with an existing interest']}::text[],
        ${interestGadgetLessId}, 1, 'interest-wording-v1',
        ${isoAt(days[3]!, 19, 0)}::timestamptz, ${isoAt(days[3]!, 19, 0)}::timestamptz
      )
  `.execute(db);
  await sql`
    insert into interest_job (id, workspace_id, user_id, status, message, created_at, finished_at)
    values (
      ${demoUuid('ijob', 'reader')}, ${readerAcc.workspaceId}, ${readerAcc.userId},
      'done', '3 proposals ready for review.', ${isoAt(days[3]!, 18, 55)}::timestamptz, ${isoAt(days[3]!, 19, 0)}::timestamptz
    )
  `.execute(db);

  // Story likes/lesses, theme votes, topic vote, muted topic, and text mute.
  const likedStorySlug = 'd0-hn-heat-network';
  const likedStory2Slug = 'd1-hn-git-packs';
  const lessStorySlug = 'd1-bg-9'; // LuxeToast Pro gadget-hype story on day 1
  for (const slug of [likedStorySlug, likedStory2Slug, lessStorySlug]) {
    const info = storyBySlug.get(slug)!;
    const itemId = itemIdBySlug.get(slug)!;
    const docText = storyEmbeddingInput(info.story.title, info.story.oneLine ?? '', info.story.summary ?? '');
    await sql`
      insert into enrichment (id, item_id, kind, input_hash, prompt_version, model, status, output, error, created_at, updated_at)
      values (
        ${demoUuid('enr-q', slug)}, ${itemId}, ${EMBEDDING_QUERY_KIND},
        ${inputHash('v1', docText)}, 'v1', ${DEMO_EMBEDDING_MODEL}, 'done',
        ${JSON.stringify({ embedding: info.vec })}::jsonb, null,
        ${isoAt(info.day, 20, 0)}::timestamptz, ${isoAt(info.day, 20, 0)}::timestamptz
      )
    `.execute(db);
  }

  await sql`
    insert into preference_event (id, workspace_id, user_id, kind, item_id, theme_text, topic_embedding, embedding_model, origin, created_at)
    values
      (${demoUuid('pref', 'like-story-1')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'like_story', ${itemIdBySlug.get(likedStorySlug)!}, null, null, null, 'edition', ${isoAt(days[0]!, 21, 0)}::timestamptz),
      (${demoUuid('pref', 'like-story-2')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'like_story', ${itemIdBySlug.get(likedStory2Slug)!}, null, null, null, 'left_out', ${isoAt(days[1]!, 21, 10)}::timestamptz),
      (${demoUuid('pref', 'less-story-1')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'less_story', ${itemIdBySlug.get(lessStorySlug)!}, null, null, null, 'edition', ${isoAt(days[1]!, 21, 15)}::timestamptz),
      (${demoUuid('pref', 'like-theme-1')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'like_theme', null, 'Right-to-repair firmware', null, null, 'edition', ${isoAt(days[2]!, 10, 0)}::timestamptz),
      (${demoUuid('pref', 'less-theme-1')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'less_theme', null, 'Smart appliance subscriptions', null, null, 'edition', ${isoAt(days[2]!, 10, 5)}::timestamptz),
      (${demoUuid('pref', 'like-topic-1')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'like_topic', null, 'Open-firmware home heating controls', ${realArray(topicBasis('grid-storage'))}::real[], ${DEMO_EMBEDDING_MODEL}, 'edition', ${isoAt(days[0]!, 21, 30)}::timestamptz),
      (${demoUuid('pref', 'mute-topic-1')}, ${readerAcc.workspaceId}, ${readerAcc.userId}, 'mute_topic', null, 'Speculative token governance', ${realArray(topicBasis('crypto-hype'))}::real[], ${DEMO_EMBEDDING_MODEL}, 'edition', ${isoAt(days[2]!, 12, 0)}::timestamptz)
  `.execute(db);

  // Text mute (imported mute style) + its workspace_theme_embedding entry.
  const textMuteText = 'Cryptocurrency token launches';
  await sql`
    insert into text_mute (id, workspace_id, text, created_at)
    values (${demoUuid('text-mute', 'crypto')}, ${readerAcc.workspaceId}, ${textMuteText}, ${isoAt(days[2]!, 12, 5)}::timestamptz)
  `.execute(db);
  await sql`
    insert into workspace_theme_embedding (workspace_id, theme_norm, model, query_embedding, created_at)
    values (${readerAcc.workspaceId}, ${normalizeTheme(textMuteText)}, ${wsThemeModelKey}, ${realArray(topicBasis('crypto-hype'))}::real[], ${baseTs}::timestamptz)
    on conflict do nothing
  `.execute(db);

  // 8. Pre-seed story_pair_answer for any uncertain-band pairs, then build all 5 editions with the REAL build code!
  const editions: DemoSeedResult['editions'] = [];
  const readerSettingsLoaded = await loadEditionSettings(db, readerAcc.workspaceId);

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i]!;
    const day = days[i]!;

    // Compute exact grouping candidates and cache answers for any band pairs so zero model calls occur.
    const listingId = await loadListingId(db, day);
    const hn = listingId ? await loadStories(db, listingId, readerAcc.workspaceId) : [];
    const window = await loadWindowItems(db, readerAcc.workspaceId, day, readerSettingsLoaded.timezone);
    const stories = [
      ...hn,
      ...window.map((w) => ({
        ...w,
        source_title: w.source_title,
        section: w.source_platform === 'reddit' ? 'Reddit' : w.source_platform === 'email' ? 'Newsletters' : w.folder || 'Feeds',
        is_hn: false,
        is_reddit: w.source_platform === 'reddit',
        rank: 0,
      })),
    ];
    const byItem = await loadEnrichments(db, stories.map((s) => s.id), DEMO_EMBEDDING_MODEL);
    const candidates = stories.map((s) => dayCandidate(s, byItem.get(s.id)));

    const explicitAnswers = new Map<string, boolean>();
    for (const jp of plan.judgedPairs) {
      const idA = itemIdBySlug.get(jp.slugA);
      const idB = itemIdBySlug.get(jp.slugB);
      if (idA && idB) explicitAnswers.set(pairKey(idA, idB), jp.answer);
    }
    const simulated = await groupStories(candidates, readerSettingsLoaded.grouping, {
      cache: new Map(),
      judge: async (a, b) => explicitAnswers.get(pairKey(a.id, b.id)) ?? false,
    });
    for (const q of simulated.questions) {
      if (q.answer === null) continue;
      await sql`
        insert into story_pair_answer (workspace_id, item_a, item_b, prompt_version, answer, similarity, model, created_at, updated_at)
        values (
          ${readerAcc.workspaceId}, ${q.a}, ${q.b}, ${SAME_STORY_PROMPT}, ${q.answer}, ${q.similarity},
          ${DEMO_CHAT_MODEL}, ${isoAt(day, 22, 40)}::timestamptz, ${isoAt(day, 22, 40)}::timestamptz
        )
        on conflict (workspace_id, item_a, item_b, prompt_version) do update set
          answer = excluded.answer, similarity = excluded.similarity, model = excluded.model, updated_at = excluded.updated_at
      `.execute(db);
    }

    const built = await buildEditionForWorkspace(db, readerAcc.workspaceId, day, {
      waitMs: 0,
      linkSecret: opts.linkSecret,
      publicBaseUrl: opts.publicBaseUrl,
      enrichConfig,
    });
    if (!built || !built.editionId) {
      throw new Error(`Demo edition build returned null for ${day}`);
    }
    // Pin deterministic edition updated_at and grouping timing so the trace stays fixed to `--today`.
    await sql`
      update edition set created_at = ${isoAt(day, 22, 45)}::timestamptz, updated_at = ${isoAt(day, 22, 45)}::timestamptz,
        trace = jsonb_set(trace, '{grouping,stats,ms}', '0'::jsonb)
      where id = ${built.editionId}
    `.execute(db);

    editions.push({
      day,
      editionId: built.editionId,
      storyCount: built.storyCount,
      wordCount: built.wordCount,
      leads: built.leadIds.length,
    });
  }

  // 9. Pipeline runs for Today states: done (reader), running (running@demo.example), failed (failed@demo.example).
  const doneRunId = demoUuid('run', `reader:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at, finished_at)
    values (
      ${doneRunId}, ${readerAcc.workspaceId}, ${readerAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'done', ${isoAt(today, 22, 10)}::timestamptz, ${isoAt(today, 22, 10)}::timestamptz, ${isoAt(today, 22, 45)}::timestamptz
    )
  `.execute(db);
  const doneSteps: Array<[string, number, string, Record<string, number>]> = [
    ['hn', 0, 'Fetched Hacker News front page.', { fetched: 18, stored: 18 }],
    ['feeds', 1, '10 feeds polled.', { fetched: 36, new: 36 }],
    ['social', 2, '5 enabled feeds fetched across Bluesky and Mastodon.', { posts: 25, stored: 25 }],
    ['newsletters', 3, '6 messages imported (1 link digest split into 5 entries).', { fetched: 6, stored: 10 }],
    ['enrich', 4, 'Enriched stories; 3 paywalled articles skipped.', { enriched: 71, total: 74, failed: 3 }],
    ['signals', 5, 'Matched 12 posts to stories and grouped 4 social topics.', { posts: 25, matched: 12, topics: 4 }],
    ['build', 6, 'Edition built.', { stories: editions.at(-1)!.storyCount }],
  ];
  for (const [name, position, message, counts] of doneSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (${doneRunId}, ${readerAcc.workspaceId}, ${name}, ${position}, 'done', ${JSON.stringify(counts)}::jsonb, ${message}, ${isoAt(today, 22, 10 + position * 4)}::timestamptz, ${isoAt(today, 22, 14 + position * 4)}::timestamptz)
    `.execute(db);
  }

  // Partial success state (partial@demo.example): finished edition + 1 timed-out feed warning.
  const latestReaderEditionId = editions.at(-1)!.editionId;
  await sql`
    insert into edition (id, workspace_id, kind, period, title, html, trace, data, created_at, updated_at)
    select ${demoUuid('edition', `partial:${today}`)}, ${partialAcc.workspaceId}, kind, period, title, html, trace, data, created_at, updated_at
    from edition where id = ${latestReaderEditionId}
  `.execute(db);
  const partialRunId = demoUuid('run', `partial:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at, finished_at)
    values (
      ${partialRunId}, ${partialAcc.workspaceId}, ${partialAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'done', ${isoAt(today, 22, 10)}::timestamptz, ${isoAt(today, 22, 10)}::timestamptz, ${isoAt(today, 22, 45)}::timestamptz
    )
  `.execute(db);
  const partialSteps: Array<[string, number, string, Record<string, number>]> = [
    ['hn', 0, 'Fetched Hacker News front page.', { fetched: 18, stored: 18 }],
    ['feeds', 1, '9 feeds polled; 1 feed timed out (Boreal Observatory Journal).', { fetched: 36, new: 36, failed: 1 }],
    ['social', 2, '5 enabled feeds fetched across Bluesky and Mastodon.', { posts: 25, stored: 25 }],
    ['newsletters', 3, '6 messages imported (1 link digest split into 5 entries).', { fetched: 6, stored: 10 }],
    ['enrich', 4, 'Enriched stories; 3 paywalled articles skipped.', { enriched: 71, total: 74, failed: 3 }],
    ['signals', 5, 'Matched 12 posts to stories and grouped 4 social topics.', { posts: 25, matched: 12, topics: 4 }],
    ['build', 6, 'Edition built.', { stories: editions.at(-1)!.storyCount }],
  ];
  for (const [name, position, message, counts] of partialSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (${partialRunId}, ${partialAcc.workspaceId}, ${name}, ${position}, 'done', ${JSON.stringify(counts)}::jsonb, ${message}, ${isoAt(today, 22, 10 + position * 4)}::timestamptz, ${isoAt(today, 22, 14 + position * 4)}::timestamptz)
    `.execute(db);
  }

  // Running state (running@demo.example).
  const runningRunId = demoUuid('run', `running:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at)
    values (
      ${runningRunId}, ${runningAcc.workspaceId}, ${runningAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'running', ${isoAt(today, 22, 20)}::timestamptz, ${isoAt(today, 22, 20)}::timestamptz
    )
  `.execute(db);
  const runningSteps: Array<[string, number, string, string, Record<string, number>]> = [
    ['hn', 0, 'done', 'Fetched Hacker News front page.', { fetched: 18, stored: 18 }],
    ['feeds', 1, 'done', '1 feed polled.', { fetched: 8, new: 8 }],
    ['social', 2, 'skipped', 'No connected social accounts.', {}],
    ['newsletters', 3, 'skipped', 'No mailbox connected.', {}],
    ['enrich', 4, 'running', 'Summarizing articles and discussions (14 of 26).', { enriched: 14, total: 26 }],
    ['signals', 5, 'queued', 'Waiting.', {}],
    ['build', 6, 'queued', 'Waiting.', {}],
  ];
  for (const [name, position, status, message, counts] of runningSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (
        ${runningRunId}, ${runningAcc.workspaceId}, ${name}, ${position}, ${status},
        ${JSON.stringify(counts)}::jsonb, ${message},
        ${status === 'queued' ? null : isoAt(today, 22, 20 + position)}::timestamptz,
        ${status === 'done' || status === 'skipped' ? isoAt(today, 22, 21 + position) : null}::timestamptz
      )
    `.execute(db);
  }

  // Hosted onboarding: first edition building (hosted-building@demo.example).
  const hostedBuildingRunId = demoUuid('run', `hosted-building:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at)
    values (
      ${hostedBuildingRunId}, ${hostedBuildingAcc.workspaceId}, ${hostedBuildingAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'running', ${isoAt(today, 22, 20)}::timestamptz, ${isoAt(today, 22, 20)}::timestamptz
    )
  `.execute(db);
  for (const [name, position, status, message, counts] of runningSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (
        ${hostedBuildingRunId}, ${hostedBuildingAcc.workspaceId}, ${name}, ${position}, ${status},
        ${JSON.stringify(counts)}::jsonb, ${message},
        ${status === 'queued' ? null : isoAt(today, 22, 20 + position)}::timestamptz,
        ${status === 'done' || status === 'skipped' ? isoAt(today, 22, 21 + position) : null}::timestamptz
      )
    `.execute(db);
  }

  // Hosted onboarding: empty first build from one quiet source (hosted-empty@demo.example).
  const hostedEmptyRunId = demoUuid('run', `hosted-empty:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, origin, status, created_at, started_at, finished_at)
    values (
      ${hostedEmptyRunId}, ${hostedEmptyAcc.workspaceId}, ${hostedEmptyAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[], 'manual',
      'done', ${isoAt(today, 21, 50)}::timestamptz, ${isoAt(today, 21, 50)}::timestamptz, ${isoAt(today, 21, 55)}::timestamptz
    )
  `.execute(db);
  const hostedEmptySteps: Array<[string, number, string, string, Record<string, number>]> = [
    ['hn', 0, 'done', 'Fetched Hacker News front page.', { fetched: 0, stored: 0 }],
    ['feeds', 1, 'skipped', 'No feeds are due.', {}],
    ['social', 2, 'skipped', 'No connected social accounts.', {}],
    ['newsletters', 3, 'skipped', 'No mailbox connected.', {}],
    ['enrich', 4, 'done', 'Enrichment complete.', { enriched: 0, total: 0, failed: 0 }],
    ['signals', 5, 'skipped', 'No social posts to match.', {}],
    ['build', 6, 'skipped', 'No stories are available for this day.', { stories: 0 }],
  ];
  for (const [name, position, status, message, counts] of hostedEmptySteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (
        ${hostedEmptyRunId}, ${hostedEmptyAcc.workspaceId}, ${name}, ${position}, ${status},
        ${JSON.stringify(counts)}::jsonb, ${message},
        ${isoAt(today, 21, 50 + position)}::timestamptz, ${isoAt(today, 21, 51 + position)}::timestamptz
      )
    `.execute(db);
  }

  // Failed state (failed@demo.example).
  const failedRunId = demoUuid('run', `failed:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at, finished_at)
    values (
      ${failedRunId}, ${failedAcc.workspaceId}, ${failedAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'failed', ${isoAt(today, 21, 30)}::timestamptz, ${isoAt(today, 21, 30)}::timestamptz, ${isoAt(today, 21, 36)}::timestamptz
    )
  `.execute(db);
  const failedSteps: Array<[string, number, string, string, Record<string, number>]> = [
    ['hn', 0, 'done', 'Fetched Hacker News front page.', { fetched: 18, stored: 18 }],
    ['feeds', 1, 'done', '1 feed polled.', { fetched: 8, new: 8 }],
    ['social', 2, 'skipped', 'No connected social accounts.', {}],
    ['newsletters', 3, 'skipped', 'No mailbox connected.', {}],
    ['enrich', 4, 'failed', 'The language model endpoint did not answer. Check Settings → Models and try again.', { enriched: 0, failed: 26, total: 26 }],
    ['signals', 5, 'skipped', 'Skipped because the run could not continue.', {}],
    ['build', 6, 'skipped', 'Skipped because the run could not continue.', {}],
  ];
  for (const [name, position, status, message, counts] of failedSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (
        ${failedRunId}, ${failedAcc.workspaceId}, ${name}, ${position}, ${status},
        ${JSON.stringify(counts)}::jsonb, ${message},
        ${isoAt(today, 21, 30 + position)}::timestamptz, ${isoAt(today, 21, 31 + position)}::timestamptz
      )
    `.execute(db);
  }

  // Earlier edition (yesterday, days[3]) for running and failed states so Today shows the earlier edition underneath.
  const prevReaderEditionId = editions[3]!.editionId;
  await sql`
    insert into edition (id, workspace_id, kind, period, title, html, trace, data, created_at, updated_at)
    select ${demoUuid('edition', `running:${days[3]!}`)}, ${runningAcc.workspaceId}, kind, period, title, html, trace, data, created_at, updated_at
    from edition where id = ${prevReaderEditionId}
  `.execute(db);
  await sql`
    insert into edition (id, workspace_id, kind, period, title, html, trace, data, created_at, updated_at)
    select ${demoUuid('edition', `failed:${days[3]!}`)}, ${failedAcc.workspaceId}, kind, period, title, html, trace, data, created_at, updated_at
    from edition where id = ${prevReaderEditionId}
  `.execute(db);

  // Failed as an instance admin (admin@demo.example).
  const adminFailedRunId = demoUuid('run', `admin-failed:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at, finished_at)
    values (
      ${adminFailedRunId}, ${adminAcc.workspaceId}, ${adminAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'failed', ${isoAt(today, 21, 30)}::timestamptz, ${isoAt(today, 21, 30)}::timestamptz, ${isoAt(today, 21, 36)}::timestamptz
    )
  `.execute(db);
  for (const [name, position, status, message, counts] of failedSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (
        ${adminFailedRunId}, ${adminAcc.workspaceId}, ${name}, ${position}, ${status},
        ${JSON.stringify(counts)}::jsonb, ${message},
        ${isoAt(today, 21, 30 + position)}::timestamptz, ${isoAt(today, 21, 31 + position)}::timestamptz
      )
    `.execute(db);
  }

  // Stopped (cancelled) run with earlier edition (stopped@demo.example).
  await sql`
    insert into edition (id, workspace_id, kind, period, title, html, trace, data, created_at, updated_at)
    select ${demoUuid('edition', `stopped:${days[3]!}`)}, ${stoppedAcc.workspaceId}, kind, period, title, html, trace, data, created_at, updated_at
    from edition where id = ${prevReaderEditionId}
  `.execute(db);
  const stoppedRunId = demoUuid('run', `stopped:${today}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at, finished_at)
    values (
      ${stoppedRunId}, ${stoppedAcc.workspaceId}, ${stoppedAcc.userId}, ${today},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'cancelled', ${isoAt(today, 21, 40)}::timestamptz, ${isoAt(today, 21, 40)}::timestamptz, ${isoAt(today, 21, 43)}::timestamptz
    )
  `.execute(db);
  const stoppedSteps: Array<[string, number, string, string, Record<string, number>]> = [
    ['hn', 0, 'done', 'Fetched Hacker News front page.', { fetched: 18, stored: 18 }],
    ['feeds', 1, 'done', '1 feed polled.', { fetched: 8, new: 8 }],
    ['social', 2, 'skipped', 'No connected social accounts.', {}],
    ['newsletters', 3, 'skipped', 'No mailbox connected.', {}],
    ['enrich', 4, 'cancelled', 'Stopped after 6 of 26 stories.', { enriched: 6, total: 26 }],
    ['signals', 5, 'skipped', 'Skipped because the build was stopped.', {}],
    ['build', 6, 'skipped', 'Skipped because the build was stopped.', {}],
  ];
  for (const [name, position, status, message, counts] of stoppedSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (
        ${stoppedRunId}, ${stoppedAcc.workspaceId}, ${name}, ${position}, ${status},
        ${JSON.stringify(counts)}::jsonb, ${message},
        ${isoAt(today, 21, 40)}::timestamptz, ${isoAt(today, 21, 43)}::timestamptz
      )
    `.execute(db);
  }

  // Stale edition state (stale@demo.example): latest edition is 3 days old (days[1]), today's edition isn't built yet.
  const staleEditionId = editions[1]!.editionId;
  await sql`
    insert into edition (id, workspace_id, kind, period, title, html, trace, data, created_at, updated_at)
    select ${demoUuid('edition', `stale:${days[1]!}`)}, ${staleAcc.workspaceId}, kind, period, title, html, trace, data, created_at, updated_at
    from edition where id = ${staleEditionId}
  `.execute(db);
  const staleRunId = demoUuid('run', `stale:${days[1]!}`);
  await sql`
    insert into pipeline_run (id, workspace_id, user_id, day, requested_steps, status, created_at, started_at, finished_at)
    values (
      ${staleRunId}, ${staleAcc.workspaceId}, ${staleAcc.userId}, ${days[1]!},
      array['hn','feeds','social','newsletters','enrich','signals','build']::text[],
      'done', ${isoAt(days[1]!, 22, 15)}::timestamptz, ${isoAt(days[1]!, 22, 15)}::timestamptz, ${isoAt(days[1]!, 22, 45)}::timestamptz
    )
  `.execute(db);
  for (const [name, position, message, counts] of doneSteps) {
    await sql`
      insert into pipeline_step (run_id, workspace_id, name, position, status, counts, message, started_at, finished_at)
      values (${staleRunId}, ${staleAcc.workspaceId}, ${name}, ${position}, 'done', ${JSON.stringify(counts)}::jsonb, ${message}, ${isoAt(days[1]!, 22, 15 + position * 4)}::timestamptz, ${isoAt(days[1]!, 22, 19 + position * 4)}::timestamptz)
    `.execute(db);
  }

  // Thin edition state (thin@demo.example): one quiet source and one story, no omitted stories.
  const thinItemId = '00000000-0000-4000-8000-0000000000c1';
  const thinPeriod = '2026-12-04';
  const thinHtml = renderEdition({
    day: thinPeriod,
    leads: [{
      itemId: thinItemId, section: 'Hacker News', rank: 1,
      title: 'A quiet day on the harbour front',
      url: 'https://harbor-ledger.example/2026/12/quiet-harbour',
      domain: 'harbor-ledger.example', points: 0, comments: 0, discussionUrl: '',
      summary: 'One short report from a single source about winter tides and harbour schedules.',
      keyPoints: ['Tide gauges were serviced before winter.'], narrative: '', quotes: [],
      likeHref: '', lessHref: '', themeLinks: [], archived: false, isHn: false,
    }],
    sections: [], briefs: [], omittedCount: 0, models: [], style: 'editorial', showThemeLinks: false,
    storyCount: 1, minutes: 1,
  });
  await sql`
    insert into edition (id, workspace_id, kind, period, title, html, trace, created_at, updated_at)
    values (
      ${demoUuid('edition', `thin:${thinPeriod}`)}, ${thinAcc.workspaceId}, 'daily', ${thinPeriod},
      ${`Daily edition — ${thinPeriod}`}, ${thinHtml},
      ${JSON.stringify({
        leftOutCount: 0,
        sectionOrder: ['Hacker News'],
        grouped: [],
        stories: [{
          itemId: thinItemId, title: 'A quiet day on the harbour front', decision: 'lead',
          section: 'Hacker News', score: 1, reasons: ['Hacker News: percentile 1.00'],
        }],
      })}::jsonb,
      ${isoAt(thinPeriod, 22, 45)}::timestamptz, ${isoAt(thinPeriod, 22, 45)}::timestamptz
    )
  `.execute(db);

  // Write the demo marker last, inside the same transaction, so a failed seed never leaves a marker behind.
  await sql`
    insert into instance_setting (key, value, updated_at)
    values (${DEMO_MARKER_KEY}, ${JSON.stringify({ version: 1, today, publicBaseUrl })}::jsonb, ${latestTs}::timestamptz)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at
  `.execute(db);

  return {
    today,
    publicBaseUrl,
    days,
    password: DEMO_PASSWORD,
    setupPath: `/setup/${DEMO_SETUP_TOKEN}`,
    feedToken: DEMO_FEED_TOKEN,
    accounts: DEMO_ACCOUNTS,
    editions,
    runningRunId,
    failedRunId,
  };
}
