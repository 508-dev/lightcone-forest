export interface Workspace {
  id: string;
  name: string;
  slug: string;
  plan: string;
  is_demo: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface QuotaPlan {
  name: string;
  limits: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface QuotaExclusion {
  item_id: string;
  workspace_id: string;
  day: Date;
  reason: 'newsletters' | 'captures' | 'model_tokens';
  created_at: Date;
}

export interface AppUser {
  id: string;
  workspace_id: string;
  handle: string;
  display_name: string | null;
  is_admin: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface Membership {
  id: string;
  workspace_id: string;
  user_id: string;
  role: string;
  created_at: Date;
}

export interface Source {
  id: string;
  kind: string;
  platform: string;
  key: string;
  scope: 'shared' | 'personal';
  owner_workspace_id: string | null;
  config: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface Subscription {
  id: string;
  workspace_id: string;
  source_id: string;
  folder: string | null;
  folder_order: number;
  ended_at: Date | null;
  added_at: Date;
  pack_id: string | null;
  created_at: Date;
}

export interface Item {
  id: string;
  source_id: string;
  source_platform: string;
  source_item_id: string;
  type: string;
  url: string | null;
  title: string | null;
  content_text: string | null;
  content_html: string | null;
  actor: unknown;
  published_at: Date | null;
  fetched_at: Date | null;
  thread_root: string | null;
  thread_parent: string | null;
  engagement: unknown;
  provenance: unknown;
  raw: unknown;
  owner_workspace_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface Listing {
  id: string;
  source_id: string;
  key: string;
  created_at: Date;
  updated_at: Date;
}

export interface ListingEntry {
  id: string;
  listing_id: string;
  item_id: string;
  rank: number;
  created_at: Date;
  updated_at: Date;
}

export interface Enrichment {
  id: string;
  item_id: string;
  kind: string;
  input_hash: string;
  prompt_version: string;
  model: string;
  status: 'pending' | 'done' | 'failed' | 'unsupported';
  output: unknown;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface Edition {
  id: string;
  workspace_id: string;
  kind: string;
  period: string;
  title: string | null;
  html: string | null;
  trace: unknown;
  /** Structured render input for editions built since #22; older editions have null. */
  data: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface ApiToken {
  id: string;
  user_id: string;
  workspace_id: string;
  name: string;
  scopes: string[];
  token_hash: string;
  source_id: string | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface LlmUsage {
  id: string;
  workspace_id: string | null;
  feature: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: string | null;
  estimated: boolean;
  created_at: Date;
}

export interface ThemeEmbedding {
  id: string;
  theme_text: string;
  theme_norm: string;
  model: string;
  input_hash: string;
  embedding: number[];
  query_embedding: number[] | null;
  created_at: Date;
  updated_at: Date;
}

export interface PreferenceEvent {
  id: string;
  workspace_id: string;
  user_id: string;
  kind: 'like_story' | 'less_story' | 'like_theme' | 'less_theme' | 'like_topic' | 'less_topic' | 'mute_topic';
  item_id: string | null;
  theme_text: string | null;
  topic_embedding: number[] | null;
  edition_id: string | null;
  origin: 'edition' | 'left_out';
  created_at: Date;
  undone_at: Date | null;
}

export interface WorkspaceSetting {
  workspace_id: string;
  key: string;
  value: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface ErrorEvent {
  id: string;
  created_at: Date;
  place: string;
  code: string;
  stack: string;
}

export interface AdminAction {
  id: string;
  actor_user_id: string | null;
  target_user_id: string | null;
  source: 'console' | 'cli';
  action: 'suspend' | 'unsuspend' | 'plan_assign' | 'export' | 'waitlist_invite' | 'waitlist_remove' | 'billing_comp' | 'billing_uncomp';
  note: string | null;
  detail: unknown;
  created_at: Date;
}

export interface WorkspaceBilling {
  workspace_id: string;
  customer_id: string | null;
  subscription_id: string | null;
  subscription_status: 'active' | 'trialing' | 'past_due' | 'unpaid' | 'canceled' | 'incomplete' | 'incomplete_expired' | 'paused' | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  subscription_created_at: Date | null;
  subscription_ended_at: Date | null;
  sync_seq: number;
  applied_seq: number;
  customer_creation_seq: number;
  lapse_started_at: Date | null;
  grace_ends_at: Date | null;
  grace_notified_at: Date | null;
  paused_at: Date | null;
  deletion_warned_at: Date | null;
  deletion_due_at: Date | null;
  comped_at: Date | null;
  trial_ends_at: Date | null;
  updated_at: Date;
}

export interface StripeEvent {
  id: string;
  received_at: Date;
}

export interface WaitlistEntry {
  id: string;
  email: string;
  removal_nonce: string;
  removal_token_hash: string;
  confirmed_at: Date | null;
  invited_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface SignupRequest {
  id: string;
  kind: 'password-reset' | 'verify-resend' | 'waitlist-join';
  email: string;
  created_at: Date;
}

export interface LimitHit {
  kind: string;
  hour: Date;
  count: number;
  last_at: Date;
}

export interface MailSend {
  id: string;
  workspace_id: string | null;
  user_id: string | null;
  edition_id: string | null;
  token_id: string | null;
  token_nonce: string;
  message_id: string;
  recipient: string;
  rate_key: string;
  kind: string;
  status: 'queued' | 'sending' | 'sent' | 'failed' | 'unknown';
  attempts: number;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
  sent_at: Date | null;
}

export interface Database {
  workspace: Workspace;
  app_user: AppUser;
  membership: Membership;
  source: Source;
  subscription: Subscription;
  item: Item;
  listing: Listing;
  listing_entry: ListingEntry;
  enrichment: Enrichment;
  edition: Edition;
  api_token: ApiToken;
  llm_usage: LlmUsage;
  theme_embedding: ThemeEmbedding;
  preference_event: PreferenceEvent;
  workspace_setting: WorkspaceSetting;
  quota_plan: QuotaPlan;
  quota_exclusion: QuotaExclusion;
  admin_action: AdminAction;
  error_event: ErrorEvent;
  mail_send: MailSend;
  waitlist_entry: WaitlistEntry;
  limit_hit: LimitHit;
  signup_request: SignupRequest;
  workspace_billing: WorkspaceBilling;
  stripe_event: StripeEvent;
}
