import type { Kysely } from 'kysely';
import type { ZodType } from 'zod';
import type { Database } from '../db/types.ts';
import type { LlmFeatureConfig } from '../enrich/config.ts';
import type { ChatMessage } from '../enrich/llm.ts';
import { completeJson } from '../enrich/complete.ts';

export interface ModelUsage { calls: number; inputTokens: number; outputTokens: number; byFeature: Record<string, number> }
/** The only way signals code reaches a model: JSON in a zod shape, through llm.ts's mutex, metered. */
export interface SignalModel {
  json<T>(feature: string, messages: ChatMessage[], schema: ZodType<T>, maxTokens?: number): Promise<T>;
  usage: ModelUsage;
}

export class ModelBudgetExceeded extends Error {}

/**
 * A model error as a short code. Error messages can carry model output (an invalid-JSON error quotes
 * it), and model output can repeat a prompt's non-public posts, so only the kind of failure is kept.
 */
export function modelErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : '';
  if (/^model did not return valid JSON/.test(message) || error instanceof SyntaxError || name === 'ZodError') return 'model-invalid-json';
  const http = /LLM HTTP (\d{3})/.exec(message);
  if (http) return `model-http-${http[1]}`;
  if (name === 'TimeoutError' || name === 'AbortError') return 'model-timeout';
  return 'model-error';
}

/**
 * The configured LLM, charged to the workspace. With `record: false` (the read-only dry run) no llm_usage
 * row is written; usage is still counted. `maxCalls` bounds one run (each retry counts).
 */
export function signalModel(db: Kysely<Database>, workspaceId: string, cfg: LlmFeatureConfig,
  opts: { record?: boolean; maxCalls?: number; onCall?: (feature: string, ms: number) => void } = {}): SignalModel {
  const usage: ModelUsage = { calls: 0, inputTokens: 0, outputTokens: 0, byFeature: {} };
  return {
    usage,
    async json(feature, messages, schema, maxTokens = 600) {
      if (opts.maxCalls !== undefined && usage.calls >= opts.maxCalls) throw new ModelBudgetExceeded();
      const start = Date.now();
      try {
        return await completeJson(db, `social_${feature}`, cfg, messages, schema, { workspaceId, record: opts.record, maxTokens,
          onUsage: u => { usage.calls++; usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens;
            usage.byFeature[feature] = (usage.byFeature[feature] ?? 0) + 1; } });
      } finally { opts.onCall?.(feature, Date.now() - start); }
    },
  };
}
