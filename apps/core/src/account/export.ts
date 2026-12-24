import { sql, type Kysely } from 'kysely';
import { resolveStoredTimezone } from '../edition/window.ts';
import type { Database } from '../db/types.ts';
import { exportFilter } from '../filter/file.ts';
import { exportOpml, stripFeedCredentials } from '../feeds/opml.ts';
import { canonicalUrl } from '../feeds/canonical.ts';
import { zipArchive, type ZipFileInput } from '../archive/zip.ts';
import { EXPORT_FORMAT, EXPORT_VERSION } from './export-schema.ts';
import { loadWorkspaceBilling } from '../billing/state.ts';
import { consentRecordsForUser } from '../legal/consent.ts';

const EDITION_PAGE = 20;

const iso = (value: Date | string | null | undefined): string | null =>
  value == null ? null : new Date(value).toISOString();

function safePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 80);
  return cleaned && /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `e${cleaned}`;
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return stripFeedCredentials(url.href);
  } catch { return null; }
}

function jsonFile(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
}

export interface AccountExport {
  fileName: string;
  /** The zip archive, streamed one file at a time; nothing is written to the server. */
  chunks: AsyncIterable<Buffer>;
}

interface EditionRow {
  id: string; kind: string; period: string; title: string | null; html: string | null;
  trace: unknown; created_at: Date; updated_at: Date;
}

