/**
 * Screenshots and checks for the static public site (site/): every page at 360, 768 and 1280 px,
 * light and dark, with the same in-page audit the app harness runs (overflow at 320 and 360,
 * targets, headings, fonts) and the browser's own error log. Serves site/ on a loopback port; needs
 * no database.
 *
 *   pnpm site:screenshots [--run <name>] [--port 47812]
 */
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { launchBidiFirefox } from '../../browser-extension/test/firefox.mjs';
import { AUDIT_WIDTHS, TARGET_CHECK_WIDTH, auditExpression, auditIssues, type PageAudit } from '../src/screenshots/audit.ts';
import { one, parseArgs } from '../src/args.ts';
import { isNavigationAbortError } from '../src/screenshots/network.ts';
import { SITE_TYPES } from '../src/screenshots/site-types.ts';

const SITE = resolve(import.meta.dirname, '../../../site');
const WIDTHS = [360, 768, 1280];

const { flags: args } = parseArgs(process.argv.slice(2));
const run = one(args, 'run') ?? 'site';
const port = Number(one(args, 'port') ?? 47812);
if (!(port >= 47811 && port <= 47819)) throw new Error('use a loopback port from 47811 to 47819');
const outDir = resolve(import.meta.dirname, '../../../var/screenshots', run, 'site');
await mkdir(outDir, { recursive: true });

const server = createServer(async (req, res) => {
  const name = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/^\/+/, '') || 'index.html';
  let file = resolve(SITE, name);
  if (!file.startsWith(SITE + '/')) { res.writeHead(403).end(); return; }
  let body = await readFile(file).catch(() => null);
  // GitHub Pages serves a matching .html file at an extensionless URL.
  if (!body && !extname(file)) {
    file += '.html';
    body = await readFile(file).catch(() => null);
  }
  if (!body) { res.writeHead(404).end('not found'); return; }
  res.writeHead(200, { 'content-type': SITE_TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
});
await new Promise<void>(done => server.listen(port, '127.0.0.1', done));

const pages = (await readdir(SITE, { recursive: true })).map(String).filter(name => name.endsWith('.html')).sort();
const problems: string[] = [];
let shots = 0;
for (const scheme of ['light', 'dark'] as const) {
  const ff = await launchBidiFirefox({ profilePrefix: `lf-site-${scheme}-`, prefs: { 'layout.css.prefers-color-scheme.content-override': scheme === 'dark' ? 0 : 1 } });
  try {
    const { context } = (await ff.bidi('browsingContext.create', { type: 'tab' })) as { context: string };
    let where = '';
    await ff.bidi('session.subscribe', { events: ['log.entryAdded', 'network.fetchError', 'network.responseCompleted'] });
    ff.listeners.add((message: any) => {
      const params = message.params ?? {};
      if (message.method === 'log.entryAdded' && params.level === 'error') problems.push(`${where} ${scheme}: console error: ${String(params.text).slice(0, 200)}`);
      else if (message.method === 'network.fetchError' && !isNavigationAbortError(params.errorText)) problems.push(`${where} ${scheme}: request failed: ${params.request?.url}`);
      else if (message.method === 'network.responseCompleted' && params.response?.status >= 400 && !String(params.request?.url).endsWith('/favicon.ico')) problems.push(`${where} ${scheme}: HTTP ${params.response.status} ${params.request?.url}`);
    });
    for (const page of pages) {
      where = page;
      await ff.setViewport(context, WIDTHS[0]!, 900, 1);
      const route = page === 'fetch.html' || /^(?:terms|privacy)\/history\.html$/.test(page)
        ? page.slice(0, -5) : page;
      await ff.navigate(context, `http://127.0.0.1:${port}/${route}`);
      // Lazy images are only fetched near the viewport; a full-page capture needs them all.
      await ff.value(context, `(async () => { for (const img of document.querySelectorAll('img[loading=lazy]')) { img.loading = 'eager'; await img.decode().catch(() => {}); } })()`);
      for (const width of AUDIT_WIDTHS) {
        await ff.setViewport(context, width, 900, 1);
        const audit = await ff.value<PageAudit>(context, auditExpression(width === TARGET_CHECK_WIDTH));
        for (const issue of auditIssues(audit)) problems.push(`${page} ${scheme}: ${issue}`);
      }
      for (const width of WIDTHS) {
        await ff.setViewport(context, width, 900, 1);
        await writeFile(join(outDir, `${page.replace(/\.html$/, '').replaceAll('/', '--')}--${width}--${scheme}.png`), await ff.screenshot(context, { origin: 'document' }));
        shots++;
      }
    }
  } finally {
    await ff.close();
  }
}
server.close();
console.log(JSON.stringify({ outDir, shots, problems }, null, 2));
process.exit(problems.length ? 1 : 0);
