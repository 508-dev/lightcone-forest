import { z } from 'zod';
import { sql, type Kysely } from 'kysely';
import type { Database } from './db/types.ts';
import { addDays, slotInstant, wallClock } from './local-time.ts';
import { resolveStoredTimezone } from './edition/window.ts';
import { timeInZone } from './edition/day.ts';
import { isDemoWorkspace } from './instance/demo.ts';

/** The seven limits a plan can set. An omitted limit means unlimited. */
export const LIMIT_KEYS = [
  'active_feeds',
  'new_feeds_per_day',
  'social_accounts',
  'newsletters_per_day',
  'captures_per_day',
  'model_tokens_per_day',
  'manual_builds_per_day',
] as const;
export type LimitKey = typeof LIMIT_KEYS[number];

export const LIMIT_LABELS: Record<LimitKey, string> = {
  active_feeds: 'Active feeds',
  new_feeds_per_day: 'New feeds today',
  social_accounts: 'Connected social accounts',
  newsletters_per_day: 'Newsletter messages today',
  captures_per_day: 'Captured items today',
  model_tokens_per_day: 'Model tokens today',
  manual_builds_per_day: 'Manual editions today',
};

export const DAILY_LIMITS: ReadonlySet<LimitKey> = new Set([
  'new_feeds_per_day', 'newsletters_per_day', 'captures_per_day', 'model_tokens_per_day', 'manual_builds_per_day',
]);

