import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { canonicalUrl } from '../feeds/canonical.ts';
import { addFeed } from '../feeds/admin.ts';
import { normalizeFeedUrl } from '../feeds/detect.ts';
import { checkFeedAllowed, LIMIT_LABELS, lockQuota, QuotaError, type LimitKey } from '../quotas.ts';
import { PACKS, packById, type Pack } from './schema.ts';

export class PackNotFoundError extends Error {}

export interface PackSkippedFeed {
  title: string;
  url: string;
  limit: LimitKey;
  reason: string;
}

export interface PackAddResult {
  packId: string;
  packName: string;
  added: number;
  existing: number;
  skipped: PackSkippedFeed[];
}

export interface PackRemoveResult {
  packId: string;
  packName: string;
  removed: number;
  keptOwn: number;
  keptChanged: number;
}

export interface PackSummary {
  id: string;
  name: string;
  description: string;
  language: Pack['language'];
  feedCount: number;
  presentCount: number;
  added: boolean;
  hasPackSubscriptions: boolean;
}

function packCanonicals(pack: Pack): Map<string, Pack['feeds'][number]> {
  const feeds = new Map<string, Pack['feeds'][number]>();
  for (const feed of pack.feeds) {
    const canonical = canonicalUrl(normalizeFeedUrl(feed.url));
    if (canonical) feeds.set(canonical, feed);
  }
  return feeds;
}

async function subscribeExistingSource(db: Kysely<Database>, workspace: string, sourceId: string,
  folder: string, folderOrder: number, packId: string): Promise<boolean> {
  const run = async (tx: Kysely<Database>): Promise<boolean> => {
    await lockQuota(tx, 'feeds', workspace);
    const existing = (await sql<{ ended_at: Date | null }>`select ended_at from subscription
      where workspace_id=${workspace} and source_id=${sourceId}`.execute(tx)).rows[0];
    if (existing && existing.ended_at === null) return false;
    await checkFeedAllowed(tx, workspace);
    await sql`insert into subscription (workspace_id,source_id,folder,folder_order,pack_id)
      values (${workspace},${sourceId},${folder},${folderOrder},${packId})
      on conflict (workspace_id,source_id) do update set ended_at=null,folder=excluded.folder,folder_order=excluded.folder_order,
        pack_id=excluded.pack_id,
        added_at=case when subscription.ended_at is not null then now() else subscription.added_at end`.execute(tx);
    return true;
  };
  return db.isTransaction ? run(db) : db.transaction().execute(run);
}

/** Subscribe one workspace to a pack's feeds in their folders. Reuses shared sources by canonical URL. */
export async function addPack(db: Kysely<Database>, workspace: string, packId: string): Promise<PackAddResult> {
  const pack = packById(packId);
  if (!pack) throw new PackNotFoundError('That starter pack is not available.');
  const active = (await sql<{ folder: string | null; folder_order: number; url: string | null }>`
    select sub.folder, sub.folder_order, s.config->>'url' as url
    from subscription sub join source s on s.id = sub.source_id
    where sub.workspace_id = ${workspace} and sub.ended_at is null
      and s.kind = 'rss' and s.platform = 'rss'
      and (s.scope = 'shared' or s.owner_workspace_id = ${workspace})
  `.execute(db)).rows;
  const activeUrls = new Set(active.map(row => canonicalUrl(row.url)).filter((url): url is string => url !== null));
  const folderOrders = new Map<string, number>();
  for (const row of active) {
    const folder = row.folder ?? '';
    if (!folderOrders.has(folder)) folderOrders.set(folder, row.folder_order);
  }
  let nextOrder = Math.max(-1, ...active.map(row => row.folder_order)) + 1;

  const packFeeds = packCanonicals(pack);
  const shared = (await sql<{ id: string; url: string | null }>`
    select id, config->>'url' as url from source
    where kind = 'rss' and platform = 'rss' and scope = 'shared'
    order by created_at, id
  `.execute(db)).rows;
  const sharedByCanonical = new Map<string, string>();
  for (const row of shared) {
    const canonical = canonicalUrl(row.url);
    if (canonical && packFeeds.has(canonical) && !sharedByCanonical.has(canonical)) sharedByCanonical.set(canonical, row.id);
  }

  const result: PackAddResult = { packId: pack.id, packName: pack.name, added: 0, existing: 0, skipped: [] };
  for (const feed of pack.feeds) {
    const url = normalizeFeedUrl(feed.url);
    const canonical = canonicalUrl(url) ?? url;
    if (activeUrls.has(canonical)) {
      result.existing++;
      continue;
    }
    let order = folderOrders.get(feed.folder);
    if (order === undefined) {
      order = nextOrder++;
      folderOrders.set(feed.folder, order);
    }
    try {
      const existingSource = sharedByCanonical.get(canonical);
      if (existingSource) {
        const added = await subscribeExistingSource(db, workspace, existingSource, feed.folder, order, pack.id);
        if (added) result.added++; else result.existing++;
      } else {
        const sourceId = await addFeed(db, workspace, url, {
          folder: feed.folder, folderOrder: order, title: feed.title, packId: pack.id,
        });
        sharedByCanonical.set(canonical, sourceId);
        result.added++;
      }
      activeUrls.add(canonical);
    } catch (error) {
      if (!(error instanceof QuotaError)) throw error;
      result.skipped.push({ title: feed.title, url: feed.url, limit: error.limit, reason: error.message });
    }
  }
  return result;
}