async function* exportEntries(db: Kysely<Database>, workspaceId: string, userId: string, workspaceName: string, now: Date): AsyncGenerator<ZipFileInput> {
  yield {
    name: 'manifest.json',
    data: jsonFile({
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: now.toISOString(),
      workspace: { name: workspaceName },
    }),
  };

  const filter = await exportFilter(db, workspaceId, true, now);
  yield { name: 'filter.json', data: jsonFile(filter.file) };

  const opml = await exportOpml(db, workspaceId, { includePersonal: true, removeCredentials: true, now });
  yield { name: 'subscriptions.opml', data: opml.xml };

  // Stream editions in pages so a year of them never sits in memory at once. (period, kind) is unique.
  let lastPeriod: string | null = null;
  let lastKind: string | null = null;
  for (;;) {
    const rows: EditionRow[] = (await sql<EditionRow>`
      select id, kind, period, title, html, trace, created_at, updated_at
      from edition
      where workspace_id = ${workspaceId}
        and (${lastPeriod}::text is null or (period, kind) > (${lastPeriod}, ${lastKind}))
      order by period, kind
      limit ${EDITION_PAGE}
    `.execute(db)).rows;
    if (!rows.length) break;
    for (const row of rows) {
      const base = `editions/${safePart(row.kind)}-${safePart(row.period)}`;
      yield { name: `${base}.html`, data: row.html ?? '' };
      yield {
        name: `${base}.json`,
        data: jsonFile({
          kind: row.kind,
          period: row.period,
          title: row.title,
          html: row.html,
          trace: row.trace,
          createdAt: iso(row.created_at),
          updatedAt: iso(row.updated_at),
        }),
      };
    }
    const last: EditionRow = rows[rows.length - 1]!;
    lastPeriod = last.period;
    lastKind = last.kind;
  }

  const voteRows = (await sql<{
    kind: string; origin: string; created_at: Date; undone_at: Date | null;
    theme_text: string | null; topic_embedding: number[] | null; embedding_model: string | null;
    interest_id: string | null;
    url: string | null; title: string | null; source_platform: string | null; source_item_id: string | null;
    type: string | null; published_at: Date | null; item_id: string | null;
  }>`
    select p.kind, p.origin, p.created_at, p.undone_at, p.theme_text, p.topic_embedding, p.embedding_model,
      p.interest_id, i.url, i.title, i.source_platform, i.source_item_id, i.type, i.published_at, i.id as item_id
    from preference_event p
    left join item i on i.id = p.item_id
    where p.workspace_id = ${workspaceId} and p.user_id = ${userId}
    order by p.created_at, p.id
  `.execute(db)).rows;
  yield {
    name: 'votes.json',
    data: jsonFile({
      votes: voteRows.map(row => {
        const safeUrl = safeHttpUrl(row.url);
        return {
          kind: row.kind,
          origin: row.origin,
          createdAt: iso(row.created_at),
          undoneAt: iso(row.undone_at),
          themeText: row.theme_text,
          topicEmbedding: row.topic_embedding,
          embeddingModel: row.embedding_model,
          interestId: row.interest_id,
          item: row.item_id ? {
            url: safeUrl,
            canonicalUrl: canonicalUrl(safeUrl),
            title: row.title,
            sourcePlatform: row.source_platform,
            sourceItemId: row.source_item_id,
            type: row.type,
            publishedAt: iso(row.published_at),
          } : null,
        };
      }),
    }),
  };

  const interestRows = (await sql<{
    id: string; text: string; note: string | null; direction: string; weight: number; examples: unknown;
    origin: string; status: string; revision: number; created_at: Date; updated_at: Date;
  }>`
    select id, text, note, direction, weight, examples, origin, status, revision, created_at, updated_at
    from interest where workspace_id = ${workspaceId} order by created_at, id
  `.execute(db)).rows;
  const proposalRows = (await sql<{
    id: string; text: string; note: string | null; direction: string; weight: number; kind: string; status: string;
    support: unknown; centroid: number[]; flags: string[]; target_id: string | null; target_revision: number | null;
    interest_id: string | null; prompt_version: string; created_at: Date; updated_at: Date;
  }>`
    select id, text, note, direction, weight, kind, status, support, centroid, flags, target_id, target_revision,
      interest_id, prompt_version, created_at, updated_at
    from interest_proposal where workspace_id = ${workspaceId} order by created_at, id
  `.execute(db)).rows;
  const textMuteRows = (await sql<{ id: string; text: string; created_at: Date; retired_at: Date | null }>`
    select id, text, created_at, retired_at from text_mute where workspace_id = ${workspaceId} order by created_at, id
  `.execute(db)).rows;
  yield {
    name: 'interests.json',
    data: jsonFile({
      interests: interestRows.map(row => ({
        id: row.id, text: row.text, note: row.note, direction: row.direction, weight: row.weight,
        examples: row.examples, origin: row.origin, status: row.status, revision: row.revision,
        createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
      })),
      proposals: proposalRows.map(row => ({
        id: row.id, text: row.text, note: row.note, direction: row.direction, weight: row.weight,
        kind: row.kind, status: row.status, support: row.support, centroid: row.centroid, flags: row.flags,
        targetId: row.target_id, targetRevision: row.target_revision, interestId: row.interest_id,
        promptVersion: row.prompt_version, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
      })),
      textMutes: textMuteRows.map(row => ({
        id: row.id, text: row.text, createdAt: iso(row.created_at), retiredAt: iso(row.retired_at),
      })),
    }),
  };

  interface ExportItemRow {
    id: string; source_key: string; source_platform: string; source_title: string | null;
    source_item_id: string; type: string; url: string | null; title: string | null;
    content_text: string | null; content_html: string | null; actor: unknown; published_at: Date | null;
    fetched_at: Date | null; thread_root: string | null; thread_parent: string | null;
    engagement: unknown; provenance: unknown; raw: unknown; created_at: Date; updated_at: Date;
  }
  const itemRows = (await sql<ExportItemRow>`
    select i.id, s.key as source_key, i.source_platform, s.config->>'title' as source_title,
      i.source_item_id, i.type, i.url, i.title, i.content_text, i.content_html, i.actor,
      i.published_at, i.fetched_at, i.thread_root, i.thread_parent, i.engagement, i.provenance, i.raw,
      i.created_at, i.updated_at
    from item i join source s on s.id = i.source_id
    left join source_credential c on s.kind = 'capture' and s.key = 'social:' || c.id and c.workspace_id = s.owner_workspace_id
    where i.owner_workspace_id = ${workspaceId}
      and (s.key not like 'social:%' or c.user_id = ${userId})
      and (
        i.provenance->>'device' is null
        or exists(select 1 from api_token t where t.workspace_id = ${workspaceId} and t.user_id = ${userId} and t.name = i.provenance->>'device')
        or not exists(select 1 from api_token t where t.workspace_id = ${workspaceId} and t.user_id <> ${userId} and t.name = i.provenance->>'device')
      )
    order by i.created_at, i.id
  `.execute(db)).rows;
  const mapItem = (row: ExportItemRow) => ({
    id: row.id,
    sourceKey: row.source_key,
    sourcePlatform: row.source_platform,
    sourceTitle: row.source_title,
    sourceItemId: row.source_item_id,
    type: row.type,
    url: safeHttpUrl(row.url),
    title: row.title,
    contentText: row.content_text,
    contentHtml: row.content_html,
    actor: row.actor,
    publishedAt: iso(row.published_at),
    fetchedAt: iso(row.fetched_at),
    threadRoot: row.thread_root,
    threadParent: row.thread_parent,
    engagement: row.engagement,
    provenance: row.provenance,
    raw: row.raw,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
  const appearances = (await sql<{
    item_id: string; seen_at: Date; first_seen_at: Date; reposted_by: unknown; position: number;
  }>`
    select a.item_id, a.seen_at, a.first_seen_at, a.reposted_by, a.position
    from item_appearance a
    join social_feed f on f.id = a.social_feed_id and f.workspace_id = a.workspace_id
    join source_credential c on c.id = f.credential_id and c.workspace_id = f.workspace_id
    where a.workspace_id = ${workspaceId} and c.user_id = ${userId}
    order by a.first_seen_at, a.id
  `.execute(db)).rows;
  yield {
    name: 'captures.json',
    data: jsonFile({
      items: itemRows.filter(row => row.source_platform !== 'email').map(mapItem),
      appearances: appearances.map(row => ({
        itemId: row.item_id, seenAt: iso(row.seen_at),
        firstSeenAt: iso(row.first_seen_at), repostedBy: row.reposted_by, position: row.position,
      })),
    }),
  };
  const connection = (await sql<{
    id: string; settings: unknown; updated_at: Date;
  }>`select id, settings, updated_at from newsletter_connection
    where workspace_id = ${workspaceId} and user_id = ${userId}`.execute(db)).rows[0];
  // Newsletters forwarded to the workspace's private address belong to the workspace, so any member's export has them.
  const forwarded = (await sql`select 1 from forwarding_address where workspace_id = ${workspaceId}`.execute(db)).rows.length > 0;
  yield {
    name: 'newsletters.json',
    data: jsonFile({
      connection: connection ? { settings: connection.settings, updatedAt: iso(connection.updated_at) } : null,
      items: connection || forwarded ? itemRows.filter(row => row.source_platform === 'email').map(mapItem) : [],
    }),
  };

  const accounts = (await sql<{
    id: string; network: string; account_id: string; handle: string; server: string; created_at: Date;
    last_used_at: Date | null; last_error: string | null; disconnected_at: Date | null;
  }>`
    select id, network, account_id, handle, server, created_at, last_used_at, last_error, disconnected_at
    from source_credential where workspace_id = ${workspaceId} and user_id = ${userId} order by created_at, id
  `.execute(db)).rows;
  const socialFeeds = (await sql<{
    network: string; account_handle: string; account_server: string; kind: string; external_id: string;
    title: string; enabled: boolean; last_error: string | null;
  }>`
    select c.network, c.handle as account_handle, c.server as account_server, f.kind, f.external_id,
      f.title, f.enabled, f.last_error
    from social_feed f join source_credential c on c.id = f.credential_id and c.workspace_id = f.workspace_id
    where f.workspace_id = ${workspaceId} and c.user_id = ${userId} order by f.kind, f.title, f.id
  `.execute(db)).rows;
  yield {
    name: 'social.json',
    data: jsonFile({
      accounts: accounts.map(row => ({
        network: row.network, accountId: row.account_id, handle: row.handle, server: row.server,
        createdAt: iso(row.created_at), lastUsedAt: iso(row.last_used_at),
        lastError: row.last_error, disconnectedAt: iso(row.disconnected_at),
      })),
      feeds: socialFeeds.map(row => ({
        network: row.network, accountHandle: row.account_handle, accountServer: row.account_server,
        kind: row.kind, externalId: row.external_id, title: row.title, enabled: row.enabled, lastError: row.last_error,
      })),
    }),
  };

  const settings = (await sql<{ key: string; value: unknown }>`
    select key, value from workspace_setting where workspace_id = ${workspaceId} order by key
  `.execute(db)).rows;
  const history = (await sql<{
    key: string; old_value: unknown; new_value: unknown; created_at: Date; reason: string | null;
  }>`
    select key, old_value, new_value, created_at, reason
    from setting_change where workspace_id = ${workspaceId} order by created_at, id
  `.execute(db)).rows;
  yield {
    name: 'settings.json',
    data: jsonFile({
      settings: Object.fromEntries(settings.map(row => [row.key, row.value])),
      history: history.map(row => ({
        key: row.key, oldValue: row.old_value, newValue: row.new_value,
        createdAt: iso(row.created_at), reason: row.reason,
      })),
    }),
  };

  const consents = await consentRecordsForUser(db, userId);
  yield {
    name: 'consent.json',
    data: jsonFile({
      records: consents.map(row => ({
        document: row.document, version: row.version, acceptedAt: iso(row.accepted_at),
      })),
    }),
  };

  const schedule = (await sql<{
    enabled: boolean; local_time: string; last_day: string | null; last_outcome: string | null;
    last_message: string | null; last_at: Date | null; updated_at: Date;
  }>`
    select enabled, local_time, last_day, last_outcome, last_message, last_at, updated_at
    from edition_schedule where workspace_id = ${workspaceId}
  `.execute(db)).rows[0];
  yield {
    name: 'schedules.json',
    data: jsonFile({
      schedule: schedule ? {
        enabled: schedule.enabled, localTime: schedule.local_time, lastDay: schedule.last_day,
        lastOutcome: schedule.last_outcome, lastMessage: schedule.last_message,
        lastAt: iso(schedule.last_at), updatedAt: iso(schedule.updated_at),
      } : null,
    }),
  };

  const subscriptions = (await sql<{
    kind: string; platform: string; key: string; scope: string; config: { title?: unknown; url?: unknown; siteUrl?: unknown };
    folder: string | null; folder_order: number; ended_at: Date | null;
  }>`
    select s.kind, s.platform, s.key, s.scope, s.config, sub.folder, sub.folder_order, sub.ended_at
    from subscription sub join source s on s.id = sub.source_id
    left join source_credential c on s.kind = 'capture' and s.key = 'social:' || c.id and c.workspace_id = ${workspaceId}
    left join newsletter_connection n on n.source_id = s.id and n.workspace_id = ${workspaceId}
    where sub.workspace_id = ${workspaceId} and sub.ended_at is null
      and (s.scope = 'shared' or s.owner_workspace_id = ${workspaceId})
      and (s.key not like 'social:%' or c.user_id = ${userId})
      and (n.id is null or n.user_id = ${userId})
    order by sub.folder_order, sub.folder nulls first, sub.created_at, s.id
  `.execute(db)).rows;
  yield {
    name: 'sources.json',
    data: jsonFile({
      subscriptions: subscriptions.map(row => {
        const safeUrl = safeHttpUrl(row.config.url);
        const safeSite = safeHttpUrl(row.config.siteUrl);
        return {
          kind: row.kind,
          platform: row.platform,
          sourceKey: row.kind === 'rss' ? null : row.key,
          scope: row.scope,
          title: typeof row.config.title === 'string' ? row.config.title : null,
          url: safeUrl,
          siteUrl: safeSite,
          folder: row.folder,
          folderOrder: row.folder_order,
        };
      }),
    }),
  };

  const billing = await loadWorkspaceBilling(db, workspaceId, { now });
  yield {
    name: 'billing.json',
    data: jsonFile({
      billing: billing ? {
        state: billing.summary.state,
        word: billing.summary.word,
        plan: billing.plan,
        comped: billing.summary.comped,
        customerId: billing.summary.customerId,
        subscriptionId: billing.summary.subscriptionId,
        subscriptionStatus: billing.summary.subscriptionStatus,
        currentPeriodEnd: iso(billing.summary.currentPeriodEnd),
        cancelAtPeriodEnd: billing.summary.cancelAtPeriodEnd,
        graceEndsAt: iso(billing.summary.graceEndsAt),
        pausedAt: iso(billing.summary.pausedAt),
        deletionWarnedAt: iso(billing.summary.deletionWarnedAt),
        deletionDueAt: iso(billing.summary.deletionDueAt),
        trialEndsAt: iso(billing.summary.trialEndsAt),
        freeUntil: billing.summary.freeUntil,
      } : null,
    }),
  };

  const usage = (await sql<{
    feature: string; model: string; input_tokens: number; output_tokens: number; cost_usd: string | null;
    estimated: boolean; created_at: Date;
  }>`
    select feature, model, input_tokens, output_tokens, cost_usd, estimated, created_at
    from llm_usage where workspace_id = ${workspaceId} order by created_at, id
  `.execute(db)).rows;
  yield {
    name: 'usage.json',
    data: jsonFile({
      usage: usage.map(row => ({
        feature: row.feature, model: row.model, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
        costUsd: row.cost_usd === null ? null : Number(row.cost_usd), estimated: row.estimated, createdAt: iso(row.created_at),
      })),
    }),
  };
}

/** Build a streamed zip of one workspace's data for one member. The caller has already authorized the reader. */
export async function exportAccount(db: Kysely<Database>, workspaceId: string, userId: string, opts: { now?: Date } = {}): Promise<AccountExport> {
  const now = opts.now ?? new Date();
  const workspace = (await sql<{ name: string }>`select name from workspace where id = ${workspaceId}`.execute(db)).rows[0];
  if (!workspace) throw new Error('Workspace not found.');
  const storedZone = (await sql<{ value: unknown }>`select value from workspace_setting
    where workspace_id = ${workspaceId} and key = 'edition.timezone'`.execute(db)).rows[0]?.value ?? 'UTC';
  const timezone = resolveStoredTimezone(storedZone).timezone;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const entries = exportEntries(db, workspaceId, userId, workspace.name, now);
  return {
    fileName: `lightcone-forest-export-${day}.zip`,
    chunks: zipArchive(entries, { now }),
  };
}
