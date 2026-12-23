/**
 * In-page checks the screenshot harness runs on every page (JavaScript-on pass only, because the
 * browser cannot run a script when JavaScript is off). They turn the design system's rules into
 * failures: no sideways scrolling at 320 and 360 px, targets of at least 24 px (44 px for a primary
 * action) at 360 px, one h1 and no skipped heading levels, no style attributes or inline scripts, and
 * no font that failed to load.
 */

/** Widths that get the overflow check without a screenshot. The last one also gets the target check. */
export const AUDIT_WIDTHS: readonly number[] = [320, 360];
export const TARGET_CHECK_WIDTH = 360;

export interface PageAudit {
  width: number;
  /** Elements that stick out of the viewport and are not clipped by a scroll container. */
  overflow: string[];
  /** Interactive elements smaller than 24 px (or a primary action under 44 px). Only at TARGET_CHECK_WIDTH. */
  smallTargets: string[];
  headings: string[];
  duplicateIds: string[];
  /** Form controls with no associated label or accessible name. */
  unlabeledControls: string[];
  /** Hints and errors whose id is not referenced by a control's aria-describedby. */
  untiedDescriptions: string[];
  styleAttributes: number;
  inlineScripts: number;
  failedFonts: string[];
  /** Navigation bars whose contents scroll sideways (hidden tabs or clipped links). */
  scrollableNav: string[];
}

export interface ZoomAudit {
  overflow: string[];
  navigationScrolls: string[];
}

/** An expression for `ff.value()`: runs in the page and returns a PageAudit. */
export function auditExpression(checkTargets: boolean): string {
  return `(async () => {
  const vw = window.innerWidth;
  const describe = (el) => {
    const r = el.getBoundingClientRect();
    const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : '');
    const text = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 30);
    return name + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + (text ? ' "' + text + '"' : '');
  };
  const clipped = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (getComputedStyle(p).overflowX !== 'visible') return true;
    }
    return false;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const overflow = document.documentElement.scrollWidth > vw
    ? [...document.querySelectorAll('body *')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > vw + 0.5 || r.left < -0.5) && !clipped(el);
      }).slice(0, 6).map(describe)
    : [];
  const smallTargets = [];
  if (${checkTargets}) {
    const selector = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button]';
    for (const el of document.querySelectorAll(selector)) {
      if (!visible(el)) continue;
      // WCAG 2.5.8 exempts links that sit inside a sentence.
      if (getComputedStyle(el).display === 'inline') continue;
      if (el.closest('.skip')) continue;
      const r = el.getBoundingClientRect();
      const primary = el.classList.contains('btn--primary');
      const need = primary ? 44 : 24;
      if (r.height < need - 0.5 || r.width < need - 0.5) smallTargets.push(describe(el) + ' needs ' + need);
    }
  }
  const headings = [];
  let previous = 0;
  const all = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')];
  const h1s = all.filter((h) => h.tagName === 'H1').length;
  if (h1s !== 1) headings.push('expected one h1, found ' + h1s);
  for (const h of all) {
    const level = Number(h.tagName[1]);
    if (previous && level > previous + 1) headings.push('h' + previous + ' then h' + level + ' "' + h.textContent.trim().slice(0, 30) + '"');
    previous = level;
  }
  const seen = new Set(); const duplicateIds = [];
  for (const el of document.querySelectorAll('[id]')) { if (seen.has(el.id)) duplicateIds.push(el.id); seen.add(el.id); }
  const unlabeledControls = [];
  const described = new Set();
  const untiedDescriptions = [];
  for (const el of document.querySelectorAll('input, select, textarea')) {
    if (el.matches('input[type="hidden"], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"]')) continue;
    const ids = (el.getAttribute('aria-describedby') || '').split(/\\s+/).filter(Boolean);
    for (const id of ids) {
      if (!document.getElementById(id)) untiedDescriptions.push('aria-describedby points at missing #' + id + ' on ' + describe(el));
      described.add(id);
    }
    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    const labelled = (el.labels && el.labels.length > 0) || ariaLabel.length > 0 || labelledBy.length > 0;
    if (!labelled) unlabeledControls.push(describe(el));
  }
  for (const el of document.querySelectorAll('.hint, .field__error, .field .small.muted, .field small, .field + .small.muted, .field + small, fieldset > .small.muted, fieldset > small')) {
    if (!el.id || !described.has(el.id)) untiedDescriptions.push(describe(el));
  }
  await document.fonts.ready;
  const failedFonts = [...document.fonts].filter((f) => f.status === 'error').map((f) => f.family + ' ' + f.style);
  const scrollableNav = [...document.querySelectorAll('.nav, .manage-subnav')].filter((nav) =>
    nav.scrollWidth > nav.clientWidth + 1).map(describe);
  return {
    width: vw, overflow, smallTargets, headings, duplicateIds, unlabeledControls, untiedDescriptions,
    styleAttributes: document.querySelectorAll('[style]').length,
    inlineScripts: document.querySelectorAll('script:not([src])').length,
    failedFonts, scrollableNav,
  };
})()`;
}

/** An expression for a 200% root text-size pass at the current viewport; restores the root style afterwards. */
export function zoomAuditExpression(): string {
  return `(() => {
  const root = document.documentElement;
  const previous = root.style.fontSize;
  root.style.fontSize = '200%';
  const vw = window.innerWidth;
  const describe = (el) => {
    const r = el.getBoundingClientRect();
    const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : '');
    const text = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 30);
    return name + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + (text ? ' "' + text + '"' : '');
  };
  const clipped = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (getComputedStyle(p).overflowX !== 'visible') return true;
    }
    return false;
  };
  const overflow = document.documentElement.scrollWidth > vw
    ? [...document.querySelectorAll('body *')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > vw + 0.5 || r.left < -0.5) && !clipped(el);
      }).slice(0, 6).map(describe)
    : [];
  const navigationScrolls = [...document.querySelectorAll('.nav, .manage-subnav')].filter((nav) =>
    nav.scrollWidth > nav.clientWidth + 1).map(describe);
  if (previous) root.style.fontSize = previous; else root.style.removeProperty('font-size');
  return { overflow, navigationScrolls };
})()`;
}

export function zoomAuditIssues(audit: ZoomAudit): string[] {
  const issues: string[] = [];
  for (const item of audit.overflow) issues.push(`200% text overflow: ${item}`);
  for (const item of audit.navigationScrolls) issues.push(`200% text navigation scrolls: ${item}`);
  return issues;
}

/** Human-readable problems for one audit; empty when the page passes. */
export function auditIssues(audit: PageAudit): string[] {
  const issues: string[] = [];
  for (const item of audit.overflow) issues.push(`${audit.width}px overflow: ${item}`);
  for (const item of audit.smallTargets) issues.push(`${audit.width}px small target: ${item}`);
  for (const item of audit.headings) issues.push(`headings: ${item}`);
  for (const id of audit.duplicateIds) issues.push(`duplicate id: ${id}`);
  for (const item of audit.unlabeledControls) issues.push(`unlabeled control: ${item}`);
  for (const item of audit.untiedDescriptions) issues.push(`untied hint or error: ${item}`);
  if (audit.styleAttributes) issues.push(`${audit.styleAttributes} style attribute(s)`);
  if (audit.inlineScripts) issues.push(`${audit.inlineScripts} inline script(s)`);
  for (const font of audit.failedFonts) issues.push(`font failed to load: ${font}`);
  for (const nav of audit.scrollableNav) issues.push(`navigation scrolls sideways: ${nav}`);
  return issues;
}
