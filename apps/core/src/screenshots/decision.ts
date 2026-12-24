/** Pure CI decision logic for the visual and accessibility checks. */

export interface AccessibleProblem {
  page: string;
  state: string;
  scheme?: string;
  js?: boolean;
  issue: string;
}

export interface AllowlistEntry {
  page: string;
  state: string;
  issue: string;
  reason: string;
}

export interface VisualDecisionInput {
  changed: ReadonlyArray<{ file: string }>;
  added: ReadonlyArray<{ file: string }>;
  removed: ReadonlyArray<{ file: string }>;
  labels: readonly string[];
  accessibilityProblems: readonly AccessibleProblem[];
  allowlist?: readonly AllowlistEntry[];
}

export interface VisualDecision {
  ok: boolean;
  labelAccepted: boolean;
  changedFiles: string[];
  addedFiles: string[];
  removedFiles: string[];
  blockingChanged: string[];
  blockingA11y: AccessibleProblem[];
  allowlistedA11y: AccessibleProblem[];
  reasons: string[];
}

const problemKey = (problem: { page: string; state: string; issue: string }) =>
  `${problem.page}\u0000${problem.state}\u0000${problem.issue}`;

/** Split known accessibility exceptions from the ones that must fail the job. */
export function filterAllowlisted<T extends AccessibleProblem>(
  problems: readonly T[],
  allowlist: readonly AllowlistEntry[] = [],
): { blocking: T[]; allowlisted: T[] } {
  const allowed = new Set(allowlist.map((entry) => problemKey(entry)));
  const blocking: T[] = [];
  const allowlisted: T[] = [];
  for (const problem of problems) {
    if (allowed.has(problemKey(problem))) allowlisted.push(problem);
    else blocking.push(problem);
  }
  return { blocking, allowlisted };
}

/**
 * The whole pass/fail rule:
 * - changed shots fail unless the pull request has the `visual-change` label;
 * - new and removed shots never fail on their own;
 * - accessibility problems that are not allowlisted always fail, label or not.
 */
export function decideVisualCi(input: VisualDecisionInput): VisualDecision {
  const labelAccepted = input.labels.includes('visual-change');
  const changedFiles = input.changed.map((shot) => shot.file);
  const addedFiles = input.added.map((shot) => shot.file);
  const removedFiles = input.removed.map((shot) => shot.file);
  const blockingChanged = labelAccepted ? [] : [...changedFiles];
  const { blocking: blockingA11y, allowlisted: allowlistedA11y } =
    filterAllowlisted(input.accessibilityProblems, input.allowlist ?? []);

  const reasons: string[] = [];
  if (blockingChanged.length) {
    reasons.push(
      `${blockingChanged.length} changed shot${blockingChanged.length === 1 ? '' : 's'} exceed the visual thresholds (add the visual-change label to accept).`,
    );
  }
  if (blockingA11y.length) {
    reasons.push(`${blockingA11y.length} accessibility problem${blockingA11y.length === 1 ? '' : 's'} are not on the allowlist.`);
  }
  if (allowlistedA11y.length && !blockingA11y.length) {
    reasons.push(`${allowlistedA11y.length} accessibility problem${allowlistedA11y.length === 1 ? ' is' : 's are'} allowlisted.`);
  }
  return {
    ok: blockingChanged.length === 0 && blockingA11y.length === 0,
    labelAccepted,
    changedFiles,
    addedFiles,
    removedFiles,
    blockingChanged,
    blockingA11y,
    allowlistedA11y,
    reasons,
  };
}
