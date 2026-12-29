import type { IngestItem } from '@lightcone-forest/schema';

/** Every platform whose posts feed the social signals step. Credentials exist only for Bluesky and Mastodon. */
export const SOCIAL_PLATFORMS = ['bluesky', 'mastodon', 'instagram'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];
/** Platforms captured directly rather than fetched through a connected credential. */
export const CAPTURE_SOCIAL_PLATFORMS = ['instagram'] as const;
export const SOCIAL_PLATFORM_LABELS: Record<SocialPlatform, string> = { bluesky: 'Bluesky', mastodon: 'Mastodon', instagram: 'Instagram' };
export function isSocialPlatform(value: string): value is SocialPlatform {
  return (SOCIAL_PLATFORMS as readonly string[]).includes(value);
}

export interface SocialActor { id: string; handle: string; name?: string }
export interface SocialData {
  localId?: string; server?: string;
  uri: string; cid?: string; links: string[];
  external?: {url:string;title:string;description:string};
  quote?: {uri:string;cid?:string;text?:string;links?:string[]}; reply?: {parent:string;root?:string};
  mediaDescriptions: string[]; languages: string[]; labels: string[];
  /** Bluesky labels the reader's content-label preferences set to "warn" (at fetch time). */
  warnLabels?: string[];
  indexedAt?: string; visibility: string; sensitive: boolean; spoilerText: string;
}
export interface SocialPost {
  item: IngestItem; data: SocialData; repostedBy?: SocialActor;
  appearanceKey: string; position: number;
}
export interface CursorState { highWater?: string; cursor?: string; pendingHighWater?: string }
export interface SocialFeed {
  id: string; workspace_id: string; credential_id: string; source_id: string;
  kind: 'following'|'custom'|'list'|'home'|'hashtag'; external_id: string; title: string;
  enabled: boolean; cursor_state: CursorState; last_fetch_at: Date|null; next_allowed_at: Date|null;
  last_error: string|null;
}
export interface SocialPage { posts: SocialPost[]; state: CursorState; received: number; error?:string }
