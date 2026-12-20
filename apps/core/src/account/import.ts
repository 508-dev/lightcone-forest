import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { applyFilter, previewFilterReadOnly } from '../filter/file.ts';
import { parseFilter } from '../filter/schema.ts';
import { canonicalUrl } from '../feeds/canonical.ts';
import { isPersonalFeed } from '../feeds/detect.ts';
import { addFeed } from '../feeds/admin.ts';
import { parseOpml } from '../feeds/opml.ts';
import { getSetting, setSetting, validateSetting, SETTING_KEYS } from '../edition/settings.ts';
import { readZip, ZipError } from '../archive/zip.ts';
import {
  capturesFileSchema, editionFileSchema, EXPORT_FORMAT, EXPORT_VERSION, interestsFileSchema, manifestSchema,
  newslettersFileSchema, schedulesFileSchema, settingsFileSchema, socialFileSchema, sourcesFileSchema, usageFileSchema,
  votesFileSchema, type EditionFile,
} from './export-schema.ts';

export const MAX_IMPORT_ZIP_BYTES = 64 * 1024 * 1024;
export const MAX_IMPORT_REQUEST_BYTES = MAX_IMPORT_ZIP_BYTES + 1024 * 1024;
const MAX_IMPORT_ENTRIES = 5_000;
const MAX_IMPORT_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_TOTAL_BYTES = 256 * 1024 * 1024;

export class ExportImportError extends Error {}

const KNOWN_FILES = new Set([
  'manifest.json', 'filter.json', 'subscriptions.opml', 'votes.json', 'interests.json', 'captures.json',
  'newsletters.json', 'social.json', 'settings.json', 'schedules.json', 'sources.json', 'usage.json',
]);

