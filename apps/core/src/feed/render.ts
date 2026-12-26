import { editionName } from '../edition/day.ts';

export interface EditionForFeed {
  id: string;
  workspace_id: string;
  kind: string;
  period: string;
  title: string | null;
  html: string | null;
  created_at: Date;
}

// Feed and entry ids keep the `urn:great-filter:` namespace on purpose. An Atom id is
// how a feed reader recognises an entry, so renaming it would show every past
// edition again as a new, duplicate entry in every reader.
export function editionUrn(workspaceId: string, kind: string, period: string): string {
  return `urn:great-filter:edition:${workspaceId}:${kind}:${period}`;
}

/** Unwrap one generated details fold, keeping its body and dropping its summary. */
function unwrapDetailsFold(html: string, className: string): string {
  const open = `<details class="${className}">`;
  let out = '';
  let index = 0;
  for (;;) {
    const start = html.indexOf(open, index);
    if (start < 0) return out + html.slice(index);
    out += html.slice(index, start);
    let pos = start + open.length;
    if (html.startsWith('<summary>', pos)) {
      const end = html.indexOf('</summary>', pos);
      if (end < 0) { out += html.slice(start); return out; }
      pos = end + '</summary>'.length;
    }
    let depth = 1;
    const tags = /<\/?details\b[^>]*>/g;
    tags.lastIndex = pos;
    let bodyEnd = -1;
    let closeEnd = -1;
    for (let match = tags.exec(html); match; match = tags.exec(html)) {
      if (match[0].startsWith('</')) {
        depth--;
        if (depth === 0) { bodyEnd = match.index; closeEnd = match.index + match[0].length; break; }
      } else {
        depth++;
      }
    }
    if (bodyEnd < 0) return out + html.slice(start);
    out += html.slice(pos, bodyEnd);
    index = closeEnd;
  }
}

// Feed readers get the edition without its web-only slots: the "Why is this here?" notes and index are
// filled in from the trace on our own page, and as comments they would only be noise. The phone folds
// are opened for feeds: the whole opening and each lead's reactions and quotes stay plain content, and
// the back-to-contents links and preview paragraph are for the web page only.
export function forFeed(html: string | null): string {
  let out = (html ?? '').replace(/<!--lf:[^>]*-->/g, '');
  out = out.replace(/<p class="contents-link">[\s\S]*?<\/p>/g, '');
  out = out.replace(/<p class="opening__text opening__text--peek"[^>]*>[\s\S]*?<\/p>/g, '');
  out = unwrapDetailsFold(out, 'opening__full');
  out = unwrapDetailsFold(out, 'lead-more');
  return out;
}

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderAtom(editions: EditionForFeed[], workspaceId: string): string {
  // The old namespace on purpose, like editionUrn: a new feed id is a new feed to readers.
  const feedId = `urn:great-filter:feed:${workspaceId}`;
  const updated = editions[0]?.created_at.toISOString() ?? new Date(0).toISOString();
  const entries = editions
    .map((edition) => {
      const id = editionUrn(edition.workspace_id, edition.kind, edition.period);
      const title = editionName(edition.kind, edition.period, edition.title);
      const content = forFeed(edition.html);
      return (
        '  <entry>\n' +
        `    <id>${xmlEscape(id)}</id>\n` +
        `    <title>${xmlEscape(title)}</title>\n` +
        `    <updated>${edition.created_at.toISOString()}</updated>\n` +
        `    <content type="html">${xmlEscape(content)}</content>\n` +
        '  </entry>'
      );
    })
    .join('\n');

  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<feed xmlns="http://www.w3.org/2005/Atom">\n' +
    `  <id>${xmlEscape(feedId)}</id>\n` +
    '  <title>Lightcone Forest editions</title>\n' +
    '  <author><name>Lightcone Forest</name></author>\n' +
    `  <updated>${updated}</updated>\n` +
    `${entries}\n` +
    '</feed>\n'
  );
}

export function renderJsonFeed(
  editions: EditionForFeed[],
  workspaceId: string,
): Record<string, unknown> {
  return {
    version: 'https://jsonfeed.org/version/1.1',
    title: 'Lightcone Forest editions',
    items: editions.map((edition) => ({
      id: editionUrn(edition.workspace_id, edition.kind, edition.period),
      title: editionName(edition.kind, edition.period, edition.title),
      content_html: forFeed(edition.html),
      date_published: edition.created_at.toISOString(),
    })),
  };
}
