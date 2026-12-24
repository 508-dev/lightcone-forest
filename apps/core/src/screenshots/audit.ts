/**
 * In-page checks the screenshot harness runs on every page (JavaScript-on pass only, because the
 * browser cannot run a script when JavaScript is off). They turn the design system's rules into
 * failures: no sideways scrolling at 320 and 360 px, targets of at least 24 px (44 px for a primary
 * action) at 360 px, one h1 and one main landmark, no skipped heading levels, form controls with
 * accessible names, images with alt text, links and buttons with discernible text, lang set, unique
 * ids, working aria/for references, keyboard reachable interactive elements with a visible focus
 * style, no style attributes or inline scripts, and no font that failed to load.
 */

/** Widths that get the overflow check without a screenshot. The last one also gets the target and focus check. */
export const AUDIT_WIDTHS: readonly number[] = [320, 360];
export const TARGET_CHECK_WIDTH = 360;

export interface PageAudit {
  width: number;
  /** Elements that stick out of the viewport and are not clipped by a scroll container. */
  overflow: string[];
  /** Interactive elements smaller than 24 px (or a primary action under 44 px). Only at TARGET_CHECK_WIDTH. */
  smallTargets: string[];
  headings: string[];
  /** Missing or duplicate main landmarks. */
  landmarks: string[];
  duplicateIds: string[];
  /** Form controls with no associated label or accessible name. */
  unlabeledControls: string[];
  /** Images (and image inputs) without an alt attribute. */
  imagesWithoutAlt: string[];
  /** Links and buttons with no visible or programmatic text. */
  unnamedLinksAndButtons: string[];
  missingLang: boolean;
  /** aria-labelledby, aria-describedby and label[for] attributes pointing at ids that do not exist. */
  brokenReferences: string[];
  /** Hints and errors whose id is not referenced by a control's aria-describedby. */
  untiedDescriptions: string[];
  /** Interactive elements that keyboard users cannot reach. */
  unreachableInteractive: string[];
  /** Interactive elements with no visible style change when focused. Only at TARGET_CHECK_WIDTH. */
  noVisibleFocus: string[];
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

/**
 * The work itself. Kept as one self-contained function so `auditExpression` can stringify it into
 * the page, where it runs in the browser's own realm.
 */
export async function runInPageAudit(doc: Document, win: Window, checkTargets: boolean, checkFocus: boolean): Promise<PageAudit> {
  const vw = win.innerWidth;
  const describe = (el: Element) => {
    const r = el.getBoundingClientRect();
    const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : '');
    const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30);
    return name + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + (text ? ' "' + text + '"' : '');
  };
  const clipped = (el: Element) => {
    for (let p = el.parentElement; p && p !== doc.body; p = p.parentElement) {
      if (win.getComputedStyle(p).overflowX !== 'visible') return true;
    }
    return false;
  };
  const visible = (el: Element) => {
    if ((el as HTMLElement).hidden) return false;
    const check = (el as any).checkVisibility;
    if (typeof check === 'function' && !check.call(el, { checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    const s = win.getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  // Rendered means not display:none/visibility:hidden/content-visibility:hidden. It intentionally
  // includes opacity:0 and clipped controls (custom checkboxes, skip links) that become visible on focus.
  const rendered = (el: Element) => {
    if ((el as HTMLElement).hidden) return false;
    const s = win.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const check = (el as any).checkVisibility;
    if (typeof check === 'function' && !check.call(el, { checkVisibilityCSS: true })) return false;
    return true;
  };
  const overflow = doc.documentElement.scrollWidth > vw
    ? [...doc.querySelectorAll('body *')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > vw + 0.5 || r.left < -0.5) && !clipped(el);
      }).slice(0, 6).map(describe)
    : [];

  const interactiveSelector = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=switch], [role=menuitem], [role=option]';
  const smallTargets: string[] = [];
  if (checkTargets) {
    for (const el of doc.querySelectorAll(interactiveSelector)) {
      if (!visible(el)) continue;
      if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') continue;
      // WCAG 2.5.8 exempts links that sit inside a sentence.
      if (win.getComputedStyle(el).display === 'inline') continue;
      if (el.closest('.skip')) continue;
      const r = el.getBoundingClientRect();
      const primary = el.classList.contains('btn--primary');
      const need = primary ? 44 : 24;
      if (r.height < need - 0.5 || r.width < need - 0.5) smallTargets.push(describe(el) + ' needs ' + need);
    }
  }

  const headings: string[] = [];
  let previous = 0;
  const all = [...doc.querySelectorAll('h1,h2,h3,h4,h5,h6')];
  const h1s = all.filter((h) => h.tagName === 'H1').length;
  if (h1s !== 1) headings.push('expected one h1, found ' + h1s);
  for (const h of all) {
    const level = Number(h.tagName[1]);
    if (previous && level > previous + 1) headings.push('h' + previous + ' then h' + level + ' "' + (h.textContent || '').trim().slice(0, 30) + '"');
    previous = level;
  }

  const landmarks: string[] = [];
  const mains = doc.querySelectorAll('main, [role="main"]');
  if (mains.length !== 1) landmarks.push('expected one main landmark, found ' + mains.length);

  const missingLang = !(doc.documentElement.getAttribute('lang') || '').trim();

  const seen = new Set<string>();
  const duplicateIds: string[] = [];
  for (const el of doc.querySelectorAll('[id]')) {
    if (seen.has(el.id)) duplicateIds.push(el.id);
    seen.add(el.id);
  }

  const labelText = (el: Element) => {
    const labels = (el as HTMLInputElement).labels;
    if (!labels) return '';
    return [...labels].map((label) => (label.textContent || '').trim()).filter(Boolean).join(' ');
  };
  const labelledByText = (el: Element) => {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    return ids.map((id) => {
      const target = doc.getElementById(id);
      return target ? (target.textContent || '').trim() : '';
    }).filter(Boolean).join(' ');
  };
  const accessibleName = (el: Element) => {
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) return aria;
    const by = labelledByText(el);
    if (by) return by;
    const labels = labelText(el);
    if (labels) return labels;
    return '';
  };

  const unlabeledControls: string[] = [];
  const described = new Set<string>();
  const untiedDescriptions: string[] = [];
  for (const el of doc.querySelectorAll('input, select, textarea')) {
    if (el.matches('input[type="hidden"], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"]')) continue;
    const ids = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    for (const id of ids) described.add(id);
    if (!accessibleName(el)) unlabeledControls.push(describe(el));
  }
  for (const el of doc.querySelectorAll('.hint, .field__error, .field .small.muted, .field small, .field + .small.muted, .field + small, fieldset > .small.muted, fieldset > small')) {
    if (!el.id || !described.has(el.id)) untiedDescriptions.push(describe(el));
  }

  const brokenReferences: string[] = [];
  for (const el of doc.querySelectorAll('[aria-labelledby], [aria-describedby], label[for], output[for]')) {
    for (const attr of ['aria-labelledby', 'aria-describedby', 'for']) {
      if (!el.hasAttribute(attr)) continue;
      const ids = (el.getAttribute(attr) || '').split(/\s+/).filter(Boolean);
      for (const id of ids) {
        if (!doc.getElementById(id)) brokenReferences.push(attr + ' points at missing #' + id + ' on ' + describe(el));
      }
    }
  }

  const imagesWithoutAlt: string[] = [];
  for (const img of doc.querySelectorAll('img:not([alt]), input[type="image"]:not([alt])')) {
    imagesWithoutAlt.push(describe(img));
  }

  const unnamedLinksAndButtons: string[] = [];
  for (const el of doc.querySelectorAll('a[href], button, [role="button"], [role="link"]')) {
    if (el.getAttribute('aria-hidden') === 'true') continue;
    const text = (el.textContent || '').trim();
    const aria = (el.getAttribute('aria-label') || '').trim();
    const by = labelledByText(el);
    const title = (el.getAttribute('title') || '').trim();
    const value = el.matches('input[type="submit"], input[type="button"], input[type="reset"]') ? (el.getAttribute('value') || '').trim() : '';
    const imgAlt = [...el.querySelectorAll('img')].some((img) => (img.getAttribute('alt') || '').trim().length > 0);
    if (!text && !aria && !by && !title && !value && !imgAlt) unnamedLinksAndButtons.push(describe(el));
  }

  const unreachableInteractive: string[] = [];
  const interactive: Element[] = [];
  for (const el of doc.querySelectorAll(interactiveSelector)) {
    if (!rendered(el)) continue;
    if ((el as HTMLButtonElement).disabled) continue;
    interactive.push(el);
    const tabIndex = (el as HTMLElement).tabIndex;
    if (tabIndex < 0 || el.closest('[inert]')) unreachableInteractive.push(describe(el));
  }

  const noVisibleFocus: string[] = [];
  if (checkFocus) {
    const previousFocus = doc.activeElement as HTMLElement | null;
    const visibleOutline = (s: CSSStyleDeclaration) => {
      const transparent = !s.outlineColor || s.outlineColor === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(s.outlineColor);
      return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && !transparent;
    };
    const snapshot = (node: Element | null) => {
      if (!node) return '';
      const s = win.getComputedStyle(node);
      const outline = visibleOutline(s) ? `${s.outlineStyle}|${s.outlineWidth}|${s.outlineColor}|${s.outlineOffset}` : 'none';
      const shadow = s.boxShadow && s.boxShadow !== 'none' ? s.boxShadow : 'none';
      return [outline, shadow,
        s.borderTopColor, s.borderTopWidth, s.borderBottomWidth, s.borderLeftWidth, s.borderRightWidth,
        s.backgroundColor, s.color, s.textDecorationLine].join('|');
    };
    const related = (el: Element) => {
      const nodes: Element[] = [el];
      let p = el.parentElement;
      for (let i = 0; p && i < 3; i++, p = p.parentElement) nodes.push(p);
      if (el.parentElement) for (const sibling of el.parentElement.children) nodes.push(sibling);
      const labels = (el as HTMLInputElement).labels;
      if (labels) for (const label of labels) nodes.push(label);
      return [...new Set(nodes)];
    };
    const hasOwnIndicator = (el: Element) => {
      const s = win.getComputedStyle(el);
      return visibleOutline(s) || (Boolean(s.boxShadow) && s.boxShadow !== 'none');
    };
    for (const el of interactive) {
      if (el.closest('[inert]')) continue;
      const nodes = related(el);
      const before = nodes.map(snapshot);
      (el as HTMLElement).focus({ preventScroll: true, focusVisible: true } as FocusOptions);
      const focused = doc.activeElement === el || (doc.activeElement !== null && el.contains(doc.activeElement));
      const after = nodes.map(snapshot);
      const changed = after.some((value, index) => value !== before[index]);
      if (!focused || !(changed || hasOwnIndicator(el))) {
        noVisibleFocus.push(describe(el) + (focused ? ' has no visible focus style' : ' cannot take focus'));
      }
    }
    if (previousFocus && previousFocus !== doc.body && typeof previousFocus.focus === 'function') {
      previousFocus.focus({ preventScroll: true });
    } else if (doc.activeElement && typeof (doc.activeElement as HTMLElement).blur === 'function') {
      (doc.activeElement as HTMLElement).blur();
    }
  }

  await (doc as any).fonts.ready;
  const failedFonts = [...(doc as any).fonts].filter((f: FontFace) => f.status === 'error').map((f: FontFace) => f.family + ' ' + f.style);
  const scrollableNav = [...doc.querySelectorAll('.nav, .subnav')].filter((nav) =>
    nav.scrollWidth > nav.clientWidth + 1).map(describe);
  return {
    width: vw, overflow, smallTargets, headings, landmarks, duplicateIds, unlabeledControls,
    imagesWithoutAlt, unnamedLinksAndButtons, missingLang, brokenReferences, untiedDescriptions,
    unreachableInteractive, noVisibleFocus,
    styleAttributes: doc.querySelectorAll('[style]').length,
    inlineScripts: doc.querySelectorAll('script:not([src])').length,
    failedFonts, scrollableNav,
  };
}

