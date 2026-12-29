import { sql, type Kysely } from 'kysely';
import {
  ingestItemSchema,
  type IngestItem,
  type InstagramItem,
  type Listing,
} from '@lightcone-forest/schema';
import type { Database } from './db/types.ts';
import { withSystem, withUserScope } from './db/scope.ts';
import { getOrCreateCaptureSource } from './admin.ts';
import { formatZodError } from './zod.ts';
import { splitDigest, digestChildren } from './newsletters/digest.ts';
import { localDayBounds, markQuotaExclusion, quotasEnabled, workspaceQuota, type QuotaLimits } from './quotas.ts';
import { wallClock } from './local-time.ts';
import { canonicalUrl } from './feeds/canonical.ts';
import type { SocialData } from './social/types.ts';

/** Fixed safety cap for Instagram captures per workspace and edition day; not a plan limit. */
export const INSTAGRAM_POSTS_PER_DAY = 500;

/** Compare captions without trailing truncation affordances such as "… more". */
function normalizeInstagramCaption(value: string): string {
  let text = value.trim();
  for (;;) {
    const next = text
      .replace(/(?:…|\.\.\.)\s*more\s*$/iu, '')
      .replace(/\s+more\s*$/iu, '')
      .replace(/(?:…|\.\.\.)\s*$/u, '')
      .trim();
    if (next === text) return text;
    text = next;
  }
}

/** Keep only caption links whose URL appears in the caption text, then canonicalise them. */
function instagramLinks(item: InstagramItem): string[] {
  const present = (item.capture.links ?? []).filter(link => item.content.includes(link));
  return [...new Set(present.map(canonicalUrl).filter((url): url is string => !!url))];
}

function mergeInstagramAltText(stored: readonly string[], incoming: readonly string[]): string[] {
  const merged: string[] = [];
  for (const text of [...stored, ...incoming]) if (!merged.includes(text)) merged.push(text);
  return merged.slice(0, 20);
}

/** The social payload stored on an Instagram capture. Its feed does not show whether the account is private. */
function instagramSocialData(item: InstagramItem, links: string[], altText: string[]): SocialData {
  return {
    uri: item.url,
    links,
    mediaDescriptions: altText,
    languages: [],
    labels: [],
    visibility: 'private',
    sensitive: false,
    spoilerText: '',
  };
}

export interface IngestError {
  /** Item index in the batch, or -1 for listing-level errors. */
  index: number;
  error: string;
}

export interface IngestOutcome {
  accepted: number;
  updated: number;
  rejected: number;
  errors: IngestError[];
  /** Set when the caller's `guard` said no: nothing was written. */
  skipped?: boolean;
  /** Newsletter digest entries stored as their own items (not counted in accepted or updated). */
  digestEntries?: number;
  /** Personal items stored over a daily limit; they are kept but left out of today's edition. */
  overLimit?: number;
  notice?: string;
  /** When the workspace's current local day ends (over-limit notice reset). */
  overLimitResetAt?: string;
}

interface ResolvedItem {
  index: number;
  sourceId: string;
  item: IngestItem;
  raw: unknown;
}

/**
 * Insert or refresh one item. Returns true when a new row was inserted, false
 * when an existing row (same source + source_item_id) was updated. On update
 * Reddit text and sanitized raw snapshots are refreshed; otherwise only engagement is refreshed (coalesced so a missing engagement never
 * wipes a previous one); provenance and fetched_at keep their first-seen values.
 */
