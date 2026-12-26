import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { applyFilterInTransaction, embedFilterTexts, previewFilter, type ApplyResult } from '../filter/file.ts';
import { FilterError, parseFilter, type FilterFile } from '../filter/schema.ts';
import { canonicalUrl } from '../feeds/canonical.ts';
import { isPersonalFeed } from '../feeds/detect.ts';
import { addFeed } from '../feeds/admin.ts';
import { parseOpml } from '../feeds/opml.ts';
import { QuotaError } from '../quotas.ts';
import { getSetting, setSetting, validateSetting, SETTING_KEYS } from '../edition/settings.ts';
import { readZip, ZipError } from '../archive/zip.ts';
import {
  billingFileSchema, capturesFileSchema, consentFileSchema, editionFileSchema, EXPORT_FORMAT, EXPORT_VERSION, interestsFileSchema, isHttpUrl, manifestSchema,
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
  'newsletters.json', 'social.json', 'settings.json', 'schedules.json', 'sources.json', 'usage.json', 'billing.json',
  'consent.json',
]);

const MAX_JSON_DEPTH = 24;
const MAX_JSON_NODES = 1_000_000;
const MAX_JSON_KEYS = 5_000;

/** Bound recursion, key count and NUL bytes before Zod or PostgreSQL sees untrusted JSON. */
function assertSafeValue(root: unknown, name: string): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (++nodes > MAX_JSON_NODES) throw new ExportImportError(`The file ${name} in this export is too large.`);
    if (depth > MAX_JSON_DEPTH) throw new ExportImportError(`The file ${name} in this export is nested too deeply.`);
    if (typeof value === 'string') {
      if (value.includes('\0')) throw new ExportImportError(`The file ${name} in this export contains a NUL character.`);
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new ExportImportError(`The file ${name} in this export contains an invalid number.`);
      continue;
    }
    if (value && typeof value === 'object') {
      if (Array.isArray(value)) {
        for (const item of value) stack.push({ value: item, depth: depth + 1 });
      } else {
        const entries = Object.entries(value as Record<string, unknown>);
        if (entries.length > MAX_JSON_KEYS) throw new ExportImportError(`The file ${name} in this export has too many keys.`);
        for (const [key, item] of entries) {
          if (key.includes('\0')) throw new ExportImportError(`The file ${name} in this export contains a NUL character.`);
          stack.push({ value: item, depth: depth + 1 });
        }
      }
    }
  }
}

