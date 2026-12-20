import type { ZodType } from 'zod';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { LlmFeatureConfig } from './config.ts';
import type { ChatMessage } from './llm.ts';
import { chatLlm } from './llm.ts';
import { insertLlmUsage } from './db.ts';
import { checkModelBudget, estimateChatTokens } from '../quotas.ts';
import type { BackgroundOperation } from '../models/concurrency.ts';
import { modelErrorCode } from './errors.ts';
import { recordErrorSafely } from '../operations/errors.ts';

/**
 * Parse JSON from a model's answer. Models differ: some wrap it in a ```json code fence, some add a line
 * before or after the fence, some add a sentence around a bare object. The parsed value is still validated
 * by the caller's schema; this only finds it.
 */
export function parseJsonContent(content: string): unknown {
  const trimmed = content.trim();
  const candidates = [trimmed];
  const fenced = /```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/.exec(trimmed);
  if (fenced) candidates.push(fenced[1]!.trim());
  for (const [open, close] of [['{', '}'], ['[', ']']] as const) {
    const start = trimmed.indexOf(open), end = trimmed.lastIndexOf(close);
    if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next reading
    }
  }
  return null;
}

/**
 * Ask the model for JSON matching `schema`, validating with zod and retrying
 * once (with a correction message) if the output is invalid. Writes an
 * llm_usage row for every model call. Throws if both attempts are invalid.
 */
export interface CompleteOptions {
  /** Charge the call to this workspace in llm_usage. */
  workspaceId?: string | null;
  /** Skip the llm_usage row (a read-only dry run); `onUsage` still sees every call. */
  record?: boolean;
  maxTokens?: number;
  signal?: AbortSignal;
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
  /** Set false for calls that should be counted but never blocked by the workspace token limit. */
  enforceBudget?: boolean;
  /** Precomputed quota feature flag for a whole operation, avoiding per-call reads. */
  quotasOn?: boolean;
  /** Shared state for a background operation's retries, so a later request waits for budget. */
  backgroundOperation?: BackgroundOperation;
}

export async function completeJson<T>(
  db: Kysely<Database>,
  feature: string,
  cfg: LlmFeatureConfig,
  messages: ChatMessage[],
  schema: ZodType<T>,
  opts: CompleteOptions = {},
): Promise<T> {
  let lastContent = '';
  const operation = opts.backgroundOperation ?? (cfg.background ? { started: false } : undefined);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (opts.record !== false && opts.enforceBudget !== false) {
      await checkModelBudget(db, opts.workspaceId, estimateChatTokens(messages), { quotasOn: opts.quotasOn });
    }
    let result;
    try {
      result = await chatLlm(cfg, messages, { ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}), signal: opts.signal,
        backgroundOperation: operation });
    } catch (error) {
      if (opts.record !== false) await recordErrorSafely(db, { place: 'model:chat', code: modelErrorCode(error), error });
      throw error;
    }
    opts.onUsage?.({ inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    if (opts.record !== false) await insertLlmUsage(db, {
      feature,
      workspaceId: opts.workspaceId,
      model: cfg.model,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      estimated: result.estimated === true,
    });
    lastContent = result.content;
    const parsed = parseJsonContent(lastContent);
    if (parsed != null) {
      const validated = schema.safeParse(parsed);
      if (validated.success) return validated.data;
    }
    if (attempt === 0) {
      messages.push({ role: 'assistant', content: lastContent });
      messages.push({
        role: 'user',
        content:
          'That was not valid JSON matching the required shape. Return JSON only, with no markdown or commentary.',
      });
    }
  }
  if (opts.record !== false) await recordErrorSafely(db, { place: 'model:chat', code: 'model-invalid-json' });
  throw new Error(`model did not return valid JSON (last content: ${lastContent.slice(0, 200)})`);
}
