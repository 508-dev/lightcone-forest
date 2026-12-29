import type { Hono } from 'hono';
import { UiForbidden } from './system-actions.ts';
import type { UiContext, UiEnv } from './context.ts';
import { callout, html, join, page, statusBadge, type Html } from './html.ts';
import { localTimeShort } from './time.ts';
import { dayInWords } from '../../edition/day.ts';

/**
 * /admin/components: every component in every state, in light and dark (it follows the reader's colour
 * scheme), with copy taken from the demo edition. For the instance admin only. Nothing here posts anywhere:
 * the controls are inert specimens. Hover is shown by pointing at any control; focus is forced with .is-focus.
 */

const TITLE = 'North Sound electric ferries cut winter fuel bills 61% while stabilizing coastal substations';
const SWATCHES: ReadonlyArray<readonly [string, string]> = [
  ['paper', 'The sheet: all reading happens here'], ['paper-2', 'Recessed panels, wells, stripes'], ['desk', 'The page edge, from 76 rem'],
  ['ink', 'Text, headlines, heavy rules'], ['ink-2', 'Summaries, quotes'], ['muted', 'Metadata, labels'],
  ['accent', 'Brand, current page, primary action'], ['accent-wash', 'Selected or pressed'], ['link', 'Links in prose'],
  ['ok', 'Done'], ['run', 'Running, info'], ['warn', 'Not ready, lowered'], ['err', 'Failed, destructive'],
  ['hairline', 'Dividers (decorative)'], ['control-border', 'Input and button borders'], ['focus', 'Focus ring'],
];

const group = (id: string, title: string, intro: string, body: Html): Html =>
  html`<section class="section" id="${id}" aria-labelledby="${id}-h"><h2 id="${id}-h">${title}</h2><p class="lede spec__intro">${intro}</p>${body}</section>`;
const spec = (name: string, note: string, body: Html): Html =>
  html`<div class="spec"><h3 class="spec__name">${name}</h3><p class="small muted">${note}</p><div class="spec__body">${body}</div></div>`;

function swatches(): Html {
  return html`<ul class="swatches">${join(SWATCHES.map(([token, use]) =>
    html`<li><span class="swatch swatch--${token}" aria-hidden="true"></span><span><code>--${token}</code> <span class="small muted">${use}</span></span></li>`))}</ul>`;
}

function buttons(): Html {
  return html`
    ${spec('Buttons', 'One primary per view. A bare <button> is a secondary. Busy and disabled never use opacity.', html`
      <div class="actions"><button type="button" class="btn btn--primary">Make yesterday's edition</button>
      <button type="button" class="btn">Add feed</button>
      <button type="button" class="btn btn--text">Reset to default</button>
      <button type="button" class="btn btn--danger">Disconnect Bluesky</button></div>
      <p class="small muted">Left to right: primary, secondary, text (utility), danger.</p>`)}
    ${spec('Button states', 'Disabled stays readable; busy shows a pulsing dot and the muted colour. The focus ring is 3 px and offset 3 px.', html`
      <div class="actions"><button type="button" class="btn btn--primary" disabled>Make yesterday's edition</button>
      <button type="button" class="btn btn--primary" aria-busy="true">Building</button>
      <button type="button" class="btn" disabled>Add feed</button>
      <button type="button" class="btn" aria-busy="true">Importing</button>
      <button type="button" class="btn is-focus">Focused</button>
      <a class="btn btn--primary" href="#buttons" aria-disabled="true">Link as a button, unavailable</a></div>`)}
    ${spec('Sizes', 'Primary actions are 44 px tall. Small buttons are for dense rows and grow to 44 px on touch screens. Big is for one call to action.', html`
      <div class="actions"><button type="button" class="btn btn--primary btn--big">Read today's edition</button>
      <button type="button" class="btn btn--sm">Unmute</button>
      <button type="button" class="btn btn--sm btn--danger">Revoke</button></div>`)}`;
}