/**
 * Unsubscribe the feeds this pack added that remain unchanged: still subscribed in a pack folder.
 * Feeds since retired from packs.json are still removed when their folder is a pack folder.
 */
export async function removePack(db: Kysely<Database>, workspace: string, packId: string): Promise<PackRemoveResult> {
  const pack = packById(packId);
  if (!pack) throw new PackNotFoundError('That starter pack is not available.');
  const fold = (work: (tx: Kysely<Database>) => Promise<PackRemoveResult>) =>
    db.isTransaction ? work(db) : db.transaction().execute(work);
  return fold(async tx => {
    const rows = (await sql<{ id: string; folder: string | null; ended_at: Date | null; url: string | null; pack_id: string | null }>`
      select sub.id, sub.folder, sub.ended_at, sub.pack_id, s.config->>'url' as url
      from subscription sub join source s on s.id = sub.source_id
      where sub.workspace_id = ${workspace} and sub.pack_id = ${packId}
      order by sub.created_at, sub.id
    `.execute(tx)).rows;
    const feeds = packCanonicals(pack);
    const packUrls = new Set(feeds.keys());
    const active = (await sql<{ url: string | null; pack_id: string | null }>`
      select s.config->>'url' as url, sub.pack_id
      from subscription sub join source s on s.id = sub.source_id
      where sub.workspace_id = ${workspace} and sub.ended_at is null
        and s.kind = 'rss' and s.platform = 'rss'
        and (s.scope = 'shared' or s.owner_workspace_id = ${workspace})
    `.execute(tx)).rows;
    const ownFollowed = new Set<string>();
    for (const row of active) {
      const canonical = canonicalUrl(row.url);
      if (canonical && packUrls.has(canonical) && row.pack_id !== packId) ownFollowed.add(canonical);
    }
    const packFolders = new Set(pack.feeds.map(feed => feed.folder));
    let removed = 0, keptChanged = 0;
    for (const row of rows) {
      const canonical = canonicalUrl(row.url);
      const feed = canonical ? feeds.get(canonical) : undefined;
      const folder = feed ? feed.folder : row.folder;
      const unchanged = row.ended_at === null && folder !== null && (feed ? row.folder === feed.folder : packFolders.has(row.folder!));
      if (unchanged) {
        const changed = await sql`update subscription set ended_at=now(), pack_id=null
          where id=${row.id} and workspace_id=${workspace} and pack_id=${packId}
            and ended_at is null and folder=${folder}`.execute(tx);
        if (changed.numAffectedRows) removed++;
      } else {
        await sql`update subscription set pack_id=null
          where id=${row.id} and workspace_id=${workspace} and pack_id=${packId}`.execute(tx);
        keptChanged++;
      }
    }
    return { packId: pack.id, packName: pack.name, removed, keptOwn: ownFollowed.size, keptChanged };
  });
}

/** Packs and how many of their current feeds this workspace follows, whatever added them. */
export async function packSummaries(db: Kysely<Database>, workspace: string): Promise<PackSummary[]> {
  const active = (await sql<{ url: string | null }>`
    select s.config->>'url' as url
    from subscription sub join source s on s.id = sub.source_id
    where sub.workspace_id = ${workspace} and sub.ended_at is null
      and s.kind = 'rss' and s.platform = 'rss'
      and (s.scope = 'shared' or s.owner_workspace_id = ${workspace})
  `.execute(db)).rows;
  const activeUrls = new Set(active.map(row => canonicalUrl(row.url)).filter((url): url is string => url !== null));
  const linked = (await sql<{ pack_id: string; n: number }>`
    select pack_id, count(*)::int as n from subscription
    where workspace_id = ${workspace} and pack_id is not null and ended_at is null
    group by pack_id
  `.execute(db)).rows;
  const linkedCounts = new Map(linked.map(row => [row.pack_id, row.n]));
  return PACKS.map(pack => {
    const feeds = packCanonicals(pack);
    let presentCount = 0;
    for (const canonical of feeds.keys()) if (activeUrls.has(canonical)) presentCount++;
    return {
      id: pack.id, name: pack.name, description: pack.description, language: pack.language,
      feedCount: pack.feeds.length, presentCount, added: presentCount === pack.feeds.length,
      hasPackSubscriptions: (linkedCounts.get(pack.id) ?? 0) > 0,
    };
  });
}

function plural(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}

export function packAddMessage(packName: string, result: PackAddResult): string {
  const parts = [`Added ${result.added} ${plural(result.added, 'feed')} to ${packName}.`];
  if (result.existing) {
    parts.push(result.existing === 1
      ? '1 you already follow was left as it is.'
      : `${result.existing} you already follow were left as they are.`);
  }
  if (result.skipped.length) {
    parts.push(`Skipped ${result.skipped.length} ${plural(result.skipped.length, 'feed')} over a plan limit: ` +
      `${result.skipped.map(feed => `${feed.title} (${LIMIT_LABELS[feed.limit]})`).join(', ')}.`);
  }
  return parts.join(' ');
}

export function packRemoveMessage(packName: string, result: PackRemoveResult): string {
  const parts = [`Removed ${result.removed} ${plural(result.removed, 'feed')} from ${packName}.`];
  if (result.keptOwn) {
    parts.push(`Kept ${result.keptOwn} ${plural(result.keptOwn, 'feed')} you already follow.`);
  }
  if (result.keptChanged) {
    parts.push(`Kept ${result.keptChanged} ${plural(result.keptChanged, 'feed')} you changed since.`);
  }
  return parts.join(' ');
}