export const DEFAULT_PLAN = 'default';
const PLAN_DISPLAY_NAMES: Record<string, string> = { default: 'Free', hosted: 'Hosted' };
/** A plan key as a reader sees it: the known keys have plain names, custom keys keep their words. */
export function planDisplayName(plan: string): string {
  if (PLAN_DISPLAY_NAMES[plan]) return PLAN_DISPLAY_NAMES[plan];
  const words = plan.replace(/[_-]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : plan;
}
export const DEFAULT_PLAN_LIMITS: Readonly<Required<QuotaLimits>> = {
  active_feeds: 200,
  new_feeds_per_day: 50,
  social_accounts: 5,
  newsletters_per_day: 50,
  captures_per_day: 100,
  model_tokens_per_day: 200_000,
  manual_builds_per_day: 3,
};

const limitSchema = z.number().int().min(0).max(1_000_000_000);
export const quotaLimitsSchema = z.object({
  active_feeds: limitSchema.optional(),
  new_feeds_per_day: limitSchema.optional(),
  social_accounts: limitSchema.optional(),
  newsletters_per_day: limitSchema.optional(),
  captures_per_day: limitSchema.optional(),
  model_tokens_per_day: limitSchema.optional(),
  manual_builds_per_day: limitSchema.optional(),
}).strict();
export type QuotaLimits = z.infer<typeof quotaLimitsSchema>;

/** A limit refused an action or a model call. The message is plain words for the reader. */
export class QuotaError extends Error {
  readonly limit: LimitKey;
  readonly resetsAt?: Date;
  constructor(limit: LimitKey, message: string, resetsAt?: Date) {
    super(message);
    this.name = 'QuotaError';
    this.limit = limit;
    this.resetsAt = resetsAt;
  }
}

function cleanLimits(value: QuotaLimits): QuotaLimits {
  const out: QuotaLimits = {};
  for (const key of LIMIT_KEYS) {
    const v = value[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export function validatePlanLimits(value: unknown): { ok: true; value: QuotaLimits } | { ok: false; error: string } {
  const parsed = quotaLimitsSchema.safeParse(value);
  if (parsed.success) return { ok: true, value: cleanLimits(parsed.data) };
  const issue = parsed.error.issues[0];
  const key = issue && issue.path.length ? String(issue.path[0]) : '';
  if (key && key in LIMIT_LABELS && LIMIT_KEYS.includes(key as LimitKey)) {
    return { ok: false, error: `${LIMIT_LABELS[key as LimitKey]} must be a whole number of 0 or more.` };
  }
  if (issue?.code === 'unrecognized_keys') {
    const keys = (issue as unknown as { keys?: string[] }).keys ?? [];
    return { ok: false, error: `Unknown plan limit: ${keys.join(', ') || issue.message}.` };
  }
  return { ok: false, error: 'Plan limits must be whole numbers of 0 or more.' };
}

function parseLimits(raw: unknown): QuotaLimits {
  const checked = validatePlanLimits(raw ?? {});
  if (!checked.ok) {
    console.error('quotas: ignoring invalid plan limits');
    return {};
  }
  return checked.value;
}

export function validatePlanName(name: string): string {
  const trimmed = name.trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,49}$/.test(trimmed)) {
    throw new Error('Plan name must be 1 to 50 lowercase letters, digits, hyphens, or underscores, starting with a letter or digit.');
  }
  return trimmed;
}

/** Serialize a count-then-insert quota check for one workspace inside the current transaction. */
export async function lockQuota(db: Kysely<Database>, scope: 'feeds' | 'social', workspaceId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`quota:${scope}:${workspaceId}`}, 0))`.execute(db);
}

/** One rule for the saved quota feature and LF_QUOTAS overrides; any invalid environment value fails closed. */
export function quotasFeatureValue(saved: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LF_QUOTAS;
  if (raw !== undefined) return raw === 'on' || raw === 'true' || raw === '1';
  return saved === true;
}

/** Whether quotas are on for this instance (saved setting or environment override), same rules as features.ts. */
export async function quotasEnabled(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.LF_QUOTAS !== undefined) return quotasFeatureValue(false, env);
  const value = (await sql<{ value: unknown }>`select value from instance_setting where key = 'feature.quotas'`.execute(db)).rows[0]?.value;
  return quotasFeatureValue(value, env);
}

/** The local calendar day and its [start, end) instants in a workspace's time zone. */
export function localDayBounds(timezone: string, now: Date = new Date()): { day: string; start: Date; end: Date } {
  const zone = resolveStoredTimezone(timezone).timezone;
  const day = wallClock(now, zone).date;
  return {
    day,
    start: slotInstant(day, '00:00', zone),
    end: slotInstant(addDays(day, 1), '00:00', zone),
  };
}

/** Plain words for when today's limits reset. */
export function resetText(timezone: string, now: Date = new Date()): { resetAt: Date; text: string } {
  const zone = resolveStoredTimezone(timezone).timezone;
  const day = wallClock(now, zone).date;
  const resetAt = slotInstant(addDays(day, 1), '00:00', zone);
  const label = new Intl.DateTimeFormat('en', { timeZone: zone, dateStyle: 'long' }).format(resetAt);
  return { resetAt, text: `midnight (${zone}) on ${label}` };
}

export interface WorkspaceQuota {
  plan: string;
  limits: QuotaLimits;
  timezone: string;
}

export async function workspaceQuota(db: Kysely<Database>, workspaceId: string): Promise<WorkspaceQuota> {
  const row = (await sql<{ plan: string; limits: unknown; timezone: string }>`
    select w.plan, coalesce(p.limits, '{}'::jsonb) as limits,
      coalesce((select value #>> '{}' from workspace_setting
        where workspace_id = w.id and key = 'edition.timezone'), 'UTC') as timezone
    from workspace w left join quota_plan p on p.name = w.plan
    where w.id = ${workspaceId}
  `.execute(db)).rows[0];
  if (!row) throw new Error('workspace not found');
  return { plan: row.plan, limits: parseLimits(row.limits), timezone: resolveStoredTimezone(row.timezone || 'UTC').timezone };
}

export interface UsageEntry {
  key: LimitKey;
  label: string;
  used: number;
  /** null when the plan leaves this limit unset (unlimited). */
  limit: number | null;
  daily: boolean;
  resetAt: Date | null;
}

export interface WorkspaceUsage {
  plan: string;
  timezone: string;
  day: string;
  dayStart: Date;
  dayEnd: Date;
  limits: QuotaLimits;
  entries: UsageEntry[];
}

export async function workspaceUsage(db: Kysely<Database>, workspaceId: string, opts: { now?: Date } = {}): Promise<WorkspaceUsage> {
  const now = opts.now ?? new Date();
  const quota = await workspaceQuota(db, workspaceId);
  const bounds = localDayBounds(quota.timezone, now);
  const row = (await sql<{
    active_feeds: number; new_feeds_per_day: number; social_accounts: number; newsletters_per_day: number;
    captures_per_day: number; model_tokens_per_day: string; manual_builds_per_day: number;
  }>`
    select
      (select count(*)::int from subscription sub join source s on s.id = sub.source_id
        where sub.workspace_id = ${workspaceId} and sub.ended_at is null and s.kind = 'rss'
          and (s.scope = 'shared' or s.owner_workspace_id = ${workspaceId})) as active_feeds,
      (select count(*)::int from subscription sub join source s on s.id = sub.source_id
        where sub.workspace_id = ${workspaceId} and s.kind = 'rss'
          and sub.added_at >= ${bounds.start} and sub.added_at < ${bounds.end}
          and (s.scope = 'shared' or s.owner_workspace_id = ${workspaceId})) as new_feeds_per_day,
      (select count(*)::int from source_credential
        where workspace_id = ${workspaceId} and disconnected_at is null) as social_accounts,
      (select count(*)::int from item i
        where i.owner_workspace_id = ${workspaceId} and i.source_platform = 'email'
          and coalesce(i.raw->'digestEntry', 'null'::jsonb) = 'null'::jsonb
          and i.created_at >= ${bounds.start} and i.created_at < ${bounds.end}) as newsletters_per_day,
      (select count(*)::int from item i join source s on s.id = i.source_id
        where i.owner_workspace_id = ${workspaceId} and s.kind = 'capture'
          and s.owner_workspace_id = ${workspaceId} and i.source_platform <> 'email'
          and (coalesce(i.raw->'social', 'null'::jsonb) = 'null'::jsonb or i.source_platform = 'instagram')
          and not (i.source_platform = 'reddit' and coalesce(i.raw->'capture'->>'kind', '') = 'comment')
          and i.created_at >= ${bounds.start} and i.created_at < ${bounds.end}) as captures_per_day,
      (select coalesce(sum(u.input_tokens + u.output_tokens), 0)::text from llm_usage u
        where u.workspace_id = ${workspaceId}
          and u.created_at >= ${bounds.start} and u.created_at < ${bounds.end}) as model_tokens_per_day,
      (select count(*)::int from pipeline_run r
        where r.workspace_id = ${workspaceId} and r.origin = 'manual' and 'build' = any(r.requested_steps)
          and r.created_at >= ${bounds.start} and r.created_at < ${bounds.end}) as manual_builds_per_day
  `.execute(db)).rows[0]!;
  const used: Record<LimitKey, number> = {
    active_feeds: row.active_feeds,
    new_feeds_per_day: row.new_feeds_per_day,
    social_accounts: row.social_accounts,
    newsletters_per_day: row.newsletters_per_day,
    captures_per_day: row.captures_per_day,
    model_tokens_per_day: Number(row.model_tokens_per_day),
    manual_builds_per_day: row.manual_builds_per_day,
  };
  const entries = LIMIT_KEYS.map(key => ({
    key, label: LIMIT_LABELS[key], used: used[key], limit: quota.limits[key] ?? null,
    daily: DAILY_LIMITS.has(key), resetAt: DAILY_LIMITS.has(key) ? bounds.end : null,
  }));
  return { plan: quota.plan, timezone: quota.timezone, day: bounds.day, dayStart: bounds.start, dayEnd: bounds.end, limits: quota.limits, entries };
}

/** Limits at or above 80% of their plan, for Today's calm notice. */
export function nearLimits(entries: readonly UsageEntry[]): UsageEntry[] {
  return entries.filter(e => e.limit !== null && (e.limit <= 0 ? e.used >= 0 : e.used >= e.limit * 0.8));
}

async function modelTokensToday(db: Kysely<Database>, workspaceId: string, quota: WorkspaceQuota, now: Date): Promise<{ used: number; limit?: number; bounds: ReturnType<typeof localDayBounds> }> {
  const limit = quota.limits.model_tokens_per_day;
  const bounds = localDayBounds(quota.timezone, now);
  if (limit === undefined) return { used: 0, limit, bounds };
  const used = Number((await sql<{ n: string }>`select coalesce(sum(input_tokens + output_tokens), 0)::text as n
    from llm_usage where workspace_id = ${workspaceId}
      and created_at >= ${bounds.start} and created_at < ${bounds.end}`.execute(db)).rows[0]?.n ?? 0);
  return { used, limit, bounds };
}

/**
 * Check the workspace's model-token budget before a call. `estimatedTokens` is a rough estimate of
 * the call's tokens (about four characters per token for the prompt). Actual usage comes back from
 * the endpoint after the call, so a call may overshoot by itself; the next call is checked again.
 * Shared work passes no workspace and is never checked or charged.
 */
export async function checkModelBudget(db: Kysely<Database>, workspaceId: string | null | undefined, estimatedTokens: number,
  opts: { now?: Date; quotasOn?: boolean } = {}): Promise<void> {
  if (!workspaceId) return;
  if (opts.quotasOn === false) return;
  if (opts.quotasOn === undefined && !await quotasEnabled(db)) return;
  // The demo workspace is exempt from every plan limit so its daily build is never refused.
  if (await isDemoWorkspace(db, workspaceId)) return;
  const now = opts.now ?? new Date();
  const quota = await workspaceQuota(db, workspaceId);
  if (quota.limits.model_tokens_per_day === undefined) return;
  const { used, limit, bounds } = await modelTokensToday(db, workspaceId, quota, now);
  if (limit !== undefined && (used >= limit || used + Math.max(1, estimatedTokens) > limit)) {
    const reset = resetText(quota.timezone, now);
    throw new QuotaError('model_tokens_per_day',
      `You've reached today's limit of ${limit} model tokens. It resets at ${reset.text}.`, reset.resetAt);
  }
}

export function estimateChatTokens(messages: ReadonlyArray<{ content: string }>): number {
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

export function estimateEmbeddingTokens(inputs: readonly string[]): number {
  return Math.max(1, Math.ceil(inputs.reduce((n, s) => n + s.length, 0) / 4));
}

async function countActiveFeeds(db: Kysely<Database>, workspaceId: string): Promise<number> {
  return Number((await sql<{ n: number }>`select count(*)::int as n from subscription sub join source s on s.id = sub.source_id
    where sub.workspace_id = ${workspaceId} and sub.ended_at is null and s.kind = 'rss'
      and (s.scope = 'shared' or s.owner_workspace_id = ${workspaceId})`.execute(db)).rows[0]?.n ?? 0);
}

async function countFeedsAdded(db: Kysely<Database>, workspaceId: string, start: Date, end: Date): Promise<number> {
  return Number((await sql<{ n: number }>`select count(*)::int as n from subscription sub join source s on s.id = sub.source_id
    where sub.workspace_id = ${workspaceId} and s.kind = 'rss'
      and sub.added_at >= ${start} and sub.added_at < ${end}
      and (s.scope = 'shared' or s.owner_workspace_id = ${workspaceId})`.execute(db)).rows[0]?.n ?? 0);
}

/** Called before a feed is added or resubscribed. Throws a plain QuotaError when a limit applies. */
export async function checkFeedAllowed(db: Kysely<Database>, workspaceId: string, now: Date = new Date()): Promise<void> {
  if (!await quotasEnabled(db)) return;
  if (await isDemoWorkspace(db, workspaceId)) return;
  const quota = await workspaceQuota(db, workspaceId);
  if (quota.limits.active_feeds !== undefined) {
    const active = await countActiveFeeds(db, workspaceId);
    if (active >= quota.limits.active_feeds) {
      throw new QuotaError('active_feeds',
        `You've reached your plan's limit of ${quota.limits.active_feeds} active feeds. Unsubscribe a feed you no longer follow, or ask the operator to change your plan.`);
    }
  }
  if (quota.limits.new_feeds_per_day !== undefined) {
    const bounds = localDayBounds(quota.timezone, now);
    const added = await countFeedsAdded(db, workspaceId, bounds.start, bounds.end);
    if (added >= quota.limits.new_feeds_per_day) {
      const reset = resetText(quota.timezone, now);
      throw new QuotaError('new_feeds_per_day',
        `You've reached today's limit of ${quota.limits.new_feeds_per_day} new feeds. It resets at ${reset.text}, or ask the operator to change your plan.`,
        reset.resetAt);
    }
  }
}

export async function checkSocialAccountAllowed(db: Kysely<Database>, workspaceId: string): Promise<void> {
  if (!await quotasEnabled(db)) return;
  if (await isDemoWorkspace(db, workspaceId)) return;
  const quota = await workspaceQuota(db, workspaceId);
  if (quota.limits.social_accounts === undefined) return;
  const active = Number((await sql<{ n: number }>`select count(*)::int as n from source_credential
    where workspace_id = ${workspaceId} and disconnected_at is null`.execute(db)).rows[0]?.n ?? 0);
  if (active >= quota.limits.social_accounts) {
    throw new QuotaError('social_accounts',
      `You've reached your plan's limit of ${quota.limits.social_accounts} connected social accounts. Disconnect one in Sources → Social, or ask the operator to change your plan.`);
  }
}

export async function checkManualBuildAllowed(db: Kysely<Database>, workspaceId: string, now: Date = new Date()): Promise<void> {
  if (!await quotasEnabled(db)) return;
  if (await isDemoWorkspace(db, workspaceId)) return;
  const quota = await workspaceQuota(db, workspaceId);
  if (quota.limits.manual_builds_per_day === undefined) return;
  const bounds = localDayBounds(quota.timezone, now);
  const count = Number((await sql<{ n: number }>`select count(*)::int as n from pipeline_run
    where workspace_id = ${workspaceId} and origin = 'manual' and 'build' = any(requested_steps)
      and created_at >= ${bounds.start} and created_at < ${bounds.end}`.execute(db)).rows[0]?.n ?? 0);
  if (count >= quota.limits.manual_builds_per_day) {
    // First-build exception: while the workspace has no edition and has at least one source, a
    // plan with a zero manual-build limit allows up to three manual attempts per day (counting
    // every manual run, whatever its status). Plans with a positive limit keep that limit; an
    // existing edition always ends the exception.
    if (quota.limits.manual_builds_per_day === 0) {
      const state = (await sql<{ has_edition: boolean; has_source: boolean }>`select
        exists (select 1 from edition where workspace_id = ${workspaceId}) as has_edition,
        (exists (select 1 from subscription where workspace_id = ${workspaceId} and ended_at is null)
          or exists (select 1 from source_credential where workspace_id = ${workspaceId} and disconnected_at is null)
          or exists (select 1 from newsletter_connection where workspace_id = ${workspaceId})
          or exists (select 1 from forwarding_address where workspace_id = ${workspaceId})) as has_source
      `.execute(db)).rows[0];
      if (state && !state.has_edition && state.has_source) {
        // Also cap the exception over a rolling 24 hours, so changing the time zone cannot move
        // earlier attempts out of the day window and grant another three.
        const recent = (await sql<{ created_at: Date }>`select created_at from pipeline_run
          where workspace_id = ${workspaceId} and origin = 'manual' and 'build' = any(requested_steps)
            and created_at > ${new Date(now.getTime() - 24 * 3600_000)} and created_at <= ${now}
          order by created_at desc, id desc`.execute(db)).rows;
        if (count < 3 && recent.length < 3) return;
        const rollingAt = recent.length >= 3 ? new Date(recent[2]!.created_at.getTime() + 24 * 3600_000) : now;
        const dayAt = count >= 3 ? bounds.end : now;
        const nextAt = new Date(Math.max(rollingAt.getTime(), dayAt.getTime()));
        throw new QuotaError('manual_builds_per_day',
          `You've reached today's limit of 0 manual editions. You can try again after ${timeInZone(nextAt, quota.timezone)}.`,
          nextAt);
      }
    }
    const reset = resetText(quota.timezone, now);
    throw new QuotaError('manual_builds_per_day',
      `You've reached today's limit of ${quota.limits.manual_builds_per_day} manual editions. It resets at ${reset.text}.`,
      reset.resetAt);
  }
}

export type QuotaExclusionReason = 'newsletters' | 'captures' | 'model_tokens';

/** Marks a stored personal item as held back over a daily limit. A later day or reason updates the hold. Returns true if newly marked or changed. */
export async function markQuotaExclusion(
  db: Kysely<Database>, workspaceId: string, itemId: string, day: string, reason: QuotaExclusionReason,
): Promise<boolean> {
  const result = await sql<{ item_id: string }>`insert into quota_exclusion(workspace_id, item_id, day, reason)
    values (${workspaceId}, ${itemId}, ${day}::date, ${reason})
    on conflict (item_id) do update set day = excluded.day, reason = excluded.reason, created_at = now()
    where quota_exclusion.day <> excluded.day or quota_exclusion.reason <> excluded.reason
    returning item_id`.execute(db);
  return result.rows.length > 0;
}

/** Holds live only for the day they belong to: newsletter/capture holds for the edition day,
 * model-token holds for the edition day while the workspace's local day is still the one that made them. */
export async function loadQuotaExclusions(
  db: Kysely<Database>, workspaceId: string, itemIds: readonly string[],
  opts: { day: string; currentDay: string; timezone: string },
): Promise<Map<string, QuotaExclusionReason>> {
  if (!itemIds.length) return new Map();
  const zone = resolveStoredTimezone(opts.timezone).timezone;
  const rows = (await sql<{ item_id: string; reason: QuotaExclusionReason }>`select item_id, reason from quota_exclusion
    where workspace_id = ${workspaceId} and item_id = any(${itemIds}::uuid[])
      and ((reason in ('newsletters', 'captures') and day = ${opts.day}::date)
        or (reason = 'model_tokens' and day = ${opts.day}::date
          and (created_at at time zone ${zone})::date = ${opts.currentDay}::date))`.execute(db)).rows;
  return new Map(rows.map(row => [row.item_id, row.reason]));
}

export interface PlanRow {
  name: string;
  limits: QuotaLimits;
  workspaces: number;
  updated_at: Date;
}

export async function listPlans(db: Kysely<Database>): Promise<PlanRow[]> {
  const rows = (await sql<{ name: string; limits: unknown; updated_at: Date; workspaces: number }>`
    select p.name, p.limits, p.updated_at, count(w.id)::int as workspaces
    from quota_plan p left join workspace w on w.plan = p.name and not w.is_demo
    group by p.name, p.limits, p.updated_at
    order by p.name
  `.execute(db)).rows;
  return rows.map(row => ({ ...row, limits: parseLimits(row.limits) }));
}

export async function createPlan(db: Kysely<Database>, nameInput: string, limitsInput: unknown): Promise<PlanRow> {
  const name = validatePlanName(nameInput);
  const checked = validatePlanLimits(limitsInput);
  if (!checked.ok) throw new Error(checked.error);
  const inserted = await sql<{ updated_at: Date }>`insert into quota_plan(name, limits)
    values (${name}, ${JSON.stringify(checked.value)}::jsonb)
    on conflict (name) do nothing returning updated_at`.execute(db);
  if (!inserted.rows.length) throw new Error(`A plan named "${name}" already exists.`);
  return { name, limits: checked.value, workspaces: 0, updated_at: inserted.rows[0]!.updated_at };
}

export async function editPlan(
  db: Kysely<Database>, nameInput: string, changes: Partial<Record<LimitKey, number | null>>,
): Promise<PlanRow> {
  const name = validatePlanName(nameInput);
  const existing = (await sql<{ limits: unknown; updated_at: Date }>`select limits, updated_at from quota_plan where name = ${name}`.execute(db)).rows[0];
  if (!existing) throw new Error(`Plan not found: ${name}`);
  const merged: Record<string, unknown> = { ...parseLimits(existing.limits) };
  for (const key of LIMIT_KEYS) {
    if (!(key in changes)) continue;
    const value = changes[key];
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  const checked = validatePlanLimits(merged);
  if (!checked.ok) throw new Error(checked.error);
  const updated = (await sql<{ updated_at: Date }>`update quota_plan set limits = ${JSON.stringify(checked.value)}::jsonb,
    updated_at = now() where name = ${name} returning updated_at`.execute(db)).rows[0]!;
  const workspaces = Number((await sql<{ n: number }>`select count(*)::int as n from workspace where plan = ${name} and not is_demo`.execute(db)).rows[0]?.n ?? 0);
  return { name, limits: checked.value, workspaces, updated_at: updated.updated_at };
}

export async function assignPlan(db: Kysely<Database>, workspaceId: string, planName: string): Promise<{ workspace: string; plan: string }> {
  const plan = validatePlanName(planName);
  const exists = (await sql`select name from quota_plan where name = ${plan}`.execute(db)).rows[0];
  if (!exists) throw new Error(`Plan not found: ${plan}`);
  const workspace = (await sql<{ id: string; slug: string; is_demo: boolean }>`select id, slug, is_demo from workspace
    where id::text = ${workspaceId} or slug = ${workspaceId}`.execute(db)).rows[0];
  if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
  if (workspace.is_demo) throw new Error('That is the demo workspace. It has no plan.');
  const row = (await sql<{ slug: string; plan: string }>`update workspace set plan = ${plan}, updated_at = now()
    where id = ${workspace.id} returning slug, plan`.execute(db)).rows[0]!;
  return { workspace: row.slug, plan: row.plan };
}