function feedback(): Html {
  const label = (text: string) => `${text}: ${TITLE}`;
  return html`
    ${spec('Story feedback', 'Quiet text with glyphs drawn by CSS. Without the stylesheet these read as the plain links "Like · Less like this". Every control\'s accessible name starts with its visible words and adds the story.', html`
      <p class="votes"><a class="vote" href="#feedback" aria-label="${label('Like')}">Like</a><span class="sep"> · </span><a class="vote vote--less" href="#feedback" aria-label="${label('Less like this')}">Less like this</a></p>`)}
    ${spec('Pressed and busy', 'After a vote the script sets aria-pressed (a tick, a green wash, heavier weight, and "Undo" added to the words). aria-busy mutes the colour while the request is out. Neither uses opacity.', html`
      <p class="votes"><a class="vote" role="button" aria-pressed="true" href="#feedback" aria-label="${label('Like')}">Like · Undo</a><span class="sep"> · </span><a class="vote vote--less" role="button" aria-pressed="false" href="#feedback" aria-label="${label('Less like this')}">Less like this</a></p>
      <p class="votes"><a class="vote" role="button" aria-pressed="false" aria-busy="true" href="#feedback" aria-label="${label('Like')}">Like</a><span class="sep"> · </span><a class="vote vote--less is-focus" role="button" aria-pressed="false" href="#feedback" aria-label="${label('Less like this')}">Less like this</a></p>
      <p class="small muted">Second row: the first is busy, the second shows focus.</p>`)}
    ${spec('Topic feedback', 'Social topics add a third control: mute.', html`
      <p class="votes"><a class="vote" href="#feedback" aria-label="Like: Winter ferry timetable changes">Like</a><span class="sep"> · </span><a class="vote vote--less" href="#feedback" aria-label="Less like this: Winter ferry timetable changes">Less like this</a><span class="sep"> · </span><a class="vote vote--mute" href="#feedback" aria-label="Mute this topic: Winter ferry timetable changes">Mute this topic</a></p>`)}
    ${spec('Theme tuning', 'Themes sit inside a disclosure, so a story shows two controls, never eight. A long theme wraps in its column; every row puts More and Less in the same right column.', html`
      <details class="tune" open><summary>Tune themes <span class="count">(2)</span></summary>
        <p class="tune__note">Themes are the topics people argued about. More or Less here shapes tomorrow’s ranking, not just this story’s.</p>
        <ul><li><span class="theme">Ferry electrification</span> <span class="pair"><a class="vote" href="#feedback" aria-label="More like theme Ferry electrification: ${TITLE}">More</a><span class="sep"> · </span><a class="vote vote--less" href="#feedback" aria-label="Less like theme Ferry electrification: ${TITLE}">Less</a></span></li>
        <li><span class="theme">Maritime maintenance costs and winter dry-dock schedules for the North Sound fleet</span> <span class="pair"><a class="vote" href="#feedback" aria-label="More like theme Maritime maintenance costs and winter dry-dock schedules for the North Sound fleet: ${TITLE}">More</a><span class="sep"> · </span><a class="vote vote--less" href="#feedback" aria-label="Less like theme Maritime maintenance costs and winter dry-dock schedules for the North Sound fleet: ${TITLE}">Less</a></span></li></ul></details>`)}`;
}

