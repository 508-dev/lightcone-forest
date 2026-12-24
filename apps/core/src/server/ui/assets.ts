import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The stylesheet is these files joined in this order and served as one request. Order matters: tokens
 * first, then the base and components every page uses, then one file per area. Each later brief owns one
 * area file (see the header of each file), so briefs never edit the same file.
 */
export const STYLE_FILES = ['tokens.css', 'base.css', 'components.css', 'edition.css', 'today.css', 'manage.css'] as const;
/** The three Newsreader files. Only these names are served; nothing else is read from disk. */
export const FONT_FILES = ['newsreader-text.woff2', 'newsreader-text-italic.woff2', 'newsreader-display.woff2'] as const;

const read = (path: string): Buffer => readFileSync(new URL(path, import.meta.url));

/** Read once at start-up. Reading files is not a build step. */
export const stylesheet: string = STYLE_FILES.map(file => read(`./styles/${file}`).toString('utf8')).join('\n');
export const stylesheetVersion: string = createHash('sha256').update(stylesheet).digest('hex').slice(0, 12);
export const stylesheetHref = `/static/app.css?v=${stylesheetVersion}`;
export const stylesheetEtag = `"${stylesheetVersion}"`;

export const fonts: ReadonlyMap<string, Buffer> = new Map(FONT_FILES.map(file => [file, read(`./fonts/${file}`)]));
/** The small ICO served at /favicon.ico and linked from every page. */
export const favicon: Buffer = read('./favicon.ico');
/** For files whose URL never changes content: fonts by name, the stylesheet by its ?v= hash. */
export const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
