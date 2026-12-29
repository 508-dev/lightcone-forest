import type { LlmFeatureConfig } from './config.ts';
import { abortableSleep, acquireModelSlot, BackgroundDeferredError, type BackgroundOperation } from '../models/concurrency.ts';
import { estimateChatTokens } from '../quotas.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmResult {
  content: string;
  inputTokens: number;
  outputTokens: number;
  /** True when the endpoint omitted usage and the counts are estimates. */
  estimated?: boolean;
}

const TIMEOUT_MS = 180_000;
const DEFAULT_MAX_TOKENS = 8_192;
const MAX_RETRY_TOKENS = 16_384;

/** The model used its whole output ceiling without producing an answer. */
export class ModelTruncatedError extends Error {
  constructor() {
    super('The model ran out of output tokens before answering.');
    this.name = 'ModelTruncatedError';
  }
}

/** An HTTP error from a model endpoint. `body` is for code to inspect, never for display. */
export class ModelHttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(kind: string, status: number, body: string) {
    super(`${kind} HTTP ${status}: ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
  }
}

/** The endpoint isn't set: no base URL or no model. */
export class ModelNotSetError extends Error {
  constructor(what: string) { super(`The ${what} model isn't set. Connect one under Settings → Models.`); }
}

/**
 * What an endpoint and model turned out to reject, learnt from a 400 and remembered for the life of the
 * process: some models refuse `temperature`, and some want `max_completion_tokens` instead of `max_tokens`.
 */
interface ChatQuirks { noTemperature?: boolean; maxCompletionTokens?: boolean }
const chatQuirks = new Map<string, ChatQuirks>();
const quirkKey = (cfg: LlmFeatureConfig) => JSON.stringify([cfg.baseUrl, cfg.model]);
export function knownChatQuirks(cfg: LlmFeatureConfig): ChatQuirks { return { ...chatQuirks.get(quirkKey(cfg)) }; }
export function forgetQuirks(): void { chatQuirks.clear(); }

/** Which parameter a 400 response complains about, if it's one we can leave out or rename. */
export function rejectedParameter(body: string, quirks: ChatQuirks): keyof ChatQuirks | null {
  const text = body.toLowerCase();
  if (!quirks.noTemperature && /temperature/.test(text)) return 'noTemperature';
  if (!quirks.maxCompletionTokens && /max_tokens/.test(text) && !/max_completion_tokens.*not supported/.test(text)) return 'maxCompletionTokens';
  return null;
}

/** The text of a chat message: a string, or text parts. Reasoning (`reasoning_content`, `<think>`) is never the answer. */
export function messageText(message: { content?: unknown } | undefined): string {
  const content = message?.content;
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
      ? (part as { text: string }).text : '')).join('')
    : '';
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*?<\/think>/i, '').trim();
}

export interface ChatRequestOptions { maxTokens: number; timeoutMs?: number; signal?: AbortSignal; interactive?: boolean; backgroundOperation?: BackgroundOperation }

