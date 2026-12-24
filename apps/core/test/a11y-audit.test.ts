import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { launchBidiFirefox, type BidiFirefoxSession } from '../../browser-extension/test/firefox.mjs';
import { auditExpression, auditIssues, type PageAudit } from '../src/screenshots/audit.ts';

const BASE_CSS = `
  body { margin: 8px; }
  .control { display: inline-block; box-sizing: border-box; min-width: 48px; min-height: 48px; padding: 8px; }
  :focus-visible { outline: 3px solid #b00; outline-offset: 2px; }
  input.control, select.control, textarea.control { min-width: 48px; min-height: 48px; box-sizing: border-box; }
`;

function fixture(body: string, options: { lang?: string | null; css?: string } = {}): string {
  const lang = options.lang === null ? '' : ` lang="${options.lang ?? 'en'}"`;
  return `<!doctype html><html${lang}><head><meta charset="utf-8"><style>${BASE_CSS}${options.css ?? ''}</style></head><body>${body}</body></html>`;
}

function page(body: string, options: { lang?: string | null; css?: string } = {}): string {
  return fixture(`<main><h1>Fixture page</h1>${body}</main>`, options);
}

const IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

describe('accessibility checks on fixture pages', () => {
  let firefox: BidiFirefoxSession;
  let context: string;

  before(async () => {
    firefox = await launchBidiFirefox({ profilePrefix: 'lf-a11y-fixtures-' });
    ({ context } = (await firefox.bidi('browsingContext.create', { type: 'tab' })) as { context: string });
    await firefox.setViewport(context, 360, 900, 1);
  });

  after(async () => {
    await firefox?.close();
  });

  async function issuesFor(html: string): Promise<string[]> {
    const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    await firefox.navigate(context, url);
    const audit = await firefox.value<PageAudit>(context, auditExpression(true));
    return auditIssues(audit);
  }

  async function expectFailure(failing: string, passing: string, expected: RegExp): Promise<void> {
    const failIssues = await issuesFor(failing);
    assert.ok(
      failIssues.some((issue) => expected.test(issue)),
      `expected a failure matching ${expected}; got: ${failIssues.join('; ') || '(none)'}`,
    );
    const passIssues = await issuesFor(passing);
    assert.deepEqual(passIssues, [], `passing fixture should have no issues, got: ${passIssues.join('; ')}`);
  }

  it('form controls have accessible names', async () => {
    await expectFailure(
      page('<input class="control" id="name" type="text">'),
      page('<label for="name">Name</label><input class="control" id="name" type="text">'),
      /unlabeled control/,
    );
  });

  it('images have alt text', async () => {
    await expectFailure(
      page(`<img src="${IMG}" width="16" height="16">`),
      page(`<img src="${IMG}" width="16" height="16" alt="">`),
      /image missing alt/,
    );
  });

  it('links and buttons have discernible text', async () => {
    await expectFailure(
      page('<a class="control" href="#x"></a><button class="control"><svg width="16" height="16" aria-hidden="true"></svg></button>'),
      page('<a class="control" href="#x">Home</a><button class="control">Go</button>'),
      /link or button has no discernible text/,
    );
  });

  it('there is one main landmark', async () => {
    await expectFailure(
      fixture('<h1>Fixture page</h1><button class="control">Go</button>'),
      page('<button class="control">Go</button>'),
      /landmark: expected one main landmark/,
    );
    await expectFailure(
      page('<main><h2>Second</h2></main>'),
      page(''),
      /landmark: expected one main landmark/,
    );
  });

  it('there is one h1 and no skipped heading levels', async () => {
    await expectFailure(
      fixture('<main><p>No h1, no heading</p></main>'),
      page('<h2>Section</h2>'),
      /expected one h1/,
    );
    await expectFailure(
      fixture('<main><h1>One</h1><h1>Two</h1></main>'),
      page(''),
      /expected one h1/,
    );
    await expectFailure(
      page('<h3>Skips h2</h3>'),
      page('<h2>Section</h2><h3>Subsection</h3>'),
      /h1 then h3/,
    );
  });

  it('lang is set on the html element', async () => {
    await expectFailure(
      page('', { lang: null }),
      page(''),
      /lang attribute/,
    );
  });

  it('ids are unique', async () => {
    await expectFailure(
      page('<p id="same">One</p><p id="same">Two</p>'),
      page('<p id="one">One</p><p id="two">Two</p>'),
      /duplicate id: same/,
    );
  });

  it('aria-labelledby points at an id that exists', async () => {
    await expectFailure(
      page('<div aria-labelledby="missing">Text</div>'),
      page('<h2 id="label">Title</h2><div aria-labelledby="label">Text</div>'),
      /broken reference: aria-labelledby points at missing #missing/,
    );
  });

  it('aria-describedby points at an id that exists', async () => {
    await expectFailure(
      page('<input class="control" type="text" aria-label="Name" aria-describedby="missing">'),
      page('<input class="control" type="text" aria-label="Name" aria-describedby="help"><span id="help">Help</span>'),
      /broken reference: aria-describedby points at missing #missing/,
    );
  });

  it('label for points at an id that exists', async () => {
    await expectFailure(
      page('<label for="missing">Name</label><input class="control" type="text" aria-label="Name">'),
      page('<label for="name">Name</label><input class="control" id="name" type="text">'),
      /broken reference: for points at missing #missing/,
    );
  });

  it('interactive elements are reachable by keyboard', async () => {
    await expectFailure(
      page('<button class="control" tabindex="-1">Go</button>'),
      page('<button class="control">Go</button>'),
      /not reachable by keyboard/,
    );
  });

  it('interactive elements have a visible focus style', async () => {
    await expectFailure(
      page('<button class="control">Go</button>', { css: '*:focus { outline: none !important; box-shadow: none !important; }' }),
      page('<button class="control">Go</button>'),
      /no visible focus style/,
    );
  });

  it('does not count a static ancestor shadow or outline as a focus style', async () => {
    await expectFailure(
      page('<div class="card"><button class="control">Go</button></div>', {
        css: '.card { box-shadow: 0 2px 8px #000; } *:focus { outline: none !important; box-shadow: none !important; }',
      }),
      page('<button class="control">Go</button>'),
      /no visible focus style/,
    );
    await expectFailure(
      page('<div class="card"><button class="control">Go</button></div>', {
        css: '.card { outline: 3px solid #b00; } *:focus { outline: none !important; box-shadow: none !important; }',
      }),
      page('<button class="control">Go</button>'),
      /no visible focus style/,
    );
  });

  it('includes visually hidden controls such as skip links in the focus check', async () => {
    await expectFailure(
      page('<a class="skip control" href="#main">Skip to content</a>', {
        css: '.skip { position: absolute; left: -9999px; } .skip:focus { left: 8px; } *:focus { outline: none !important; box-shadow: none !important; }',
      }),
      page('<a class="skip control" href="#main">Skip to content</a>', {
        css: '.skip { position: absolute; left: -9999px; } .skip:focus { left: 8px; }',
      }),
      /no visible focus style/,
    );
    await expectFailure(
      page('<label class="choice"><input class="hidden-input" type="checkbox" aria-label="Choice"><span>Choice</span></label>', {
        css: '.hidden-input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; } *:focus { outline: none !important; box-shadow: none !important; }',
      }),
      page('<label class="choice"><input class="hidden-input" type="checkbox" aria-label="Choice"><span>Choice</span></label>', {
        css: '.hidden-input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; } .hidden-input:focus-visible + span { outline: 3px solid #b00; outline-offset: 2px; }',
      }),
      /no visible focus style/,
    );
  });

  it('touch targets are at least 24 px, with the inline-link exception', async () => {
    await expectFailure(
      page('<button class="tiny">x</button>', { css: '.tiny { display: inline-block; width: 16px; height: 16px; min-width: 0; min-height: 0; padding: 0; }' }),
      page('<button class="control">x</button><p>Read <a href="#more">more</a> in this sentence.</p>'),
      /small target/,
    );
  });

  it('content does not overflow the viewport', async () => {
    await expectFailure(
      page('<div class="wide">Wide</div>', { css: '.wide { width: 500px; height: 10px; }' }),
      page('<p>Fits.</p>'),
      /overflow/,
    );
  });
});