function forms(): Html {
  return html`
    ${spec('Text, email, password, URL', 'Input text is 17 px, never smaller than 16. Tokens and URLs use the monospace face. Help text is tied to its control with aria-describedby.', html`
      <div class="field"><label for="c-name">Reader name</label><input id="c-name" type="text" value="Kitchen tablet" aria-describedby="c-name-hint"><p class="hint" id="c-name-hint">Shown on Account → Devices so you can tell readers apart.</p></div>
      <div class="field"><label for="c-email">Email</label><input id="c-email" type="email" value="reader@demo.example" autocomplete="off"></div>
      <div class="field"><label for="c-pass">New password (12–256 characters)</label><input id="c-pass" type="password" value="correct horse battery"></div>
      <div class="field"><label for="c-url">Feed address</label><input id="c-url" type="url" value="https://harbor-ledger.example/feed.xml"></div>
      <div class="field"><label for="c-token">Device token</label><input id="c-token" class="mono" type="text" value="lfd_7Qm2vX9kTn4pRb8sYw3c" readonly></div>`)}
    ${spec('Number, select, textarea, file', 'Numbers use tabular figures so columns line up. The file input takes an OPML export.', html`
      <div class="field"><label for="c-budget">Word budget</label><input id="c-budget" type="number" value="2400" step="1" aria-describedby="c-budget-hint"><p class="hint" id="c-budget-hint">About 11 minutes at this budget.</p></div>
      <div class="field"><label for="c-style">Writing style</label><select id="c-style"><option>Editorial</option><option>Bullets</option></select></div>
      <div class="field"><label for="c-filter">Filter notes</label><textarea id="c-filter" rows="4">Regional commuter rail and ferry electrification
Local-first software and sync engines</textarea></div>
      <div class="field"><label for="c-opml">Import feeds (OPML)</label><input id="c-opml" type="file" accept=".opml,.xml"></div>`)}
    ${spec('Errors and disabled', 'An invalid control has a heavier red border and a message that starts with a cross, tied with aria-describedby. Colour is never the only signal.', html`
      <div class="field"><label for="c-bad">Word budget</label><input id="c-bad" type="number" value="12" aria-invalid="true" aria-describedby="c-bad-error"><p class="field__error" id="c-bad-error">Word budget: enter a whole number of at least 50.</p></div>
      <div class="field"><label for="c-off">Time zone</label><input id="c-off" type="text" value="UTC" disabled></div>
      <div class="field"><label for="c-focus">Focused field</label><input id="c-focus" class="is-focus" type="text" value="Boreal Observatory Journal"></div>`)}
    ${spec('Choice cards', 'Checkboxes and radios sit inline-start of their label and the whole card is the hit area. Checked cards get a wash and a bar. The plain variant is for tables and dense rows.', html`
      <fieldset><legend>When should the edition be made?</legend><div class="choices">
        <label class="choice"><input type="radio" name="c-when" checked><span class="choice__title">Every morning</span><span class="choice__body">Yesterday's edition is built at 06:30 in your time zone.</span></label>
        <label class="choice"><input type="radio" name="c-when"><span class="choice__title">Only when I press the button</span><span class="choice__meta">Nothing runs on its own.</span></label>
        <label class="choice"><input type="radio" name="c-when" disabled><span class="choice__title">Hourly</span><span class="choice__meta">Not available on this plan.</span></label></div></fieldset>
      <fieldset><legend>Sources to include</legend><div class="choices">
        <label class="choice"><input type="checkbox" checked><span class="choice__title">Hacker News</span></label>
        <label class="choice"><input type="checkbox"><span class="choice__title">Bluesky</span><span class="choice__meta">Connect an account first.</span></label></div></fieldset>
      <label class="choice choice--plain"><input type="checkbox"><span>Fetch Hacker News again even if that day is already complete</span></label>`)}
    ${spec('Weight scale', 'A fieldset and legend name the section and say "weight". The radio fills its segment so the whole segment is the target; no script is needed.', html`
      <fieldset class="manage-row__main scale-group"><legend class="manage-row__name">Science <span class="sr">weight</span></legend><div class="scale">
        <label><input type="radio" name="c-scale" value="less">Less</label>
        <label><input type="radio" name="c-scale" value="normal" checked>Normal</label>
        <label><input type="radio" name="c-scale" value="more">More</label></div></fieldset>`)}
    ${spec('Section order controls', 'Quiet icon-only Up and Down buttons; each accessible name names the section and direction.', html`
      <div class="section-order"><button type="button" class="btn btn--text btn--sm" aria-label="Move Science up">↑</button><button type="button" class="btn btn--text btn--sm" aria-label="Move Science down">↓</button></div>`)}
    ${spec('Fieldset and legend', 'Related controls share a fieldset with a legend, so a screen reader announces the group.', html`
      <fieldset><legend>Length</legend>
        <div class="field"><label for="c-min">Minimum leads</label><input id="c-min" type="number" value="3"></div>
        <div class="field"><label for="c-max">Maximum leads</label><input id="c-max" type="number" value="6"></div></fieldset>`)}
    ${spec('Form-level error summary and saved confirmation', 'The summary names each problem and links to its field. The saved confirmation is announced politely.', html`
      <section class="notice notice--err" role="group" aria-labelledby="c-summary-h"><h2 id="c-summary-h">Please check the form</h2><ul><li><a href="#c-bad">Word budget: enter a whole number of at least 50.</a></li><li><a href="#c-email">Email: enter an address like name@example.com.</a></li></ul></section>
      ${callout('ok', html`<p>Edition saved.</p>`)}`)}`;
}

