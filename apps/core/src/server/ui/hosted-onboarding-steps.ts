import type { FlowStep } from './onboarding-components.ts';

/**
 * Step list for the hosted onboarding sequence (#20).
 * Imports only the generic components from onboarding-components.ts; never
 * exposes model settings, environment variables, or self-hosted admin steps.
 */

export interface HostedOnboardingStepState {
  hasSources: boolean;
  timezoneSet: boolean;
  extrasDone: boolean;
  hasEdition: boolean;
}

export function hostedOnboardingSteps(state: HostedOnboardingStepState): FlowStep[] {
  return [
    { id: 'sources', label: 'Sources', href: '/start/sources', done: state.hasSources },
    { id: 'timezone', label: 'Time zone', href: '/start/timezone', done: state.timezoneSet },
    { id: 'extras', label: 'Extras', href: '/start/extras', optional: true, done: state.extrasDone },
    { id: 'first-edition', label: 'First edition', href: '/start/first-edition', done: state.hasEdition },
  ];
}