function parseJson(text: Buffer, name: string): unknown {
  try { return JSON.parse(text.toString('utf8')); }
  catch { throw new ExportImportError(`The file ${name} in this export is not valid JSON.`); }
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown, name: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || name}: ${issue.message}`).join('; ');
    throw new ExportImportError(`The file ${name} in this export is not valid: ${detail}`);
  }
  return parsed.data;
}

const opmlFeedListSchema = z.array(z.object({
  url: z.string().min(1).max(20_000).url().refine(url => {
    try { return ['http:', 'https:'].includes(new URL(url).protocol); } catch { return false; }
  }, 'Feed URLs must be HTTP or HTTPS.'),
  title: z.string().max(1_000),
  folder: z.string().max(1_000).nullable(),
  folderOrder: z.number().int().min(0).max(1_000_000),
  siteUrl: z.string().max(20_000).url().optional(),
  personal: z.boolean().optional(),
})).max(10_000);

const ALLOWED_TAGS = new Set(['h2', 'h3', 'p', 'ul', 'li', 'blockquote', 'a', 'span']);
/** Imported edition HTML is untrusted: keep only the inert tags and attributes our renderer emits. */
export function sanitizeEditionHtml(input: string): string {
  const dom = new JSDOM('');
  try {
    const doc = dom.window.document;
    doc.body.innerHTML = input;
    const clean = (parent: Element) => {
      for (const node of [...parent.childNodes]) {
        if (node.nodeType === 1) {
          const element = node as Element;
          const tag = element.tagName.toLowerCase();
          if (!ALLOWED_TAGS.has(tag)) { element.remove(); continue; }
          for (const attr of [...element.attributes]) {
            const name = attr.name.toLowerCase();
            const value = attr.value;
            let keep = false;
            if (tag === 'a' && name === 'href') {
              try { keep = ['http:', 'https:'].includes(new URL(value).protocol); } catch { keep = false; }
            } else if (tag === 'a' && name === 'rel') {
              keep = value === 'noopener noreferrer';
            } else if (name === 'class') {
              keep = /^[A-Za-z0-9 _-]{1,100}$/.test(value);
            } else if (name === 'id') {
              keep = /^[A-Za-z0-9_-]{1,100}$/.test(value);
            }
            if (!keep) element.removeAttribute(attr.name);
          }
          if (tag === 'a' && element.hasAttribute('href')) element.setAttribute('rel', 'noopener noreferrer');
          clean(element);
        } else if (node.nodeType !== 3) {
          node.remove();
        }
      }
    };
    clean(doc.body);
    return doc.body.innerHTML;
  } finally { dom.window.close(); }
}

function validDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function pgRealArray(values: readonly number[]): string {
  return `{${values.map(value => String(value)).join(',')}}`;
}

interface ValidatedImport {
  manifest: z.infer<typeof manifestSchema>;
  filterText: string;
  feeds: z.infer<typeof opmlFeedListSchema>;
  votes: z.infer<typeof votesFileSchema>;
  settings?: z.infer<typeof settingsFileSchema>;
  schedule?: z.infer<typeof schedulesFileSchema>;
  sources?: z.infer<typeof sourcesFileSchema>;
  editions: EditionFile[];
}

function validateArchive(zip: Buffer): ValidatedImport {
  let files: Map<string, Buffer>;
  try {
    files = readZip(zip, {
      maxZipBytes: MAX_IMPORT_ZIP_BYTES,
      maxEntries: MAX_IMPORT_ENTRIES,
      maxEntryBytes: MAX_IMPORT_ENTRY_BYTES,
      maxTotalBytes: MAX_IMPORT_TOTAL_BYTES,
    });
  } catch (error) {
    if (error instanceof ZipError) throw new ExportImportError(error.message);
    throw new ExportImportError('This is not a valid export archive.');
  }
  for (const name of files.keys()) {
    if (KNOWN_FILES.has(name)) continue;
    if (!/^editions\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:html|json)$/.test(name)) {
      throw new ExportImportError('This export contains an unknown file.');
    }
  }
  const manifestFile = files.get('manifest.json');
  if (!manifestFile) throw new ExportImportError('This is not a valid export archive: manifest.json is missing.');
  const manifestRaw = parseJson(manifestFile, 'manifest.json');
  if (!manifestRaw || typeof manifestRaw !== 'object' || Array.isArray(manifestRaw)) {
    throw new ExportImportError('This is not a valid export archive.');
  }
  const rawRecord = manifestRaw as Record<string, unknown>;
  if (rawRecord.format !== EXPORT_FORMAT || rawRecord.version !== EXPORT_VERSION) {
    throw new ExportImportError('This export format or version is not supported.');
  }
  const manifest = parseWith(manifestSchema, manifestRaw, 'manifest.json');

  const filterFile = files.get('filter.json');
  if (!filterFile) throw new ExportImportError('This is not a valid export archive: filter.json is missing.');
  const filterText = filterFile.toString('utf8');
  try { parseFilter(filterText); }
  catch (error) { throw new ExportImportError(error instanceof Error ? error.message : 'The filter file in this export is invalid.'); }

  const opmlFile = files.get('subscriptions.opml');
  if (!opmlFile) throw new ExportImportError('This is not a valid export archive: subscriptions.opml is missing.');
  let feeds: z.infer<typeof opmlFeedListSchema>;
  try {
    feeds = parseWith(opmlFeedListSchema, parseOpml(opmlFile.toString('utf8')), 'subscriptions.opml');
  } catch (error) {
    if (error instanceof ExportImportError) throw error;
    throw new ExportImportError('The OPML file in this export is not valid.');
  }

  const votesFile = files.get('votes.json');
  if (!votesFile) throw new ExportImportError('This is not a valid export archive: votes.json is missing.');
  const votes = parseWith(votesFileSchema, parseJson(votesFile, 'votes.json'), 'votes.json');
  for (const name of ['interests.json', 'captures.json', 'newsletters.json', 'social.json', 'usage.json']) {
    const file = files.get(name);
    if (!file) continue;
    const schema: z.ZodType<unknown> = name === 'interests.json' ? interestsFileSchema
      : name === 'captures.json' ? capturesFileSchema
      : name === 'newsletters.json' ? newslettersFileSchema
      : name === 'social.json' ? socialFileSchema : usageFileSchema;
    parseWith(schema, parseJson(file, name), name);
  }
  const settingsFile = files.get('settings.json');
  const settings = settingsFile ? parseWith(settingsFileSchema, parseJson(settingsFile, 'settings.json'), 'settings.json') : undefined;
  const schedulesFile = files.get('schedules.json');
  const schedule = schedulesFile ? parseWith(schedulesFileSchema, parseJson(schedulesFile, 'schedules.json'), 'schedules.json') : undefined;
  const sourcesFile = files.get('sources.json');
  const sources = sourcesFile ? parseWith(sourcesFileSchema, parseJson(sourcesFile, 'sources.json'), 'sources.json') : undefined;

  const editions: EditionFile[] = [];
  const editionNames = [...files.keys()].filter(name => name.startsWith('editions/') && name.endsWith('.json')).sort();
  for (const name of editionNames) {
    editions.push(parseWith(editionFileSchema, parseJson(files.get(name)!, name), name));
  }
  return { manifest, filterText, feeds, votes, settings, schedule, sources, editions };
}

function hashKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function ensureImportSource(trx: Kysely<Database>, workspaceId: string): Promise<string> {
  const existing = (await sql<{ id: string }>`
    select id from source where scope='personal' and owner_workspace_id=${workspaceId} and key='import:votes'
  `.execute(trx)).rows[0];
  if (existing) return existing.id;
  await sql`insert into source(kind,platform,key,scope,owner_workspace_id,config)
    values('import','import','import:votes','personal',${workspaceId},'{"title":"Imported votes"}'::jsonb)
    on conflict (owner_workspace_id,key) where scope='personal' do nothing`.execute(trx);
  return (await sql<{ id: string }>`
    select id from source where scope='personal' and owner_workspace_id=${workspaceId} and key='import:votes'
  `.execute(trx)).rows[0]!.id;
}

async function matchOrCreateItem(
  trx: Kysely<Database>, workspaceId: string, item: NonNullable<z.infer<typeof votesFileSchema>['votes'][number]['item']>,
  existing: Map<string, string>, importedCounts: { recreated: number },
): Promise<string | null> {
  const canonical = item.canonicalUrl ?? canonicalUrl(item.url ?? null);
  if (!canonical && !item.url) return null;
  const key = canonical ?? item.url!;
  const found = existing.get(key);
  if (found) return found;
  const sourceId = await ensureImportSource(trx, workspaceId);
  const sourceItemId = `import:${hashKey(key)}`;
  const sourcePlatform = (item.sourcePlatform ?? 'rss').slice(0, 100);
  const type = (item.type ?? 'article').slice(0, 100);
  const published = validDate(item.publishedAt);
  const inserted = (await sql<{ id: string; inserted: boolean }>`
    insert into item(source_id, source_platform, source_item_id, type, url, title, published_at, owner_workspace_id, raw)
    values(${sourceId}, ${sourcePlatform}, ${sourceItemId}, ${type}, ${item.url ?? null}, ${item.title ?? null},
      ${published}, ${workspaceId}, '{"imported":true}'::jsonb)
    on conflict(source_id, source_item_id) do update set title=coalesce(excluded.title, item.title)
    returning id, (xmax = 0) as inserted
  `.execute(trx)).rows[0]!;
  existing.set(key, inserted.id);
  if (canonical) existing.set(canonical, inserted.id);
  if (inserted.inserted) importedCounts.recreated++;
  return inserted.id;
}

export interface ImportSummary {
  restored: {
    filterInterests: number; filterMutes: number; feeds: number; votes: number; recreatedItems: number;
    editions: number; settings: number; schedule: boolean; hnSubscription: boolean;
  };
  ignored: string[];
}

/** Validate and import a version 1 export into one workspace as lf_system, after the caller authorizes it. */
export async function importAccountExport(
  db: Kysely<Database>, workspaceId: string, userId: string, zip: Buffer, config: EnrichConfig,
): Promise<ImportSummary> {
  const parsed = validateArchive(zip);
  const ignored: string[] = [];
  const preview = await previewFilterReadOnly(db, workspaceId, parseFilter(parsed.filterText).file, 'merge');
  const applied = await applyFilter(db, workspaceId, userId, parseFilter(parsed.filterText).file, 'merge', preview.token, config);

  const summary = await db.transaction().execute(async trx => {
    let feeds = 0;
    for (const feed of parsed.feeds) {
      await addFeed(trx, workspaceId, feed.url, {
        personal: feed.personal || isPersonalFeed(feed.url),
        folder: feed.folder,
        folderOrder: feed.folderOrder,
        title: feed.title,
        siteUrl: feed.siteUrl,
      });
      feeds++;
    }

    let hnSubscription = false;
    if (parsed.sources?.subscriptions.some(s => s.kind === 'hn' && s.platform === 'hacker-news')) {
      const source = (await sql<{ id: string }>`
        insert into source(kind, platform, key, scope) values ('hn', 'hacker-news', 'hn:front', 'shared')
        on conflict(key) where scope='shared' do update set updated_at=now() returning id
      `.execute(trx)).rows[0]!;
      await sql`insert into subscription(workspace_id, source_id) values (${workspaceId}, ${source.id})
        on conflict(workspace_id, source_id) do update set ended_at=null`.execute(trx);
      hnSubscription = true;
    }

    let editions = 0;
    for (const edition of parsed.editions) {
      const html = edition.html == null ? null : sanitizeEditionHtml(edition.html);
      await sql`
        insert into edition(workspace_id, kind, period, title, html, trace)
        values (${workspaceId}, ${edition.kind}, ${edition.period}, ${edition.title ?? null}, ${html},
          ${edition.trace === undefined ? null : JSON.stringify(edition.trace)}::jsonb)
        on conflict(workspace_id, kind, period) do update set
          title=excluded.title, html=excluded.html, trace=excluded.trace, updated_at=now()
      `.execute(trx);
      editions++;
    }

    let settingsCount = 0;
    for (const [key, value] of Object.entries(parsed.settings?.settings ?? {})) {
      if (!SETTING_KEYS.includes(key)) { ignored.push(`setting ${key}`); continue; }
      const checked = validateSetting(key, value);
      if (!checked.ok) { ignored.push(`setting ${key}`); continue; }
      if (JSON.stringify(await getSetting(trx, workspaceId, key)) !== JSON.stringify(checked.value)) {
        await setSetting(trx, workspaceId, key, value);
        settingsCount++;
      }
    }

    let schedule = false;
    const savedSchedule = parsed.schedule?.schedule;
    if (savedSchedule) {
      await sql`
        insert into edition_schedule(workspace_id, enabled, local_time, updated_by)
        values (${workspaceId}, ${savedSchedule.enabled}, ${savedSchedule.localTime}, ${userId})
        on conflict(workspace_id) do update set enabled=excluded.enabled, local_time=excluded.local_time,
          updated_by=excluded.updated_by, updated_at=now()
      `.execute(trx);
      schedule = true;
    }

    // Match or recreate the items votes point at.
    const existingItems = new Map<string, string>();
    const visible = (await sql<{ id: string; url: string | null }>`
      select i.id, i.url from item i join source s on s.id=i.source_id
      where i.url is not null and (
        i.owner_workspace_id = ${workspaceId}
        or (s.scope='shared' and exists(select 1 from subscription sub
          where sub.workspace_id=${workspaceId} and sub.source_id=s.id and sub.ended_at is null))
      )
      order by i.created_at, i.id
    `.execute(trx)).rows;
    for (const row of visible) {
      const key = canonicalUrl(row.url) ?? row.url!;
      if (!existingItems.has(key)) existingItems.set(key, row.id);
    }
    const recreated = { recreated: 0 };
    let votes = 0;
    for (const vote of parsed.votes.votes) {
      let kind = vote.kind;
      let itemId: string | null = null;
      if (kind === 'like_story' || kind === 'less_story') {
        if (!vote.item) { ignored.push('a story vote without its item'); continue; }
        itemId = await matchOrCreateItem(trx, workspaceId, vote.item, existingItems, recreated);
        if (!itemId) { ignored.push('a story vote without a usable item'); continue; }
      } else if (kind === 'mute_topic') {
        // The filter import already restores active topic mutes as text mutes.
        continue;
      } else if ((kind === 'like_topic' || kind === 'less_topic') && (!vote.topicEmbedding || vote.topicEmbedding.length === 0)) {
        if (!vote.themeText) { ignored.push('a topic vote without its topic'); continue; }
        kind = kind === 'like_topic' ? 'like_theme' : 'less_theme';
      }
      if (kind !== 'like_story' && kind !== 'less_story' && !vote.themeText) {
        ignored.push('a theme vote without its theme');
        continue;
      }
      const topic = kind === 'like_topic' || kind === 'less_topic'
        ? (vote.topicEmbedding && vote.topicEmbedding.length ? pgRealArray(vote.topicEmbedding) : null) : null;
      const createdAt = validDate(vote.createdAt);
      const undoneAt = validDate(vote.undoneAt);
      await sql`
        insert into preference_event(workspace_id, user_id, kind, item_id, theme_text, topic_embedding, embedding_model, origin, created_at, undone_at)
        values (${workspaceId}, ${userId}, ${kind}, ${itemId}, ${vote.themeText ?? null},
          ${topic}::real[], ${topic ? vote.embeddingModel ?? null : null}, ${vote.origin ?? 'edition'},
          coalesce(${createdAt}::timestamptz, now()), ${undoneAt}::timestamptz)
      `.execute(trx);
      votes++;
    }
    return {
      feeds, hnSubscription, editions, settings: settingsCount, schedule, votes, recreatedItems: recreated.recreated,
    };
  });

  return {
    restored: {
      filterInterests: applied.added + applied.changed,
      filterMutes: applied.mutesAdded,
      ...summary,
    },
    ignored: [...ignored, ...(applied.embedded ? [] : ['the embedding model was unavailable; it will embed new interests next build'])],
  };
}
