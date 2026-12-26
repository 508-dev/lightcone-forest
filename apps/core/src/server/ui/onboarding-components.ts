import { html, join, raw, type Html } from './html.ts';

/**
 * Reusable guided-flow components for both the self-hosted first run (#14)
 * and hosted onboarding (#20). Callers pass their own list of steps and copy;
 * nothing here assumes self-hosted routes or model settings.
 */

export interface FlowStep {
  id: string;
  label: string;
  href?: string;
  optional?: boolean;
  done?: boolean;
}

export interface FlowHeaderOptions {
  stepNumber: number;
  totalSteps: number;
  lede: string | Html;
  steps?: readonly FlowStep[];
  currentIndex?: number;
  navLabel?: string;
}

export interface FlowActionsOptions {
  primaryLabel: string;
  primaryHref?: string;
  primaryDisabled?: boolean;
  primaryName?: string;
  primaryValue?: string;
  skipLabel?: string;
  skipHref?: string;
  backLabel?: string;
  backHref?: string;
  secondary?: Html;
  note?: Html;
}

export interface FlowCompleteOptions {
  id?: string;
  heading: string;
  body: string | Html;
  primaryLabel?: string;
  primaryHref?: string;
  secondary?: Html;
}

/** Find a step's zero-based index by id, defaulting to 0 when absent. */
export function stepIndex(steps: readonly FlowStep[], id: string): number {
  const idx = steps.findIndex(s => s.id === id);
  return idx >= 0 ? idx : 0;
}

/**
 * Step progress: a compact one-line "Step X of N · Label" with a thin bar on phones,
 * and the labelled step bar with numbered steps, done checkmarks and aria-current="step"
 * on wider layouts. Colour never carries state alone: completed steps show a checkmark
 * and a screen-reader label.
 */
export function flowProgress(steps: readonly FlowStep[], currentIndex: number, ariaLabel = 'Setup progress'): Html {
  const current = steps[currentIndex];
  const stepNumber = currentIndex + 1;
  return html`<nav class="flow-progress" aria-label="${ariaLabel}">
    <div class="flow-progress__compact">
      <p class="flow-progress__line">Step ${stepNumber} of ${steps.length}${current ? ` · ${current.label}` : ''}</p>
      <progress class="flow-progress__bar" value="${stepNumber}" max="${steps.length}" aria-label="Step ${stepNumber} of ${steps.length}">${stepNumber} of ${steps.length}</progress>
    </div>
    <ol class="flow-steps">${join(steps.map((step, i) => {
    const isCurrent = i === currentIndex;
    const done = !isCurrent && (step.done ?? i < currentIndex);
    const inner = html`<span class="flow-steps__num" aria-hidden="true">${done ? '✓' : `${i + 1}.`}</span>${done ? html`<span class="sr">Done: </span>` : html``}<span class="flow-steps__label">${step.label}</span>`;
    const item = step.href && !isCurrent
      ? html`<a class="flow-steps__item" href="${step.href}">${inner}</a>`
      : html`<span class="flow-steps__item">${inner}</span>`;
    return html`<li class="${done ? 'is-done' : ''}"${isCurrent ? raw(' aria-current="step"') : raw('')}>${item}${step.optional ? html`<span class="flow-steps__opt">optional</span>` : html``}</li>`;
  }))}</ol>
  </nav>`;
}

/**
 * Step header placed at the top of a guided step (under the page's single h1):
 * the responsive step progress, then plain-language intro text.
 */
export function flowHeader(opts: FlowHeaderOptions): Html {
  const index = opts.currentIndex ?? opts.stepNumber - 1;
  return html`<div class="flow-header">${opts.steps ? flowProgress(opts.steps, index, opts.navLabel) : html`<p class="flow-progress__line">Step ${opts.stepNumber} of ${opts.totalSteps}</p>`}<p class="lede">${opts.lede}</p></div>`;
}

/**
 * Footer action bar for a guided step: one primary action, plus optional secondary,
 * skip and back links kept in one row so they do not stack into a wall of links.
 * A disabled link action renders as a non-navigable span so it cannot be followed.
 */
export function flowActions(opts: FlowActionsOptions): Html {
  const primary = opts.primaryHref
    ? opts.primaryDisabled
      ? html`<span class="btn btn--primary btn--big" aria-disabled="true">${opts.primaryLabel}</span>`
      : html`<a class="btn btn--primary btn--big" href="${opts.primaryHref}">${opts.primaryLabel}</a>`
    : html`<button class="btn btn--primary btn--big" type="submit"${opts.primaryName ? html` name="${opts.primaryName}"` : html``}${opts.primaryValue ? html` value="${opts.primaryValue}"` : html``}${opts.primaryDisabled ? raw(' disabled') : raw('')}>${opts.primaryLabel}</button>`;
  const links = [
    opts.secondary ?? html``,
    opts.skipHref ? html`<a class="btn btn--text" href="${opts.skipHref}">${opts.skipLabel ?? 'Skip for now'}</a>` : html``,
    opts.backHref ? html`<a class="btn btn--text" href="${opts.backHref}">${opts.backLabel ?? 'Back'}</a>` : html``,
  ].filter(part => part.value);
  return html`<div class="flow-actions actions">${primary}${links.length ? html`<div class="flow-actions__links">${join(links)}</div>` : html``}${opts.note ?? html``}</div>`;
}

/**
 * Completion notice for the end of a guided flow (or a completed step):
 * checkmark glyph, heading, plain-language summary and optional next action.
 */
export function flowComplete(opts: FlowCompleteOptions): Html {
  const headingId = opts.id ?? 'flow-complete-h';
  const body = typeof opts.body === 'string' ? html`<p>${opts.body}</p>` : opts.body;
  return html`<section class="notice notice--ok flow-complete" aria-labelledby="${headingId}"><h2 id="${headingId}">${opts.heading}</h2>${body}${opts.primaryHref || opts.secondary ? html`<div class="actions">${opts.primaryHref ? html`<a class="btn btn--primary" href="${opts.primaryHref}">${opts.primaryLabel ?? 'Continue'}</a>` : html``}${opts.secondary ?? html``}</div>` : html``}</section>`;
}