export async function upsertItem(
  db: Kysely<Database>,
  sourceId: string,
  ownerWorkspaceId: string | null,
  item: IngestItem,
  raw: unknown,
  sourceTag?: string,
  deviceName?: string,
): Promise<boolean> {
  const actor = item.actor == null ? null : JSON.stringify(item.actor);
  const engagement = item.engagement == null ? null : JSON.stringify(item.engagement);
  let provenance = item.provenance;
  if (sourceTag != null && provenance?.fetchedVia == null) {
    provenance = { ...(provenance ?? {}), fetchedVia: sourceTag };
  }
  if ((item.sourcePlatform === 'reddit' || item.sourcePlatform === 'instagram') && deviceName) provenance = {...provenance,device:deviceName};
  const provenanceJson = provenance == null ? null : JSON.stringify(provenance);
  // If the caller supplied a `raw` payload, store it verbatim; otherwise store
  // the whole normalized item.
  const reddit = item.sourcePlatform === 'reddit';
  const instagram = item.sourcePlatform === 'instagram';
  const social = item.sourcePlatform === 'bluesky' || item.sourcePlatform === 'mastodon';
  const email = item.sourcePlatform === 'email';
  const rawJson = JSON.stringify(reddit ? item : item.raw ?? raw);
  const fetchedAt = item.fetchedAt ?? new Date().toISOString();

  const result = await sql<{ inserted: boolean }>`
    insert into item (
      source_id, source_platform, source_item_id, type, url, title,
      content_text, content_html, actor, published_at, fetched_at,
      thread_root, thread_parent, engagement, provenance, raw, owner_workspace_id
    ) values (
      ${sourceId}, ${item.sourcePlatform}, ${item.sourceId}, ${item.type},
      ${item.url ?? null}, ${item.title ?? null},
      ${item.content ?? null}, ${item.contentHtml ?? null},
      ${actor}, ${item.published ?? null}, ${fetchedAt},
      ${item.thread?.root ?? null}, ${item.thread?.parent ?? null},
      ${engagement}, ${provenanceJson}, ${rawJson}, ${ownerWorkspaceId}
    )
    on conflict (source_id, source_item_id) do update set
      engagement = coalesce(excluded.engagement, item.engagement),
      ${reddit ? sql`title = excluded.title, content_text = excluded.content_text,
        raw = excluded.raw, actor = null, provenance = excluded.provenance,` : sql``}
      ${instagram ? sql`title = excluded.title, content_text = excluded.content_text, raw = excluded.raw,
        actor = excluded.actor, provenance = excluded.provenance,` : sql``}
      ${social ? sql`title=excluded.title,content_text=excluded.content_text,raw=excluded.raw,
        actor=excluded.actor,thread_root=excluded.thread_root,thread_parent=excluded.thread_parent,` : sql``}
      ${email ? sql`raw = excluded.raw, title = excluded.title, content_text = excluded.content_text,` : sql``}
      updated_at = now()
    returning (xmax = 0) as inserted
  `.execute(db);
  return result.rows[0]!.inserted;
}

async function upsertListing(
  db: Kysely<Database>,
  sourceId: string,
  listing: Listing,
  outcome: IngestOutcome,
): Promise<void> {
  const listingRow = await sql<{ id: string }>`
    insert into listing (source_id, key) values (${sourceId}, ${listing.key})
    on conflict (source_id, key) do update set updated_at = now()
    returning id
  `.execute(db);
  const listingId = listingRow.rows[0]!.id;

  for (const entry of listing.entries) {
    const itemRow = await sql<{ id: string }>`
      select id from item where source_id = ${sourceId} and source_item_id = ${entry.sourceId}
    `.execute(db);
    const itemId = itemRow.rows[0]?.id;
    if (!itemId) {
      outcome.rejected++;
      outcome.errors.push({
        index: -1,
        error: `listing "${listing.key}": no item for sourceId "${entry.sourceId}"`,
      });
      continue;
    }
    await sql`
      insert into listing_entry (listing_id, item_id, rank)
      values (${listingId}, ${itemId}, ${entry.rank})
      on conflict (listing_id, item_id) do update set rank = excluded.rank, updated_at = now()
    `.execute(db);
  }
}

export interface PersonalIngestArgs {
  appDb: Kysely<Database>;
  sourceId?: string;
  deviceName?: string;
  userId: string;
  workspaceId: string;
  items: unknown[];
  source?: string;
  /**
   * Runs first, inside the ingest's own scoped transaction. Returning false writes nothing (the outcome
   * is `skipped`). Forwarding uses it to take the address lock and re-check the address on the same
   * connection that then commits the items.
   */
  guard?: (db: Kysely<Database>) => Promise<boolean>;
  /** Runs last in the same transaction, after the items. Throwing aborts the whole ingest. */
  afterIngest?: (db: Kysely<Database>, outcome: IngestOutcome) => Promise<void>;
}

/**
 * Personal ingest: writes to `capture:<platform>` sources owned by the user's
 * workspace, created on first use. Runs under the user scope (lf_app), so RLS
 * enforces that items land only in the caller's own sources.
 */