function parseJson(text: Buffer, name: string): unknown {
  let value: unknown;
  try { value = JSON.parse(text.toString('utf8')); }
  catch { throw new ExportImportError(`The file ${name} in this export is not valid JSON.`); }
  assertSafeValue(value, name);
  return value;
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown, name: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || name}: ${issue.message}`).join('; ');
    throw new ExportImportError(`The file ${name} in this export is not valid: ${detail}`);
  }
  return parsed.data;
}

const httpUrlField = z.string().min(1).max(20_000).refine(isHttpUrl, 'URLs must be HTTP or HTTPS.');
const opmlFeedListSchema = z.array(z.object({
  url: httpUrlField,
  title: z.string().max(1_000),
  folder: z.string().max(1_000).nullable(),
  folderOrder: z.number().int().min(0).max(1_000_000),
  siteUrl: httpUrlField.optional(),
  personal: z.boolean().optional(),
})).max(10_000);

const ALLOWED_TAGS = new Set(['h2', 'h3', 'h4', 'h5', 'p', 'ul', 'li', 'blockquote', 'a', 'span', 'details', 'summary',
  'article', 'aside', 'section', 'nav', 'footer', 'div', 'dl', 'dt', 'dd']);
const ALLOWED_CLASSES = new Set(['votes', 'vote', 'vote--less', 'vote--mute', 'sep', 'tune', 'tune__note', 'theme', 'pair', 'count', 'discussion__title', 'brief-section',
  'also', 'among', 'among__grid', 'brief', 'brief__acts', 'brief__meta', 'brief__src', 'brief__sum', 'briefs', 'briefs-wrap', 'btn', 'byline', 'colophon', 'discussion',
  'edition__empty', 'edition__stats', 'lead-more', 'discussion-rest', 'handle', 'inside', 'is-warn', 'kicker', 'label', 'lead', 'models', 'more', 'more-briefs', 'more-line', 'more-line--hn', 'more-line--left', 'network', 'num', 'opening',
  'opening__text', 'opening__text--peek', 'opening__full', 'contents-link', 'posts', 'quote', 'reactions', 'rquote', 'section-title', 'short-leads', 'story', 'story--short', 'story--splash', 'story__foot', 'story__head',
  'story__main', 'story__points', 'story__rail', 'story__summary', 'story__title', 'tag', 'tag--muted', 'tally', 'topic', 'topic__gist', 'topic__meta', 'lead--solo']);
// The ids our renderer gives its landmarks and stories, and nothing else.
const ALLOWED_ID = /^(?:(?:t-)?story-[A-Za-z0-9_-]{1,80}|(?:h-)?brief-[a-z0-9-]{1,80}|front|front-h|in-brief|among|among-h|brief-h|colo-h|inside-h|open-h)$/;
// The slots a stored edition keeps for the web page to fill from its trace. Inert on their own.
const LF_COMMENT = /^lf:(?:edition:[23]|why-index|today|how|why:[0-9a-f-]{36}|why-link:[0-9a-f-]{36})$/;
/** Imported edition HTML is untrusted: keep only the inert tags and attributes our renderer emits. */
export interface EditionHtmlSanitizer {
  sanitize(input: string): string;
  close(): void;
}
export function createEditionHtmlSanitizer(): EditionHtmlSanitizer {
  const dom = new JSDOM('');
  const doc = dom.window.document;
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
          if (tag === 'a' && name === 'href' && /^#[A-Za-z0-9_-]{1,100}$/.test(value)) {
            keep = true;
          } else if (tag === 'a' && name === 'href') {
            try {
              const parsed = new URL(value);
              if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                element.setAttribute('href', parsed.href);
                keep = true;
              }
            } catch { keep = false; }
          } else if (tag === 'a' && name === 'rel') {
            keep = value === 'noopener noreferrer';
          } else if (name === 'class') {
            const tokens = value.trim().split(/\s+/).filter(Boolean);
            if (tokens.length > 0 && tokens.length <= 5 && tokens.every(token => ALLOWED_CLASSES.has(token))) {
              element.setAttribute('class', tokens.join(' '));
              keep = true;
            }
          } else if (name === 'aria-label') {
            keep = value.length <= 400;
          } else if (name === 'aria-labelledby') {
            keep = ALLOWED_ID.test(value);
          } else if (name === 'dir') {
            keep = value === 'auto';
          } else if (name === 'id') {
            keep = ALLOWED_ID.test(value);
          }
          if (!keep) element.removeAttribute(attr.name);
        }
        if (tag === 'a' && element.hasAttribute('href')) element.setAttribute('rel', 'noopener noreferrer');
        clean(element);
      } else if (node.nodeType === 8 && LF_COMMENT.test((node as Comment).data)) {
        continue;
      } else if (node.nodeType !== 3) {
        node.remove();
      }
    }
  };
  return {
    sanitize(input: string): string {
      doc.body.innerHTML = input;
      clean(doc.body);
      const output = doc.body.innerHTML;
      doc.body.innerHTML = '';
      return output;
    },
    close() { dom.window.close(); },
  };
}
export function sanitizeEditionHtml(input: string): string {
  const sanitizer = createEditionHtmlSanitizer();
  try { return sanitizer.sanitize(input); }
  finally { sanitizer.close(); }
}

function validDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  const year = parsed.getUTCFullYear();
  return year >= 1970 && year <= 2100 ? parsed.toISOString() : null;
}

function pgRealArray(values: readonly number[]): string {
  return `{${values.map(value => String(value)).join(',')}}`;
}

interface ValidatedImport {
  manifest: z.infer<typeof manifestSchema>;
  filter: FilterFile;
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
    }, { skip: name => /^editions\/[A-Za-z0-9][A-Za-z0-9._-]*\.html$/.test(name) });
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
  const take = (name: string): Buffer | undefined => {
    const file = files.get(name);
    if (file) files.delete(name);
    return file;
  };
  const manifestFile = take('manifest.json');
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

  const filterFile = take('filter.json');
  if (!filterFile) throw new ExportImportError('This is not a valid export archive: filter.json is missing.');
  let filter: FilterFile;
  try {
    filter = parseFilter(filterFile.toString('utf8')).file;
    assertSafeValue(filter, 'filter.json');
  } catch (error) {
    if (error instanceof ExportImportError) throw error;
    throw new ExportImportError(error instanceof Error ? error.message : 'The filter file in this export is invalid.');
  }

  const opmlFile = take('subscriptions.opml');
  if (!opmlFile) throw new ExportImportError('This is not a valid export archive: subscriptions.opml is missing.');
  let feeds: z.infer<typeof opmlFeedListSchema>;
  try {
    feeds = parseWith(opmlFeedListSchema, parseOpml(opmlFile.toString('utf8')), 'subscriptions.opml');
    assertSafeValue(feeds, 'subscriptions.opml');
  } catch (error) {
    if (error instanceof ExportImportError) throw error;
    throw new ExportImportError('The OPML file in this export is not valid.');
  }

  const votesFile = take('votes.json');
  if (!votesFile) throw new ExportImportError('This is not a valid export archive: votes.json is missing.');
  const votes = parseWith(votesFileSchema, parseJson(votesFile, 'votes.json'), 'votes.json');
  for (const name of ['interests.json', 'captures.json', 'newsletters.json', 'social.json', 'usage.json', 'billing.json', 'consent.json']) {
    const file = take(name);
    if (!file) continue;
    const schema: z.ZodType<unknown> = name === 'interests.json' ? interestsFileSchema
      : name === 'captures.json' ? capturesFileSchema
      : name === 'newsletters.json' ? newslettersFileSchema
      : name === 'social.json' ? socialFileSchema
      : name === 'billing.json' ? billingFileSchema
      : name === 'consent.json' ? consentFileSchema : usageFileSchema;
    parseWith(schema, parseJson(file, name), name);
  }
  const settingsFile = take('settings.json');
  const settings = settingsFile ? parseWith(settingsFileSchema, parseJson(settingsFile, 'settings.json'), 'settings.json') : undefined;
  const schedulesFile = take('schedules.json');
  const schedule = schedulesFile ? parseWith(schedulesFileSchema, parseJson(schedulesFile, 'schedules.json'), 'schedules.json') : undefined;
  const sourcesFile = take('sources.json');
  const sources = sourcesFile ? parseWith(sourcesFileSchema, parseJson(sourcesFile, 'sources.json'), 'sources.json') : undefined;

  // HTML entries were skipped while unzipping; the JSON file carries the HTML and is validated and sanitised here,
  // outside the database transaction, with one reusable JSDOM.
  const editions: EditionFile[] = [];
  const editionNames = [...files.keys()].filter(name => name.startsWith('editions/') && name.endsWith('.json')).sort();
  const sanitizer = createEditionHtmlSanitizer();
  try {
    for (const name of editionNames) {
      const file = take(name)!;
      const edition = parseWith(editionFileSchema, parseJson(file, name), name);
      if (edition.html != null) edition.html = sanitizer.sanitize(edition.html);
      editions.push(edition);
    }
  } finally { sanitizer.close(); }
  return { manifest, filter, feeds, votes, settings, schedule, sources, editions };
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
  // Only derive the canonical URL from the validated item URL; never trust the archive's canonicalUrl field.
  const canonical = canonicalUrl(item.url ?? null);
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
  let applied: ApplyResult | null = null;
  let summary: {
    feeds: number; hnSubscription: boolean; editions: number; settings: number; schedule: boolean; votes: number; recreatedItems: number;
  };
  try {
    summary = await db.transaction().setIsolationLevel('serializable').execute(async trx => {
      const preview = await previewFilter(trx, workspaceId, parsed.filter, 'merge');
      applied = await applyFilterInTransaction(trx, workspaceId, userId, parsed.filter, 'merge', preview.token);
      let feeds = 0;
    for (const feed of parsed.feeds) {
      try {
        await addFeed(trx, workspaceId, feed.url, {
          personal: feed.personal || isPersonalFeed(feed.url),
          folder: feed.folder,
          folderOrder: feed.folderOrder,
          title: feed.title,
          siteUrl: feed.siteUrl,
        });
        feeds++;
      } catch (error) {
        if (!(error instanceof QuotaError)) throw error;
        ignored.push(`feed ${feed.title || feed.url}: ${error.message}`);
      }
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
      await sql`
        insert into edition(workspace_id, kind, period, title, html, trace)
        values (${workspaceId}, ${edition.kind}, ${edition.period}, ${edition.title ?? null}, ${edition.html ?? null},
          ${edition.trace === undefined || edition.trace === null ? null : JSON.stringify(edition.trace)}::jsonb)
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
      const isStory = kind === 'like_story' || kind === 'less_story';
      const themeText = isStory ? null : (vote.themeText ?? null);
      const topic = kind === 'like_topic' || kind === 'less_topic'
        ? (vote.topicEmbedding && vote.topicEmbedding.length ? pgRealArray(vote.topicEmbedding) : null) : null;
      const createdAt = validDate(vote.createdAt);
      const undoneAt = validDate(vote.undoneAt);
      const origin = vote.origin ?? 'edition';
      // Re-importing the same archive must not duplicate votes.
      const duplicate = await sql<{ id: string }>`
        select id from preference_event
        where workspace_id=${workspaceId} and user_id=${userId} and kind=${kind}
          and item_id is not distinct from ${itemId}::uuid and theme_text is not distinct from ${themeText}::text
          and origin=${origin} and undone_at is not distinct from ${undoneAt}::timestamptz
          and (${createdAt}::timestamptz is null or created_at = ${createdAt}::timestamptz)
        limit 1
      `.execute(trx);
      if (duplicate.rows.length) continue;
      await sql`
        insert into preference_event(workspace_id, user_id, kind, item_id, theme_text, topic_embedding, embedding_model, origin, created_at, undone_at)
        values (${workspaceId}, ${userId}, ${kind}, ${itemId}, ${themeText},
          ${topic}::real[], ${topic ? vote.embeddingModel ?? null : null}, ${origin},
          coalesce(${createdAt}::timestamptz, now()), ${undoneAt}::timestamptz)
      `.execute(trx);
      votes++;
    }
    return {
      feeds, hnSubscription, editions, settings: settingsCount, schedule, votes, recreatedItems: recreated.recreated,
    };
    });
  } catch (error) {
    if (error instanceof FilterError) throw new ExportImportError(error.message);
    if (error instanceof ExportImportError) throw error;
    if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
      throw new ExportImportError('This export could not be imported. Nothing was changed.');
    }
    throw error;
  }
  if (!applied) throw new ExportImportError('This export could not be imported.');
  const embedded = await embedFilterTexts(db, workspaceId, parsed.filter, config);
  const result = applied as ApplyResult;
  return {
    restored: {
      filterInterests: result.added + result.changed,
      filterMutes: result.mutesAdded,
      ...summary,
    },
    ignored: [...ignored, ...(embedded ? [] : ['the embedding model was unavailable; it will embed new interests next build'])],
  };
}
