import type { LlmFeatureConfig } from '../enrich/config.ts';
import { chatOnce, ModelHttpError, ModelNotSetError, ModelTruncatedError } from '../enrich/llm.ts';
import { embedOnce } from '../enrich/embedding.ts';

/**
 * The "Test" buttons: one tiny request to an endpoint, reported in plain words. Nothing the server sends
 * back is shown, only what kind of answer it was.
 */
export type CheckKind = 'works' | 'unset' | 'connect' | 'unauthorized' | 'model' | 'url' | 'answer' | 'http';
export interface CheckResult { ok: boolean; kind: CheckKind; message: string; dimensions?: number }

const TIMEOUT_MS = 20_000;

function describeFailure(error: unknown, cfg: LlmFeatureConfig): CheckResult {
  if (error instanceof ModelNotSetError) return { ok: false, kind: 'unset', message: 'Enter a base URL and a model first.' };
  if (error instanceof ModelTruncatedError) return { ok: false, kind: 'answer', message: error.message };
  if (error instanceof ModelHttpError) {
    const body = error.body.toLowerCase();
    if (error.status === 401 || error.status === 403) {
      return { ok: false, kind: 'unauthorized', message: 'Unauthorized: the server refused the API key. Check or replace it.' };
    }
    const aboutModel = /model/.test(body) && /(not[ _-]?found|does not exist|doesn't exist|unknown|no such|not available|invalid model|not a valid model)/.test(body);
    if (aboutModel || (error.status === 404 && /model/.test(body))) {
      return { ok: false, kind: 'model', message: `Model not found: the server doesn't know “${cfg.model}”. Check the model name.` };
    }
    if (error.status === 404 || error.status === 405) {
      return { ok: false, kind: 'url', message: 'The server answered, but not as an OpenAI-compatible API. Check the base URL; it usually ends in /v1.' };
    }
    return { ok: false, kind: 'http', message: `The server answered with an error (HTTP ${error.status}). Check the settings and the server's log.` };
  }
  if (error instanceof SyntaxError) {
    return { ok: false, kind: 'url', message: 'The server answered, but not with JSON. Check the base URL; it usually ends in /v1.' };
  }
  return { ok: false, kind: 'connect', message: `Can't connect to ${displayHost(cfg.baseUrl)}. Check the base URL and that the server is running and reachable from the core.` };
}

function displayHost(baseUrl: string): string {
  try { const url = new URL(baseUrl); return `${url.protocol}//${url.host}`; } catch { return 'that address'; }
}

export async function checkChat(cfg: LlmFeatureConfig): Promise<CheckResult> {
  try {
    const result = await chatOnce(cfg, [{ role: 'user', content: 'Reply with the word OK.' }], { maxTokens: 512, timeoutMs: TIMEOUT_MS, interactive: true });
    if (!result.content.trim()) {
      return { ok: false, kind: 'answer', message: 'The model answered without any text. Check that this is a chat model.' };
    }
    return { ok: true, kind: 'works', message: `Works: ${cfg.model} answered.` };
  } catch (error) {
    return describeFailure(error, cfg);
  }
}

export async function checkEmbedding(cfg: LlmFeatureConfig): Promise<CheckResult> {
  try {
    const { vectors: [vector] } = await embedOnce(cfg, ['Lightcone Forest connection test'], { timeoutMs: TIMEOUT_MS, interactive: true });
    if (!vector?.length || !vector.every(Number.isFinite)) {
      return { ok: false, kind: 'answer', message: 'The server answered without a vector. Check that this is an embedding model.' };
    }
    return { ok: true, kind: 'works', message: `Works: ${cfg.model} returns vectors of size ${vector.length}.`, dimensions: vector.length };
  } catch (error) {
    if (error instanceof Error && /vectors for/.test(error.message)) {
      return { ok: false, kind: 'answer', message: 'The server answered without a vector. Check that this is an embedding model.' };
    }
    return describeFailure(error, cfg);
  }
}