export async function ingestPersonal(args: PersonalIngestArgs): Promise<IngestOutcome> {
  return withUserScope(args.appDb, args.userId, args.workspaceId, async (db) => {
    const outcome: IngestOutcome = { accepted: 0, updated: 0, rejected: 0, errors: [] };
    if (args.guard && !(await args.guard(db))) return { ...outcome, skipped: true };
    let quota: { limits: QuotaLimits; timezone: string; day: string; start: Date; end: Date;
      newsletters: number; captures: number; newsletterOver: number; captureOver: number } | null = null;
    if (await quotasEnabled(db)) {
      // One ingest at a time per workspace decides over-limit status against the same counts.
      await sql`select pg_advisory_xact_lock(hashtextextended(${`quota:${args.workspaceId}`},0))`.execute(db);
      const q = await workspaceQuota(db, args.workspaceId);
      const bounds = localDayBounds(q.timezone);
      const newsletters = Number((await sql<{n:number}>`select count(*)::int as n from item
        where owner_workspace_id=${args.workspaceId} and source_platform='email'
          and coalesce(raw->'digestEntry','null'::jsonb)='null'::jsonb
          and created_at>=${bounds.start} and created_at<${bounds.end}`.execute(db)).rows[0]?.n ?? 0);
      const captures = Number((await sql<{n:number}>`select count(*)::int as n from item i join source s on s.id=i.source_id
        where i.owner_workspace_id=${args.workspaceId} and s.kind='capture' and s.owner_workspace_id=${args.workspaceId}
          and i.source_platform<>'email' and coalesce(i.raw->'social','null'::jsonb)='null'::jsonb
          and not (i.source_platform='reddit' and coalesce(i.raw->'capture'->>'kind','')='comment')
          and i.created_at>=${bounds.start} and i.created_at<${bounds.end}`.execute(db)).rows[0]?.n ?? 0);
      quota = { limits: q.limits, timezone: q.timezone, day: bounds.day, start: bounds.start, end: bounds.end,
        newsletters, captures, newsletterOver: 0, captureOver: 0 };
    }
    const itemIdOf = async (sourceId: string, sourceItemId: string): Promise<string> => {
      const row = (await sql<{id:string}>`select id from item where source_id=${sourceId} and source_item_id=${sourceItemId}`.execute(db)).rows[0];
      if (!row) throw new Error('stored item not found');
      return row.id;
    };
    const effectiveDayOf = async (itemId: string, timezone: string): Promise<string> => {
      const row = (await sql<{day:string}>`select ((case when source_platform='reddit' then created_at
        else coalesce(published_at,fetched_at,created_at) end) at time zone ${timezone})::date::text as day
        from item where id=${itemId}`.execute(db)).rows[0];
      return row?.day ?? wallClock(new Date(), timezone).date;
    };

    const bound = args.sourceId ? (await sql<{id:string;platform:string}>`
      select id,platform from source where id=${args.sourceId} and scope='personal' and owner_workspace_id=${args.workspaceId}
    `.execute(db)).rows[0] : undefined;
    if (args.sourceId && !bound) throw new Error('personal source not owned by workspace');
    const valid: ResolvedItem[] = [];
    for (let i = 0; i < args.items.length; i++) {
      const raw = args.items[i];
      const parsed = ingestItemSchema.safeParse(raw);
      if (!parsed.success) {
        outcome.rejected++;
        outcome.errors.push({ index: i, error: formatZodError(parsed.error) });
        continue;
      }
      if (bound && parsed.data.sourcePlatform !== bound.platform) {
        outcome.rejected++; outcome.errors.push({index:i,error:'source platform mismatch'}); continue;
      }
      valid.push({ index: i, sourceId: '', item: parsed.data, raw });
    }

    const sourceIdByPlatform = new Map<string, string>();
    for (const v of valid) {
      let sourceId = bound?.id ?? sourceIdByPlatform.get(v.item.sourcePlatform);
      if (sourceId == null) {
        sourceId = await getOrCreateCaptureSource(db, args.workspaceId, v.item.sourcePlatform);
        sourceIdByPlatform.set(v.item.sourcePlatform, sourceId);
      }
      v.sourceId = sourceId;
    }

    // Serialize each source's batches: concurrent devices cannot exceed the
    // per-thread cap. Existing ids may still receive their latest snapshot.
    for (const id of [...new Set(valid.filter(v=>v.item.sourcePlatform==='reddit').map(v=>v.sourceId))].sort()) {
      await sql`select pg_advisory_xact_lock(hashtextextended(${id},0))`.execute(db);
    }
    let instagramCap: { day: string; end: Date; count: number } | null = null;
    if (valid.some(v => v.item.sourcePlatform === 'instagram')) {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`instagram:${args.workspaceId}`},0))`.execute(db);
      const { timezone } = await workspaceQuota(db, args.workspaceId);
      const bounds = localDayBounds(timezone);
      const count = Number((await sql<{n:number}>`select count(*)::int as n from item
        where owner_workspace_id=${args.workspaceId} and source_platform='instagram'
          and created_at>=${bounds.start} and created_at<${bounds.end}`.execute(db)).rows[0]?.n ?? 0);
      instagramCap = { day: bounds.day, end: bounds.end, count };
    }
    let instagramOver = 0;
    let instagramResetAt: Date | undefined;
    for (const v of valid) {
      if (v.item.sourcePlatform === 'reddit') {
        const previous = (await sql<{url:string|null;thread_root:string|null;thread_parent:string|null}>`
          select url,thread_root,thread_parent from item where source_id=${v.sourceId} and source_item_id=${v.item.sourceId}`.execute(db)).rows[0];
        if (previous && (previous.url !== (v.item.url ?? null) || previous.thread_root !== (v.item.thread?.root ?? null) || previous.thread_parent !== (v.item.thread?.parent ?? null))) {
          outcome.rejected++; outcome.errors.push({index:v.index,error:'Reddit snapshot identity changed'}); continue;
        }
      }
      const parent = v.item.sourcePlatform === 'reddit' ? v.item.thread?.parent : undefined;
      if (parent?.startsWith('t1_')) {
        // A known parent comment must belong to the same post; an unknown one is accepted.
        const stored = (await sql<{thread_root:string|null}>`select thread_root from item
          where source_id=${v.sourceId} and source_item_id=${parent}`.execute(db)).rows[0];
        if (stored && stored.thread_root !== v.item.thread?.root) {
          outcome.rejected++; outcome.errors.push({index:v.index,error:'Reddit parent comment belongs to another post'}); continue;
        }
      }
      if (v.item.sourcePlatform === 'reddit' && v.item.thread?.root) {
        const count = (await sql<{n:number;exists:boolean}>`select count(*)::int as n,
          coalesce(bool_or(source_item_id=${v.item.sourceId}),false) as exists from item
          where source_id=${v.sourceId} and thread_root=${v.item.thread.root}`.execute(db)).rows[0]!;
        if (count.n >= 200 && !count.exists) {
          outcome.rejected++; outcome.errors.push({index:v.index,error:'Reddit thread already has 200 captured comments'}); continue;
        }
      }
      if (v.item.sourcePlatform === 'email') {
        // M7: a link digest becomes one item per entry. The HTML is only read here; it is never stored.
        const entries = v.item.contentHtml ? splitDigest(v.item.contentHtml) : null;
        const { contentHtml: _html, ...issue } = v.item;
        const { contentHtml: _rawHtml, ...raw } = (v.raw ?? {}) as Record<string, unknown>;
        const existing = quota ? (await sql<{id:string;held:boolean}>`select i.id, exists(select 1 from quota_exclusion q
          where q.item_id=i.id and q.workspace_id=${args.workspaceId} and q.reason='newsletters') as held
          from item i where i.source_id=${v.sourceId} and i.source_item_id=${issue.sourceId}`.execute(db)).rows[0] : undefined;
        const inserted = await upsertItem(db, v.sourceId, args.workspaceId, issue as IngestItem,
          entries ? { ...raw, digest: { split: true, entries: entries.length } } : raw, args.source, args.deviceName);
        if (inserted) outcome.accepted++;
        else outcome.updated++;
        let held = Boolean(existing?.held);
        let rootId = existing?.id ?? null;
        let rootDay = quota?.day ?? '';
        if (quota) {
          if (inserted) {
            const limit = quota.limits.newsletters_per_day;
            const over = limit !== undefined && quota.newsletters >= limit;
            quota.newsletters++;
            if (over) {
              quota.newsletterOver++;
              held = true;
              rootId = await itemIdOf(v.sourceId, issue.sourceId);
            }
          }
          if (held) {
            if (!rootId) rootId = await itemIdOf(v.sourceId, issue.sourceId);
            rootDay = await effectiveDayOf(rootId, quota.timezone);
            await markQuotaExclusion(db, args.workspaceId, rootId, rootDay, 'newsletters');
          }
        }
        // Entries are counted apart: a bridge expects one accepted or updated item per message.
        for (const child of entries ? digestChildren(issue as IngestItem, entries) : []) {
          const childExisting = quota ? (await sql<{id:string;held:boolean}>`select i.id, exists(select 1 from quota_exclusion q
            where q.item_id=i.id and q.workspace_id=${args.workspaceId} and q.reason='newsletters') as held
            from item i where i.source_id=${v.sourceId} and i.source_item_id=${child.sourceId}`.execute(db)).rows[0] : undefined;
          const childInserted = await upsertItem(db, v.sourceId, args.workspaceId, child, child.raw, args.source, args.deviceName);
          if (quota && (held || childExisting?.held)) {
            const childId = childExisting?.id ?? (childInserted ? await itemIdOf(v.sourceId, child.sourceId) : null);
            if (childId) {
              const day = held && rootDay ? rootDay : await effectiveDayOf(childId, quota.timezone);
              await markQuotaExclusion(db, args.workspaceId, childId, day, 'newsletters');
            }
          }
          outcome.digestEntries = (outcome.digestEntries ?? 0) + 1;
        }
        continue;
      }
      let item = v.item;
      let raw = v.raw;
      if (item.sourcePlatform === 'instagram') {
        const ig = item as unknown as InstagramItem;
        const existing = (await sql<{ content_text: string; raw: { social?: { links?: string[]; mediaDescriptions?: string[] } } | null }>`
          select content_text, raw from item where source_id=${v.sourceId} and source_item_id=${item.sourceId}`.execute(db)).rows[0];
        if (!existing && instagramCap && instagramCap.count >= INSTAGRAM_POSTS_PER_DAY) {
          instagramOver++;
          outcome.rejected++;
          outcome.errors.push({ index: v.index, error: 'Instagram daily capture limit reached' });
          instagramResetAt = instagramCap.end;
          continue;
        }
        const actor = { handle: ig.actor.handle.toLowerCase(), url: ig.actor.url.toLowerCase() };
        const storedSocial = existing?.raw?.social;
        const storedCaption = existing?.content_text ?? '';
        const newNorm = normalizeInstagramCaption(ig.content);
        const oldNorm = normalizeInstagramCaption(storedCaption);
        const truncated = !!existing && oldNorm.startsWith(newNorm);
        const links = truncated
          ? [...new Set((storedSocial?.links ?? []).map(canonicalUrl).filter((url): url is string => !!url))]
          : instagramLinks(ig);
        const altText = mergeInstagramAltText(storedSocial?.mediaDescriptions ?? [], ig.capture.altText);
        item = { ...item, content: truncated ? storedCaption : ig.content, actor };
        raw = { social: instagramSocialData(ig, links, altText) };
        if (!existing && instagramCap) instagramCap.count++;
        const saved = await upsertItem(db, v.sourceId, args.workspaceId, item, raw, args.source, args.deviceName);
        if (saved) outcome.accepted++;
        else outcome.updated++;
        continue;
      }
      const inserted = await upsertItem(db, v.sourceId, args.workspaceId, item, raw, args.source, args.deviceName);
      if (inserted) outcome.accepted++;
      else outcome.updated++;
      // Reddit comments are part of a post's capture and do not consume the daily capture count on their own.
      const redditComment = v.item.sourcePlatform === 'reddit'
        && (v.item as { capture?: { kind?: string } }).capture?.kind === 'comment';
      if (inserted && quota && !redditComment) {
        const limit = quota.limits.captures_per_day;
        const over = limit !== undefined && quota.captures >= limit;
        quota.captures++;
        if (over) {
          const itemId = await itemIdOf(v.sourceId, v.item.sourceId);
          await markQuotaExclusion(db, args.workspaceId, itemId, quota.day, 'captures');
          quota.captureOver++;
        }
      }
    }
    const captureOver = quota?.captureOver ?? 0;
    const newsletterOver = quota?.newsletterOver ?? 0;
    const quotaOver = captureOver + newsletterOver;
    const totalOver = quotaOver + instagramOver;
    if (totalOver > 0) {
      outcome.overLimit = totalOver;
      const notices: string[] = [];
      if (quotaOver > 0) {
        const kind = captureOver > 0 && newsletterOver > 0 ? 'capture and newsletter'
          : captureOver > 0 ? 'capture' : 'newsletter';
        notices.push(`${quotaOver} item${quotaOver === 1 ? ' was' : 's were'} saved over today's ${kind} limit, so ${quotaOver === 1 ? 'it is' : 'they are'} not included in today's edition.`);
      }
      if (instagramOver > 0) {
        notices.push(`${instagramOver} Instagram post${instagramOver === 1 ? ' was' : 's were'} not saved because today's Instagram capture limit was reached.`);
      }
      outcome.notice = notices.join(' ');
      outcome.overLimitResetAt = (quota?.end ?? instagramResetAt ?? new Date()).toISOString();
    }
    await args.afterIngest?.(db, outcome);
    return outcome;
  });
}

