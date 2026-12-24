/**
 * Browser network events for the screenshot audit. A request the browser aborts because the harness
 * navigated to the next state is not a page failure; real 4xx/5xx asset responses and connection
 * errors still are.
 */
export function isNavigationAbortError(errorText: unknown): boolean {
  if (typeof errorText !== 'string') return false;
  const text = errorText.trim();
  return /^NS_BINDING_ABORTED$/i.test(text) || /^request[\s_-]*(?:cancell?ed|aborted)$/i.test(text);
}

/** Turn one BiDi network event into a problem line, or null when it is not a failure. */
export function networkEventProblem(method: string | undefined, params: Record<string, any>): string | null {
  if (method === 'network.fetchError') {
    if (isNavigationAbortError(params.errorText)) return null;
    return `request failed: ${params.request?.url ?? ''}`;
  }
  if (method === 'network.responseCompleted' && Number(params.response?.status) >= 400) {
    return `HTTP ${params.response.status}: ${String(params.request?.url ?? '')}`;
  }
  return null;
}
