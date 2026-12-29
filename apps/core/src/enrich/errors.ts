import { ModelHttpError, ModelNotSetError, ModelTruncatedError } from './llm.ts';
import { QuotaError } from '../quotas.ts';

export class BatchMismatch extends Error {}

/** Never retain model response text, which may contain private input. */
export function modelErrorCode(error: unknown): string {
  if (error instanceof QuotaError) return 'quota-exceeded';
  if (error instanceof ModelHttpError) return `model-http-${error.status}`;
  if (error instanceof ModelNotSetError) return 'model-not-set';
  if (error instanceof ModelTruncatedError) return 'model-truncated';
  if (error instanceof BatchMismatch) return 'model-bad-vectors';
  const message = error instanceof Error ? error.message : '';
  const name = error instanceof Error ? error.name : '';
  const http = /^(?:LLM|embedding) HTTP ([1-5][0-9]{2})(?::|$)/.exec(message);
  if (http) return `model-http-${http[1]}`;
  if (/^model did not return valid JSON/.test(message) || error instanceof SyntaxError || name === 'ZodError') return 'model-invalid-json';
  if (name === 'TimeoutError' || name === 'AbortError') return 'model-timeout';
  return 'model-error';
}
