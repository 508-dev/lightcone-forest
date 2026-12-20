import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { parseXml } from './parse.ts';
import { addFeed } from './admin.ts';
import { isPersonalFeed } from './detect.ts';
import { QuotaError } from '../quotas.ts';
export interface OpmlFeed { url: string; title: string; folder: string | null; folderOrder: number; siteUrl?: string; personal?: boolean }
export function parseOpml(xml: string): OpmlFeed[] {
  const doc = parseXml(xml) as {opml?: {body?: {outline?: unknown}}};
  if (!doc.opml?.body) throw new Error('invalid OPML');
  const feeds: OpmlFeed[] = []; const folders = new Map<string,number>();
  function walk(value: unknown, parents: string[]) {
    for (const v of value == null ? [] : Array.isArray(value) ? value : [value]) {
      const o = v as Record<string,unknown>;
      const title = String(o['@_title'] ?? o['@_text'] ?? '');
      const url = o['@_xmlUrl'];
      const path = typeof url === 'string' ? parents : [...parents,title].filter(Boolean);
      const folder = path.join(' / ') || null;
      if (!folders.has(folder ?? '')) folders.set(folder ?? '',folders.size);
      if (typeof url === 'string') feeds.push({url,title,folder,folderOrder:folders.get(folder ?? '')!,siteUrl:typeof o['@_htmlUrl'] === 'string' ? o['@_htmlUrl'] : undefined,
        ...(o['@_lfPersonal'] === 'true' || o['@_lfPersonal'] === true ? { personal: true } : {})});
      walk(o.outline,path);
    }
  }
  walk(doc.opml.body.outline,[]);
  return feeds;
}
export async function importOpml(db: Kysely<Database>, workspace: string, xml: string, personal = false): Promise<{imported:number; skipped:Array<{title:string; url:string; reason:string}>}> {
  const feeds = parseOpml(xml);
  const skipped: Array<{title:string; url:string; reason:string}> = [];
  let imported = 0;
  for (const feed of feeds) {
    try {
      await addFeed(db,workspace,feed.url,{...feed,personal:personal || Boolean(feed.personal)});
      imported++;
    } catch (error) {
      if (error instanceof QuotaError) skipped.push({ title: feed.title || feed.url, url: feed.url, reason: error.message });
      else throw error;
    }
  }
  return {imported, skipped};
}

/** Shared import orchestration. The UI supplies its authorized add operation so
 * each row can report a failure without aborting unrelated subscriptions. */
export async function importOpmlReport(xml: string, add: (feed: OpmlFeed) => Promise<string>): Promise<Array<{title: string; status: string}>> {
  const feeds = parseOpml(xml);
  const results: Array<{title: string; status: string}> = [];
  for (const feed of feeds) {
    try { results.push({title: feed.title || 'Untitled feed', status: await add(feed)}); }
    catch (error) {
      results.push({title: feed.title || 'Untitled feed', status: error instanceof QuotaError ? `Skipped: ${error.message}` : 'Failed: check the feed URL and try again.'});
    }
  }
  return results;
}

// M9: OPML export, the inverse of parseOpml. Folder outlines in the reader's order, feeds within them.
/** XML 1.0 forbids most control characters even when escaped; attribute newlines would be normalized away anyway. */
function xmlAttr(value: string): string {
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g, '').replace(/[\t\n\r]+/g, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
const httpOnly = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null; } catch { return null; }
};
/** Remove credentials from a feed URL: user info and token-like query parameters. */
export function stripFeedCredentials(value: string): string {
  const url = new URL(value);
  url.username = '';
  url.password = '';
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/token|key|auth|secret|sig|session|uid|user|pass/i.test(key)) url.searchParams.delete(key);
  }
  return url.href;
}
export interface OpmlExport { xml: string; feeds: number; skipped: number }
/**
 * The workspace's subscribed RSS and Atom feeds as OPML 2.0, with their folders and titles. Newsletters, Reddit
 * captures, social accounts and Hacker News are not feeds and never appear. Feeds the reader marked personal stay out
 * unless they ask (`includePersonal`): a personal feed's URL may hold a secret no heuristic can see. Even then, a feed
 * whose URL carries a credential (user info, or a token-like query parameter, by the same test that marks such feeds
 * personal) is left out and counted, because an OPML file is meant to be shared. Account export sets
 * `removeCredentials` instead: personal feeds are included and credentials are stripped from their URLs.
 */
export async function exportOpml(db: Kysely<Database>, workspace: string,
  opts: { includePersonal?: boolean; removeCredentials?: boolean; now?: Date } = {}): Promise<OpmlExport> {
  const now = opts.now ?? new Date();
  const rows = (await sql<{ config: { url?: unknown; title?: unknown; siteUrl?: unknown }; folder: string | null; scope: string }>`
    select s.config, sub.folder, s.scope from subscription sub join source s on s.id=sub.source_id
    where sub.workspace_id=${workspace} and sub.ended_at is null and s.kind='rss' and s.platform='rss'
      and (s.scope='shared' or s.owner_workspace_id=${workspace})
    order by sub.folder_order, sub.folder nulls first, sub.created_at, s.id`.execute(db)).rows;
  const groups = new Map<string, string[]>();
  let feeds = 0, skipped = 0;
  for (const row of rows) {
    const url = httpOnly(row.config.url);
    if (!url) { skipped++; continue; }
    if (!opts.removeCredentials && (isPersonalFeed(url) || (row.scope !== 'shared' && !opts.includePersonal))) { skipped++; continue; }
    if (opts.removeCredentials && row.scope !== 'shared' && !opts.includePersonal) { skipped++; continue; }
    const exportUrl = opts.removeCredentials ? stripFeedCredentials(url) : url;
    const title = xmlAttr(typeof row.config.title === 'string' && row.config.title.trim() ? row.config.title : new URL(url).hostname);
    const rawSite = httpOnly(row.config.siteUrl);
    const site = rawSite && opts.removeCredentials ? httpOnly(stripFeedCredentials(rawSite)) : rawSite;
    const personalAttr = row.scope === 'personal' ? ' lfPersonal="true"' : '';
    const line = `<outline type="rss" text="${title}" title="${title}" xmlUrl="${xmlAttr(exportUrl)}"${site ? ` htmlUrl="${xmlAttr(site)}"` : ''}${personalAttr}/>`;
    const folder = row.folder?.trim() ? row.folder : '';
    groups.set(folder, [...groups.get(folder) ?? [], line]);
    feeds++;
  }
  const body = [...groups].flatMap(([folder, lines]) => folder
    ? [`    <outline text="${xmlAttr(folder)}" title="${xmlAttr(folder)}">`, ...lines.map(l => `      ${l}`), '    </outline>']
    : lines.map(l => `    ${l}`));
  const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">', '  <head>', '    <title>Lightcone Forest feeds</title>',
    `    <dateCreated>${now.toUTCString()}</dateCreated>`, '  </head>', '  <body>', ...body, '  </body>', '</opml>', ''].join('\n');
  return { xml, feeds, skipped };
}
