import type { FlowStep } from './onboarding-components.ts';

/**
 * Step list for the self-hosted first-run sequence (#14).
 * Kept separate from onboarding-components.ts so hosted onboarding (#20)
 * imports only the generic components and never pulls in self-hosted steps.
 */

export interface FirstRunStepState {
  isAdmin: boolean;
  canSchedule: boolean;
  modelsReady?: boolean;
  hasSources?: boolean;
  scheduleSet?: boolean;
  hasEdition?: boolean;
  signedIn?: boolean;
}

/** Step list for the self-hosted first run. Models appears only for instance admins. */
export function firstRunSteps(state: FirstRunStepState): FlowStep[] {
  const signedIn = state.signedIn ?? true;
  const steps: FlowStep[] = [
    { id: 'account', label: state.isAdmin ? 'Account' : 'Password', done: signedIn },
  ];
  if (state.isAdmin) {
    steps.push({ id: 'models', label: 'Models', href: signedIn ? '/start/models' : undefined, done: state.modelsReady });
  }
  steps.push({ id: 'sources', label: 'Sources', href: signedIn ? '/start/sources' : undefined, done: state.hasSources });
  if (state.isAdmin || state.canSchedule) {
    steps.push({ id: 'schedule', label: 'Schedule', href: signedIn ? '/start/schedule' : undefined, optional: true, done: state.scheduleSet });
  }
  steps.push({ id: 'first-edition', label: 'First edition', href: signedIn ? '/start/first-edition' : undefined, done: state.hasEdition });
  return steps;
}