async function chatAttempt(cfg: LlmFeatureConfig, messages: ChatMessage[], opts: ChatRequestOptions, key: string): Promise<LlmResult | null> {
  const quirks = chatQuirks.get(key) ?? {};
  const body: Record<string, unknown> = { model: cfg.model, messages };
  body[quirks.maxCompletionTokens ? 'max_completion_tokens' : 'max_tokens'] = opts.maxTokens;
  if (!quirks.noTemperature) body.temperature = 0;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
  });
  if (!res.ok) {
    const text = await res.text();
    const rejected = res.status === 400 || res.status === 422 ? rejectedParameter(text, quirks) : null;
    if (rejected) { chatQuirks.set(key, { ...quirks, [rejected]: true }); return null; }
    throw new ModelHttpError('LLM', res.status, text);
  }
  const data = (await res.json()) as {
    choices?: Array<{ finish_reason?: string | null; message?: { content?: unknown; reasoning_content?: unknown } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = data.choices?.[0];
  const cutOff = choice?.finish_reason === 'length';
  // A reply cut off inside a <think> block that never closes has no answer either.
  const content = cutOff ? messageText(choice?.message).replace(/<think>[\s\S]*$/i, '').trim() : messageText(choice?.message);
  if (cutOff && content === '') throw new ModelTruncatedError();
  const prompt = data.usage?.prompt_tokens;
  const completion = data.usage?.completion_tokens;
  const estimated = typeof prompt !== 'number' || typeof completion !== 'number';
  return {
    content,
    inputTokens: typeof prompt === 'number' ? prompt : estimateChatTokens(messages),
    outputTokens: typeof completion === 'number' ? completion : Math.max(0, Math.ceil(content.length / 4)),
    ...(estimated ? { estimated: true } : {}),
  };
}

/**
 * One chat completion. A 400 that names `temperature` or `max_tokens` is retried once without that
 * parameter (or with `max_completion_tokens`), and the endpoint and model remember it. A reply cut
 * off at the output ceiling with no answer is retried once with double the ceiling, up to 16,384.
 * Non-background callers keep their slot across retries; background callers re-acquire per request.
 */
export async function chatOnce(cfg: LlmFeatureConfig, messages: ChatMessage[], opts: ChatRequestOptions): Promise<LlmResult> {
  if (!cfg.baseUrl || !cfg.model) throw new ModelNotSetError('language');
  const key = quirkKey(cfg);
  let maxTokens = opts.maxTokens;
  let doubled = false;
  const bumpCeiling = (): boolean => {
    if (doubled) return false;
    const next = Math.min(MAX_RETRY_TOKENS, maxTokens * 2);
    if (next <= maxTokens) return false;
    doubled = true;
    maxTokens = next;
    return true;
  };
  if (!cfg.background) {
    const release = await acquireModelSlot('chat', opts.signal, { interactive: opts.interactive });
    try {
      for (;;) {
        try {
          const result = await chatAttempt(cfg, messages, { ...opts, maxTokens }, key);
          if (result) return result;
        } catch (error) {
          if (error instanceof ModelTruncatedError && bumpCeiling()) continue;
          throw error;
        }
      }
    } finally {
      release();
    }
  }
  for (;;) {
    const release = await acquireModelSlot('chat', opts.signal,
      { interactive: opts.interactive, background: true, operation: opts.backgroundOperation });
    try {
      const result = await chatAttempt(cfg, messages, { ...opts, maxTokens }, key);
      if (result) return result;
    } catch (error) {
      if (error instanceof ModelTruncatedError && bumpCeiling()) continue;
      throw error;
    } finally {
      release();
    }
  }
}

/** Errors worth retrying: no answer, or a server error. A 4xx won't change by waiting. */
export function retryable(error: unknown): boolean {
  if (error instanceof BackgroundDeferredError) return false;
  if (error instanceof ModelNotSetError) return false;
  if (error instanceof ModelTruncatedError) return false;
  if (error instanceof ModelHttpError) return error.status >= 500 || error.status === 429 || error.status === 408;
  return true;
}

async function withWakingRetry<T>(fn: () => Promise<T>, retries = 3, signal?: AbortSignal): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw signal.reason ?? error;
      if (!retryable(error)) break;
      if (attempt < retries) {
        // A local model may sleep when idle; give it time to wake before retrying.
        await abortableSleep(2000 * (attempt + 1), signal);
      }
    }
  }
  throw lastError;
}

/** Run one chat completion through the process-wide chat slot, with waking-up retries. */
export async function chatLlm(
  cfg: LlmFeatureConfig,
  messages: ChatMessage[],
  opts: { maxTokens?: number; signal?: AbortSignal; backgroundOperation?: BackgroundOperation } = {},
): Promise<LlmResult> {
  return withWakingRetry(() => chatOnce(cfg, messages, {
    maxTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS, signal: opts.signal, backgroundOperation: opts.backgroundOperation,
  }), 3, opts.signal);
}
