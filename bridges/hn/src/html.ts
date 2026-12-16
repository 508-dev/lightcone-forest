// Convert HN's limited HTML (used in comments and text posts) to plain text.
// This is intentionally small and conservative: HN comments can contain <p>,
// <a>, <i>, <code>, <pre>, <blockquote> and HTML entities, nothing exotic.

const BLOCK_TAGS = /<\/(p|div|pre|blockquote|li|h[1-6]|tr)>/gi;
const BREAK_TAGS = /<br\s*\/?>/gi;

function decodeEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#x2F;/g, '/')
    .replace(/&#x3D;/g, '=')
    .replace(/&nbsp;/g, ' ');
}

export function htmlToText(html: string): string {
  const decoded = decodeEntities(
    html
      .replace(BREAK_TAGS, '\n')
      .replace(BLOCK_TAGS, '\n')
      .replace(/<[^>]*>/g, ''),
  );
  return decoded
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
