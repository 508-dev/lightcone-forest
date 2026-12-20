import { ModelHttpError } from './llm.ts';

/** Never retain model response text, which may contain private input. */
export function modelErrorCode(error: unknown): string {
  if (error instanceof ModelHttpError) return `model-http-${error.status}`;
  const message = error instanceof Error ? error.message : '';
  const name = error instanceof Error ? error.name : '';
  const http = /^(?:LLM|embedding) HTTP ([1-5][0-9]{2})(?::|$)/.exec(message);
  if (http) return `model-http-${http[1]}`;
  if (/^model did not return valid JSON/.test(message) || error instanceof SyntaxError || name === 'ZodError') return 'model-invalid-json';
  if (name === 'TimeoutError' || name === 'AbortError') return 'model-timeout';
  return 'model-error';
}
