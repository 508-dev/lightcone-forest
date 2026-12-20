import { withLegacyEnv } from '../env.ts';

export interface LlmFeatureConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** True for the shared-sources background job: lower model-slot priority and requests-per-minute budget. */
  background?: boolean;
}

export interface EmbeddingConfig extends LlmFeatureConfig {
  /**
   * How the query side (preferences, interests, mutes) is worded before it is embedded: empty for no
   * prefix, or a template containing `{text}`. Documents (stories, themes, posts) are always embedded as
   * they are.
   */
  queryTemplate?: string;
}

export interface EnrichConfig {
  articleSummary: LlmFeatureConfig;
  discussionSummary: LlmFeatureConfig;
  embedding: EmbeddingConfig;
  discussionMaxChars: number;
  discussionMaxReplies: number;
  discussionCommentTruncate: number;
  articleSummaryMaxInput: number;
  embeddingBatchSize: number;
  waybackFallback: boolean;
}

export const trimBaseUrl = (value: string) => value.trim().replace(/\/+$/, '');

/**
 * The environment's model settings. They are the defaults: values saved under Settings → Models override
 * them (models/settings.ts). Nothing is assumed about the model: with no environment and nothing saved,
 * the endpoints are unset and the pipeline asks the reader to connect a model.
 */
export function readEnrichConfig(source: NodeJS.ProcessEnv = process.env): EnrichConfig {
  const env = withLegacyEnv(source);
  const baseUrl = trimBaseUrl(env.LF_LLM_BASE_URL ?? '');
  const model = (env.LF_LLM_MODEL ?? '').trim();
  const apiKey = env.LF_LLM_API_KEY || undefined;
  return {
    articleSummary: { baseUrl, model, apiKey },
    discussionSummary: { baseUrl, model, apiKey },
    embedding: {
      baseUrl: trimBaseUrl(env.LF_EMBEDDING_BASE_URL ?? ''),
      model: (env.LF_EMBEDDING_MODEL ?? '').trim(),
      apiKey: env.LF_EMBEDDING_API_KEY || undefined,
      queryTemplate: env.LF_EMBEDDING_QUERY_TEMPLATE ?? '',
    },
    discussionMaxChars: Number(env.LF_DISCUSSION_MAX_CHARS ?? 40000),
    discussionMaxReplies: Number(env.LF_DISCUSSION_MAX_REPLIES ?? 2),
    discussionCommentTruncate: Number(env.LF_DISCUSSION_COMMENT_TRUNCATE ?? 600),
    articleSummaryMaxInput: Number(env.LF_ARTICLE_SUMMARY_MAX_INPUT ?? 30000),
    embeddingBatchSize: Number(env.LF_EMBEDDING_BATCH_SIZE ?? 32),
    waybackFallback: env.LF_WAYBACK_FALLBACK !== 'false',
  };
}

/** Whether an endpoint has both a base URL and a model. */
export function endpointSet(cfg: LlmFeatureConfig): boolean {
  return cfg.baseUrl !== '' && cfg.model !== '';
}