function notices(): Html {
  return html`
    ${spec('Notices', 'Info, success, warning, and error. Each has a glyph, a left bar, and words; none relies on colour.', html`
      ${callout('info', html`<p>Next edition: tomorrow at 06:30 (the edition of ${dayInWords('2026-12-22')}). <a href="#notices">Change the schedule</a>.</p>`)}
      ${callout('ok', html`<p>Password changed. Other sessions have been signed out.</p>`)}
      ${callout('warn', html`<p>You're near your plan's limit: 4 of 5 feeds. <a href="#notices">See your usage</a>.</p>`)}
      ${callout('err', html`<h2>Unable to fetch Boreal Observatory Journal</h2><p>The feed timed out twice. The next attempt is in an hour.</p>`)}`)}
    ${spec('Empty state', 'A notice with one next action.', html`
      <div class="notice"><p>No editions yet.</p><p class="actions"><a class="btn btn--primary" href="#notices">Make one on Today</a></p></div>`)}`;
}

function badges(): Html {
  return html`
    ${spec('Status badges', 'A glyph and a word, never colour alone. Running pulses unless the reader asks for reduced motion.', html`
      <ul class="badges">${join(['done', 'running', 'failed', 'queued', 'skipped'].map(s => html`<li>${statusBadge(s)}</li>`))}</ul>`)}
    ${spec('Tags', 'Small-caps labels, outlined.', html`
      <p class="actions"><span class="tag tag--muted">Widely covered · 4 sources</span><span class="tag tag--ok">Lead</span><span class="tag tag--run">New</span><span class="tag tag--warn">Not ready</span><span class="tag tag--err">Lowered</span></p>`)}`;
}

function navigation(): Html {
  return html`
    ${spec('Header and navigation', 'The wordmark links to Today. The current page carries aria-current and a heavy underline. On a phone the links wrap to another row rather than scroll sideways. This is the real header, repeated for the specimen.', html`
      <div class="specimen-top"><div class="top"><a class="brand" href="#navigation"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 1.5 6.2 9h3L4.6 15h4.1L5.2 20.2h5.6V23h2.4v-2.8h5.6L15.3 15h4.1L14.8 9h3z"/></svg><span>Lightcone Forest</span></a>
      <nav class="nav" aria-label="Example"><ul><li><a href="#navigation">Today</a></li><li><a href="#navigation" aria-current="page">Editions</a></li><li><a href="#navigation">Sources</a></li><li><a href="#navigation">Settings</a></li><li><a href="#navigation">Account</a></li></ul></nav></div></div>`)}
    ${spec('Skip link and live status', 'The skip link is the first control on every page and overlays the page when focused. The live status region is announced by screen readers and takes no space.', html`
      <p>Press Tab on any page to see "Skip to content". The region is <code>&lt;p id="live-status" class="sr" role="status" aria-live="polite"&gt;</code>.</p>`)}
    ${spec('Footer', 'A double rule and one line.', html`<footer class="foot"><p>Your sources. Your edition.</p></footer>`)}`;
}

