import { JSDOM } from 'jsdom';

/** Inert DOM: scripts and all subresources stay disabled; never follow links. */
export function htmlToText(html: string): string {
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    doc.querySelectorAll('script,style,template,noscript,iframe,object,embed,img,svg,[hidden],[aria-hidden="true"]').forEach((el) => el.remove());
    doc.querySelectorAll('[style]').forEach((el) => {
      if (/display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\D|$)|font-size\s*:\s*0(?:px|pt|em|rem)?\b|max-height\s*:\s*0/i.test(el.getAttribute('style') ?? '')) el.remove();
    });
    doc.querySelectorAll('br,p,div,li,h1,h2,h3,h4,blockquote,tr').forEach((el) => el.append(doc.createTextNode('\n')));
    return (doc.body.textContent ?? '').replace(/[\t\r ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  } finally { dom.window.close(); }
}

export function httpUrl(value: string, base?: string): string | undefined {
  if (!value.trim()) return undefined;
  try {
    const u = new URL(value, base);
    return ['http:', 'https:'].includes(u.protocol) ? u.href : undefined;
  } catch { return undefined; }
}