export interface SharedIngestArgs {
  systemDb: Kysely<Database>;
  sourceId: string;
  sourcePlatform: string;
  items: unknown[];
  listings?: Listing[];
  source?: string;
}

/**
 * Shared ingest: writes to the service token's bound shared source as lf_system
 * (BYPASSRLS). Every item's sourcePlatform must match the source's platform.
 */
export async function ingestShared(args: SharedIngestArgs): Promise<IngestOutcome> {
  return withSystem(args.systemDb, async (db) => {
    const outcome: IngestOutcome = { accepted: 0, updated: 0, rejected: 0, errors: [] };

    for (let i = 0; i < args.items.length; i++) {
      const raw = args.items[i];
      const parsed = ingestItemSchema.safeParse(raw);
      if (!parsed.success) {
        outcome.rejected++;
        outcome.errors.push({ index: i, error: formatZodError(parsed.error) });
        continue;
      }
      const item = parsed.data;
      if (item.sourcePlatform === 'reddit' || item.sourcePlatform === 'instagram') {
        outcome.rejected++; outcome.errors.push({index:i,error:`${item.sourcePlatform === 'reddit' ? 'Reddit' : 'Instagram'} captures require a personal source`}); continue;
      }
      if (item.sourcePlatform !== args.sourcePlatform) {
        outcome.rejected++;
        outcome.errors.push({
          index: i,
          error: `sourcePlatform "${item.sourcePlatform}" does not match source platform "${args.sourcePlatform}"`,
        });
        continue;
      }
      const inserted = await upsertItem(db, args.sourceId, null, item, raw, args.source);
      if (inserted) outcome.accepted++;
      else outcome.updated++;
    }

    for (const listing of args.listings ?? []) {
      await upsertListing(db, args.sourceId, listing, outcome);
    }

    return outcome;
  });
}

/** Trusted core pull path: resolve ownership from the source, validate the same
 * wire schema and reuse the API upsert. Never accept ownership from feed data. */
export async function ingestSource(db: Kysely<Database>, sourceId: string, items: unknown[]): Promise<IngestOutcome> {
  const result = await sql<{ platform: string; owner_workspace_id: string | null }>`
    select platform, owner_workspace_id from source where id = ${sourceId}
  `.execute(db);
  const source = result.rows[0];
  if (!source) throw new Error('source not found');
  const outcome: IngestOutcome = { accepted: 0, updated: 0, rejected: 0, errors: [] };
  for (const [index, raw] of items.entries()) {
    const parsed = ingestItemSchema.safeParse(raw);
    if (!parsed.success || parsed.data.sourcePlatform !== source.platform) {
      outcome.rejected++;
      outcome.errors.push({ index, error: 'invalid feed item or platform mismatch' });
      continue;
    }
    if (await upsertItem(db, sourceId, source.owner_workspace_id, parsed.data, raw)) outcome.accepted++;
    else outcome.updated++;
  }
  return outcome;
}
