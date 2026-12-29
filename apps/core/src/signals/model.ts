import type { Kysely } from 'kysely';
import type { ZodType } from 'zod';
import type { Database } from '../db/types.ts';
import type { LlmFeatureConfig } from '../enrich/config.ts';
import type { ChatMessage } from '../enrich/llm.ts';
import { completeJson } from '../enrich/complete.ts';
export { modelErrorCode } from '../enrich/errors.ts';

export interface ModelUsage { calls: number; inputTokens: number; outputTokens: number; byFeature: Record<string, number> }
/** The only way signals code reaches a model: JSON in a zod shape, through llm.ts's mutex, metered. */
export interface SignalModel {
  json<T>(feature: string, messages: ChatMessage[], schema: ZodType<T>, maxTokens?: number, opts?: { enforceBudget?: boolean }): Promise<T>;
  usage: ModelUsage;
}

export class ModelBudgetExceeded extends Error {}

/**
 * The configured LLM, charged to the workspace. With `record: false` (the read-only dry run) no llm_usage
 * row is written; usage is still counted. `maxCalls` bounds one run (each retry counts).
 */
export function signalModel(db: Kysely<Database>, workspaceId: string, cfg: LlmFeatureConfig,
  opts: { record?: boolean; maxCalls?: number; signal?: AbortSignal; onCall?: (feature: string, ms: number) => void } = {}): SignalModel {
  const usage: ModelUsage = { calls: 0, inputTokens: 0, outputTokens: 0, byFeature: {} };
  return {
    usage,
    async json(feature, messages, schema, maxTokens = 2048, callOpts: { enforceBudget?: boolean } = {}) {
      if (opts.maxCalls !== undefined && usage.calls >= opts.maxCalls) throw new ModelBudgetExceeded();
      const start = Date.now();
      try {
        return await completeJson(db, `social_${feature}`, cfg, messages, schema, { workspaceId, record: opts.record, maxTokens, signal: opts.signal,
          enforceBudget: callOpts.enforceBudget !== false,
          onUsage: u => { usage.calls++; usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens;
            usage.byFeature[feature] = (usage.byFeature[feature] ?? 0) + 1; } });
      } finally { opts.onCall?.(feature, Date.now() - start); }
    },
  };
}