/** An expression for `ff.value()`: runs in the page and returns a PageAudit. */
export function auditExpression(checkTargets: boolean): string {
  return `(${runInPageAudit.toString()})(document, window, ${checkTargets}, ${checkTargets})`;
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
  const navigationScrolls = [...document.querySelectorAll('.nav, .subnav')].filter((nav) =>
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
  for (const item of audit.landmarks) issues.push(`landmark: ${item}`);
  for (const id of audit.duplicateIds) issues.push(`duplicate id: ${id}`);
  for (const item of audit.unlabeledControls) issues.push(`unlabeled control: ${item}`);
  for (const item of audit.imagesWithoutAlt) issues.push(`image missing alt: ${item}`);
  for (const item of audit.unnamedLinksAndButtons) issues.push(`link or button has no discernible text: ${item}`);
  if (audit.missingLang) issues.push('lang attribute is missing or empty on <html>');
  for (const item of audit.brokenReferences) issues.push(`broken reference: ${item}`);
  for (const item of audit.untiedDescriptions) issues.push(`untied hint or error: ${item}`);
  for (const item of audit.unreachableInteractive) issues.push(`interactive element not reachable by keyboard: ${item}`);
  for (const item of audit.noVisibleFocus) issues.push(`interactive element has no visible focus style: ${item}`);
  if (audit.styleAttributes) issues.push(`${audit.styleAttributes} style attribute(s)`);
  if (audit.inlineScripts) issues.push(`${audit.inlineScripts} inline script(s)`);
  for (const font of audit.failedFonts) issues.push(`font failed to load: ${font}`);
  for (const nav of audit.scrollableNav) issues.push(`navigation scrolls sideways: ${nav}`);
  return issues;
}