function tables(): Html {
  return html`
    ${spec('Table', 'Below 40 em a table becomes a stacked list; each cell carries its column name in data-label.', html`
      <table class="table"><caption>Feeds in this workspace</caption><thead><tr><th scope="col">Feed</th><th scope="col">Folder</th><th scope="col" class="num">New today</th><th scope="col">Status</th></tr></thead><tbody>
        <tr><th scope="row">Harbor Ledger</th><td data-label="Folder">Local news</td><td class="num" data-label="New today">7</td><td data-label="Status"><span class="badge badge--done">Done</span></td></tr>
        <tr><th scope="row">Boreal Observatory Journal</th><td data-label="Folder">Science</td><td class="num" data-label="New today">0</td><td data-label="Status"><span class="badge badge--fail">Failed</span></td></tr>
        <tr><th scope="row">Kernel Loom</th><td data-label="Folder">Software</td><td class="num" data-label="New today">12</td><td data-label="Status"><span class="badge badge--run">Running</span></td></tr></tbody></table>`)}
    ${spec('Key–value rows', 'A setting, its value, and one quiet action.', html`
      <dl class="kv"><div><dt>Time zone</dt><dd>Europe/Dublin</dd><dd><a href="#tables">Change</a></dd></div>
      <div><dt>Word budget</dt><dd class="num">2,400 words</dd><dd><a href="#tables">Change</a></dd></div>
      <div><dt>Feed link</dt><dd><code>https://demo.example/feeds/lfr_3Rk9.../editions.atom</code></dd><dd><button type="button" class="btn btn--sm">Revoke</button></dd></div></dl>`)}
    ${spec('Rows', 'A list of things: a name, some facts, quiet actions.', html`
      <ul class="rows"><li><span class="rows__name">Kitchen tablet</span><span class="rows__facts"><span>Created ${localTimeShort('2026-12-02T06:00:00Z', 'UTC')}</span><span>Last read ${localTimeShort('2026-12-18T06:30:00Z', 'UTC')}</span></span><span class="actions"><button type="button" class="btn btn--sm btn--danger">Revoke Kitchen tablet</button></span></li>
      <li><span class="rows__name">Reddit extension</span><span class="rows__facts"><span>Created ${localTimeShort('2026-11-20T06:00:00Z', 'UTC')}</span><span>Not read yet</span></span><span class="actions"><button type="button" class="btn btn--sm btn--danger">Revoke Reddit extension</button></span></li></ul>`)}`;
}

function others(): Html {
  return html`
    ${spec('Disclosure', 'A quiet chevron and a label; the summary is a 44 px target.', html`
      <details class="disclosure"><summary>Advanced</summary><p>Run one step on its own for the day above.</p></details>
      <details class="disclosure" open><summary>How this works <span class="muted">7 steps</span></summary><p>Nothing runs on its own unless this workspace's schedule is on.</p></details>`)}
    ${spec('Tally', 'Four numbers and what they count, from "What was left out".', html`
      <dl class="tally"><div class="is-warn"><dt>lowered by your feedback</dt><dd>2</dd></div><div class="is-warn"><dt>not ready</dt><dd>3</dd></div><div><dt>grouped</dt><dd>6</dd></div><div><dt>didn't fit</dt><dd>22</dd></div></dl>`)}
    ${spec('Ledger', 'How it scored: dotted rows, a name, its reason, and the value.', html`
      <dl class="ledger"><div class="ledger__row"><dt>Base</dt><dd>Hacker News: percentile 1.00 × section weight 1.00</dd><dd class="val">1.00</dd></div>
      <div class="ledger__row"><dt>Coverage</dt><dd>Carried by 4 sources</dd><dd class="val">+0.11</dd></div>
      <div class="ledger__row"><dt>Interest</dt><dd>Matches your interest “Regional commuter rail and ferry electrification”</dd><dd class="val">match 0.85</dd></div>
      <div class="ledger__row"><dt>Social</dt><dd>6 people you follow wrote about it</dd><dd class="val">+0.10</dd></div>
      <div class="ledger__row ledger__total"><dt>Score</dt><dd>Higher scores are placed first, within the word budget.</dd><dd class="val">1.476</dd></div></dl>`)}
    ${spec('Code and pre', 'The system monospace; long lines wrap instead of scrolling the page.', html`
      <p>Run <code>pnpm lf secrets generate-key</code>, put the result in <code>LF_SECRETS_KEY</code>, and restart the core.</p>
      <pre><code>LF_SECRETS_KEY=3f1c9a4d7b2e8f60c5a1d9e347b8a2f0c6d5e4b3a291807f6e5d4c3b2a190817</code></pre>`)}`;
}

function stories(): Html {
  return html`
    ${spec('Lead', 'Head, main, rail, and foot. The rail sits beside the main column from 56 em and below it on a phone.', html`
      <article class="story lead" aria-labelledby="c-lead-h">
        <div class="story__head"><p class="kicker"><span>Hacker News</span> <span class="tag tag--muted">Widely covered · 4 sources</span></p>
          <h3 class="story__title" id="c-lead-h"><a href="#stories" dir="auto">${TITLE}</a></h3>
          <p class="byline"><span>harbor-ledger.example</span> <span class="num">486 points</span> <span class="num">214 comments</span><a href="#stories">Hacker News discussion</a></p></div>
        <div class="story__main"><p>A full-year operational audit of six all-electric commuter ferries on the North Sound crossing shows propulsion and shore-charging costs fell sixty-one percent below diesel equivalents even during December gales.</p>
          <blockquote class="quote"><p>“decoupling the quay plug from the substation saved a decade of line upgrades.”</p><footer>— <a href="#stories">maren_k</a></footer></blockquote></div>
        <aside class="story__rail" aria-label="Reactions from people you follow"><p class="label">Reactions</p><p>People you follow on Bluesky praised the pier-side battery buffers and December reliability.</p></aside>
        <footer class="story__foot"><p class="votes"><a class="vote" href="#stories" aria-label="Like: ${TITLE}">Like</a><span class="sep"> · </span><a class="vote vote--less" href="#stories" aria-label="Less like this: ${TITLE}">Less like this</a></p></footer></article>`)}
    ${spec('Short lead', 'The same parts at a smaller size; three sit side by side in the edition.', html`
      <article class="story story--short" aria-labelledby="c-short-h"><div class="story__head"><p class="kicker"><span>Science</span></p>
        <h3 class="story__title" id="c-short-h"><a href="#stories">Kelp buoys survive their first winter off the North Sound</a></h3></div>
        <div class="story__main"><p>Forty-two moored kelp rafts held their lines through three named storms.</p></div></article>`)}
    ${spec('In-brief item', 'A headline, one sentence, and one meta line; the controls end the line.', html`
      <article class="brief"><h4><a href="#stories">Harbor board approves buoy tender replacement</a></h4>
        <p class="brief__sum">The board voted 5 to 2 to replace the 31-year-old tender before spring.</p>
        <p class="brief__meta"><span>civic-docket.example · 118 points</span><span class="brief__acts"><a class="vote" href="#stories" aria-label="Like: Harbor board approves buoy tender replacement">Like</a><a class="vote vote--less" href="#stories" aria-label="Less like this: Harbor board approves buoy tender replacement">Less like this</a></span></p></article>`)}`;
}

function confirmation(): Html {
  return html`
    ${spec('Confirmation page', 'The heading names the target. One danger action and one way out. The danger button is solid here because it is the point of the page.', html`
      <div class="confirm"><h3>Unsubscribe from Boreal Observatory Journal?</h3><p>Its stories will stop appearing in your editions. Stories already in past editions stay.</p>
        <div class="actions"><button type="button" class="btn btn--danger">Unsubscribe</button><a class="btn btn--text" href="#confirmation">Keep Boreal Observatory Journal</a></div></div>`)}`;
}

export function componentsRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/admin/components', async c => {
    const session = c.get('session');
    if (!await ctx.actions.isAdmin(session)) throw new UiForbidden();
    return c.html(page('Components', html`
      <p class="lede">Every component in every state. It follows your colour scheme: switch your system between light and dark to see both. Controls here do nothing.</p>
      <nav class="jump" aria-label="Components"><ul>${join(['colour', 'buttons', 'feedback', 'forms', 'notices', 'badges', 'navigation', 'tables', 'others', 'stories', 'confirmation'].map(id => html`<li><a href="#${id}">${id}</a></li>`))}</ul></nav>
      ${group('colour', 'Colour', 'Warm newsprint in light and a warm black in dark. One accent, forest green. Every pair is checked against WCAG 2.2 AA by a test.', swatches())}
      ${group('buttons', 'Buttons', 'Four styles, one primary per view.', buttons())}
      ${group('feedback', 'Feedback controls', 'Like, Less like this, theme tuning, and mute.', feedback())}
      ${group('forms', 'Forms', 'Inputs, choice cards, groups, errors, and confirmations.', forms())}
      ${group('notices', 'Notices', 'Four kinds and the empty state.', notices())}
      ${group('badges', 'Status badges and tags', 'Words and glyphs for states.', badges())}
      ${group('navigation', 'Navigation', 'Header, skip link, live region, and footer.', navigation())}
      ${group('tables', 'Tables and lists', 'Tables that stack, key–value rows, and rows.', tables())}
      ${group('others', 'Other components', 'Disclosure, tally, ledger, and code.', others())}
      ${group('stories', 'Story layouts', 'Classes the edition will adopt: lead, short lead, and in-brief item.', stories())}
      ${group('confirmation', 'Confirmation pattern', 'For anything that asks "Are you sure?".', confirmation())}`, session));
  });
}
