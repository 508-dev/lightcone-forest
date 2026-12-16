import type { SocialSettings } from '../edition/settings.ts';
import type { JudgeRecord, MatchMethod } from './match.ts';
import type { ModelUsage } from './model.ts';
import type { Network } from './load.ts';

export type Stance = 'supportive' | 'skeptical' | 'mocking' | 'mixed' | 'informational';
export const STANCES: readonly Stance[] = ['supportive', 'skeptical', 'mocking', 'mixed', 'informational'];

/** A post the digest refers to. Text is kept only for quotable posts; the rest count but are never shown. */
export interface DigestPost {
  id: string; network: Network; handle: string; name?: string; url: string | null;
  text: string | null; quotable: boolean; sensitive: boolean; engagement: number; weight: number; feeds: string[];
}
export interface DigestLink { postId: string; handle: string; url: string | null; text: string }
/**
 * What a model call is kept as: the input (non-public text withheld), the output only after code checked
 * it, and how many things were rejected, by reason code. Rejected model text is never kept: a post could
 * steer the model into repeating a non-public post, and the trace is stored and shown.
 */
export interface ModelTrace { input: string; output: unknown; rejected: Record<string, number> }
export interface NetworkReaction {
  network: Network; gist: string | null; stance: Stance; posts: number; authors: number; quotes: DigestLink[];
}
export interface DigestMatch { post: string; method: MatchMethod | 'cluster'; score: number; via?: string }
export interface DigestStory {
  key: string; itemIds: string[]; title: string; matches: DigestMatch[];
  /** Distinct authors, and the sum over authors of their highest feed weight (the ranking feature). */
  authors: number; attention: number; networks: Network[];
  reactions: NetworkReaction[]; reactionTrace?: ModelTrace;
}
export interface DigestCluster {
  id: string; members: string[]; authors: number; networks: Network[]; engagement: number;
  /** The best story for the centroid, and the model's answer when it was asked. */
  centroidStory?: { key: string; score: number; answer?: boolean; cached?: boolean };
  linkedStory?: string;
}
export interface DigestTopic {
  id: string; title: string; summary: string; networks: Network[];
  counts: { posts: number; authors: number; networks: number };
  links: DigestLink[]; score: number; reasons: string[];
  /** Unit centroid of the members' embeddings, rounded: the preference vector for topic feedback. */
  centroid: number[];
  trace: ModelTrace;
}
/** A kept sentence keeps its text; a rejected one keeps only its reason codes. */
export type SummarySentence = { ok: true; text: string } | { ok: false; reasons: string[] };
/** The summary as checked again at build time against the edition actually rendered. */
export interface SummaryCheck { text: string | null; fallback: boolean; sentences: SummarySentence[] }
export interface DigestSummary { text: string; fallback: boolean; sentences: SummarySentence[]; trace: ModelTrace | null }
export interface DigestFeed { id: string; title: string; kind: string; network: Network; posts: number; weight: number }

export interface SocialDigest {
  version: 1;
  day: string; timezone: string; builtAt: string;
  /** The embedding model the topic centroids come from (M10; older digests were tagged by migration 0027). */
  embeddingModel?: string;
  settings: SocialSettings;
  counts: { posts: number; eligible: number; matched: number; clustered: number; clusters: number; topics: number; judged: number };
  feeds: DigestFeed[];
  posts: Record<string, DigestPost>;
  stories: DigestStory[];
  clusters: DigestCluster[];
  topics: DigestTopic[];
  /** Story keys of the provisional leads the summary was written about. */
  leads: string[];
  summary: DigestSummary | null;
  judged: JudgeRecord[];
  /** Model answers by `${post}|${story}` and `cluster:${id}|${story}`, reused when the step runs again. */
  judgeCache: Record<string, boolean>;
  usage: ModelUsage;
  errors: string[];
}
