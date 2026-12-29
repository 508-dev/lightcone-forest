/**
 * Where every table in the `lf` schema stands for account export and account deletion.
 *
 * Adding a table means deciding its export and deletion treatment here. The inventory test lists every
 * table in a migrated database and fails when one is missing, so the decision cannot be skipped.
 * Shared data (shared sources, public items, their enrichments and caches) belongs to no one and stays.
 */
export type ExportTreatment =
  | { mode: 'include'; omit?: readonly string[]; note?: string }
  | { mode: 'exclude'; reason: string };

export type DeletionTreatment =
  | 'delete'
  | 'anonymise'
  | 'keep';

export interface TableInventory {
  /** How the table links to a reader or a workspace. */
  link: string;
  /** Rows belong to one reader (`user`) rather than the whole workspace. */
  ownedBy?: 'user';
  /** What the export zip includes for this table. */
  export: ExportTreatment;
  /** What account deletion does with the table's rows. */
  delete: DeletionTreatment;
  note?: string;
}

export const ACCOUNT_INVENTORY: Readonly<Record<string, TableInventory>> = {
  // Tenancy and credentials.
  api_token: {
    link: 'workspace and user',
    ownedBy: 'user',
    export: { mode: 'exclude', reason: 'Stores token hashes; devices and feed readers are paired again on another install.' },
    delete: 'delete',
    note: 'Belongs to the user and their workspace; removed by cascade.',
  },
  app_user: {
    link: 'workspace (and the user id used across tables)',
    export: { mode: 'exclude', reason: 'Account identity is not part of the content export; a shared workspace would expose other members.' },
    delete: 'delete',
    note: 'The account row itself; workspace membership is removed with it.',
  },
  membership: {
    link: 'workspace and user',
    export: { mode: 'exclude', reason: 'Workspace membership is instance bookkeeping, not reader content.' },
    delete: 'delete',
  },
  login_identity: {
    link: 'user',
    ownedBy: 'user',
    export: { mode: 'exclude', reason: 'Contains the password hash and sign-in backoff state.' },
    delete: 'delete',
    note: 'Cascades from app_user; sessions and setup links follow.',
  },
  consent_record: {
    link: 'user',
    ownedBy: 'user',
    export: { mode: 'include', note: 'Accepted document versions and dates in consent.json; no IP address or user agent.' },
    delete: 'delete',
    note: 'Cascades from app_user; removed with the rest of the account.',
  },
  user_session: {
    link: 'user and workspace',
    ownedBy: 'user',
    export: { mode: 'exclude', reason: 'Session data and CSRF secrets are never exported.' },
    delete: 'delete',
  },
  setup_token: {
    link: 'user (through login_identity) or waitlist entry',
    ownedBy: 'user',
    export: { mode: 'exclude', reason: 'One-time link token hashes are credentials.' },
    delete: 'delete',
    note: 'User tokens cascade from the account; waitlist tokens cascade when the waitlist entry goes.',
  },
  waitlist_entry: {
    link: 'email address only; no user or workspace',
    export: { mode: 'exclude', reason: 'Waitlist entries are personal data, not account content; removed via the link, the operator or expiry.' },
    delete: 'delete',
    note: 'Deleted on request by link or operator, after the invitation is used, after 7 days unconfirmed or 12 months confirmed, and when an account with the same address is deleted.',
  },
  llm_usage: {
    link: 'workspace (nullable)',
    export: { mode: 'include', note: 'Counts and models in usage.json; no workspace link.' },
    delete: 'anonymise',
    note: 'workspace_id is set to null by the foreign key; the usage counts stay.',
  },
  quota_plan: {
    link: 'instance-wide plan definitions (workspace.plan names one)',
    export: { mode: 'exclude', reason: 'Operator-defined plan limits, not reader content.' },
    delete: 'keep',
    note: 'Plans are instance configuration; a workspace only holds its plan name.',
  },
  workspace_billing: {
    link: 'workspace; Stripe customer and subscription ids',
    export: { mode: 'include', note: 'Billing state, dates and Stripe customer/subscription ids in billing.json; no card data.' },
    delete: 'delete',
    note: 'Deleted with the workspace after a cleanup job cancels the Stripe subscription and deletes the customer.',
  },
  stripe_event: {
    link: 'instance (no account)',
    export: { mode: 'exclude', reason: 'Processed Stripe webhook event ids, kept 30 days to make replays no-ops; no reader data.' },
    delete: 'keep',
    note: 'Instance-wide replay protection; purged after 30 days.',
  },
  quota_exclusion: {
    link: 'workspace and held item',
    export: { mode: 'exclude', reason: 'Quota hold markers; the held items themselves are exported.' },
    delete: 'delete',
    note: 'Cascades with the item or workspace; a held item is still exported with its other personal items.',
  },

  // Workspace and sources.
  workspace: {
    link: 'workspace',
    export: { mode: 'include', omit: ['id', 'slug', 'created_at', 'updated_at'], note: 'Name in manifest.json.' },
    delete: 'delete',
    note: 'Deleted only when the user is its only member; a shared workspace stays for the other members.',
  },
  source: {
    link: 'workspace when personal; shared sources belong to no one',
    export: { mode: 'include', note: 'Feeds in subscriptions.opml, social accounts in social.json, newsletters in newsletters.json, other subscriptions sanitised in sources.json; URLs have credentials removed.' },
    delete: 'delete',
    note: 'Personal sources of a deleted workspace go; shared sources stay.',
  },
  subscription: {
    link: 'workspace and source',
    export: { mode: 'include', note: 'Active RSS subscriptions in subscriptions.opml; source metadata in sources.json. Pack provenance (pack_id) is not exported; imported feeds belong to the reader.' },
    delete: 'delete',
  },
  source_credential: {
    link: 'workspace and user',
    ownedBy: 'user',
    export: { mode: 'include', omit: ['secret', 'session_tokens'], note: 'The member\'s own account metadata in social.json without credentials or session tokens.' },
    delete: 'delete',
    note: 'Encrypted credentials belong to the user and go with the account; social feeds and appearances follow.',
  },
  social_feed: {
    link: 'workspace and credential',
    export: { mode: 'include', omit: ['cursor_state'], note: 'Configured feeds in social.json without credentials.' },
    delete: 'delete',
  },
  item_appearance: {
    link: 'workspace, item and social feed',
    export: { mode: 'include', omit: ['appearance_key'], note: 'Appearances of personal captured items in captures.json.' },
    delete: 'delete',
  },
  newsletter_connection: {
    link: 'workspace, user and source',
    ownedBy: 'user',
    export: { mode: 'include', omit: ['secret'], note: 'The member\'s own mailbox settings in newsletters.json without the mailbox secret.' },
    delete: 'delete',
  },

  forwarding_address: {
    link: 'workspace (and the user who made it, nullable)',
    export: { mode: 'exclude', reason: 'A private receiving address works like a password: anyone who has it can send mail to the workspace. A new install makes a new one.' },
    delete: 'delete',
    note: 'Deleted with its workspace; if the user who made it is deleted from a shared workspace, the address stays and user_id is cleared. Forwarded newsletters are ordinary personal items and are exported with them.',
  },
  forwarding_message: {
    link: 'workspace and forwarding address',
    export: { mode: 'exclude', reason: 'Sender, subject and time of the last few forwarded messages, kept 7 days so the reader can find a confirmation code; the newsletters themselves are exported as items.' },
    delete: 'delete',
    note: 'Deleted with its address (rotation, turning it off) and with the workspace; purged after 7 days.',
  },

  // Items and shared catalogue.
  item: {
    link: 'workspace when personal; shared items belong to no one',
    export: { mode: 'include', note: 'Personal captures, including Reddit and Instagram posts with author handles, in captures.json; newsletter items in newsletters.json; and enough item data for votes in votes.json. Shared items are not exported.' },
    delete: 'delete',
    note: 'Personal items of a deleted workspace, including Instagram captures, go; shared items and their enrichments stay.',
  },
  listing: {
    link: 'source (shared catalogue)',
    export: { mode: 'exclude', reason: 'Shared catalogue ordering is fetched again, not reader data.' },
    delete: 'keep',
    note: 'Shared listings stay; a personal listing cascades with its source.',
  },
  listing_entry: {
    link: 'listing and item (shared catalogue)',
    export: { mode: 'exclude', reason: 'Part of the shared listing catalogue.' },
    delete: 'keep',
    note: 'Shared entries stay; an entry of a personal item cascades with the item.',
  },
  enrichment: {
    link: 'via item',
    export: { mode: 'exclude', reason: 'Derived caches and embeddings; editions carry rendered summaries and traces.' },
    delete: 'keep',
    note: 'Shared enrichments stay; enrichments of personal items cascade with the item.',
  },
  theme_embedding: {
    link: 'shared (no workspace)',
    export: { mode: 'exclude', reason: 'Shared embedding cache keyed by text, not reader data.' },
    delete: 'keep',
  },
  workspace_theme_embedding: {
    link: 'workspace',
    export: { mode: 'exclude', reason: 'Derived query-embedding cache for interest and mute text.' },
    delete: 'delete',
  },
  story_pair_answer: {
    link: 'workspace and items',
    export: { mode: 'exclude', reason: 'Model answer cache for story grouping.' },
    delete: 'delete',
    note: 'Per-workspace grouping answers, including pairs with a personal item; shared-item pairs live in story_pair_answer_shared.',
  },
  story_pair_answer_shared: {
    link: 'shared items and prompt',
    export: { mode: 'exclude', reason: 'Shared model answer cache for pairs of shared items; no workspace or reader data.' },
    delete: 'keep',
    note: 'Shared-item pairs only; personal pairs stay workspace-scoped.',
  },
  work_claim: {
    link: 'shared instance state',
    export: { mode: 'exclude', reason: 'Short leases for shared model and cache work; no reader data.' },
    delete: 'keep',
    note: 'Expired leases are taken over by the next caller; nothing belongs to an account.',
  },

  // Editions and social digests.
  edition: {
    link: 'workspace',
    export: { mode: 'include', note: 'Each edition as editions/<kind>-<period>.html and .json.' },
    delete: 'delete',
  },
  edition_topic: {
    link: 'workspace',
    export: { mode: 'exclude', reason: 'Topic centroids used by feedback links; editions carry the rendered topics.' },
    delete: 'delete',
  },
  social_digest: {
    link: 'workspace',
    export: { mode: 'exclude', reason: 'Generated digest data; editions carry the social signals shown.' },
    delete: 'delete',
  },

  // The reader's taste and history.
  preference_event: {
    link: 'workspace, user and item (or theme/topic text)',
    ownedBy: 'user',
    export: { mode: 'include', note: 'The member\'s own votes, theme/topic feedback and clicks in votes.json with item matching data.' },
    delete: 'delete',
    note: 'The user\'s own votes and clicks are deleted, including in a shared workspace.',
  },
  interest: {
    link: 'workspace and user',
    export: { mode: 'include', note: 'Every interest and its state in interests.json; accepted ones also in filter.json.' },
    delete: 'anonymise',
    note: 'Kept with a shared workspace and user_id cleared; deleted with a sole workspace.',
  },
  interest_proposal: {
    link: 'workspace and user',
    export: { mode: 'include', note: 'Proposal history in interests.json (no user ids).' },
    delete: 'anonymise',
    note: 'Kept with the shared workspace and user_id cleared; deleted with a sole workspace.',
  },
  interest_job: {
    link: 'workspace and user',
    ownedBy: 'user',
    export: { mode: 'exclude', reason: 'Transient proposal job status, not reader data.' },
    delete: 'delete',
  },
  text_mute: {
    link: 'workspace',
    export: { mode: 'include', note: 'Mutes in interests.json; active ones also in filter.json.' },
    delete: 'delete',
  },
  setting_change: {
    link: 'workspace and user',
    export: { mode: 'include', omit: ['user_id'], note: 'Settings history in settings.json without user ids.' },
    delete: 'anonymise',
    note: 'History stays for a shared workspace with user_id cleared; deleted with a sole workspace.',
  },

  // Settings, schedule and instance-wide state.
  workspace_setting: {
    link: 'workspace',
    export: { mode: 'include', note: 'All stored settings in settings.json (the portable subset is also in filter.json).' },
    delete: 'delete',
  },
  edition_schedule: {
    link: 'workspace and user (updated_by)',
    export: { mode: 'include', omit: ['last_run_id', 'updated_by'], note: 'Schedule in schedules.json.' },
    delete: 'anonymise',
    note: 'A shared workspace keeps its schedule with updated_by cleared; a sole workspace deletes it.',
  },
  pipeline_run: {
    link: 'workspace and user',
    export: { mode: 'exclude', reason: 'Run history is operational state, not reader content.' },
    delete: 'anonymise',
    note: 'A shared workspace keeps run history with user_id cleared; a sole workspace deletes it.',
  },
  pipeline_step: {
    link: 'workspace and pipeline run',
    export: { mode: 'exclude', reason: 'Part of the operational run history.' },
    delete: 'delete',
  },
  hn_fetch_claim: {
    link: 'shared instance state and pipeline run',
    export: { mode: 'exclude', reason: 'Instance-wide Hacker News fetch claim.' },
    delete: 'keep',
    note: 'The shared claim stays; its run link is cleared if that run goes.',
  },
  embedding_job: {
    link: 'instance and user (requested_by)',
    export: { mode: 'exclude', reason: 'Instance-wide re-embedding job state.' },
    delete: 'anonymise',
    note: 'The job record stays with requested_by cleared.',
  },
  instance_setting: {
    link: 'instance',
    export: { mode: 'exclude', reason: 'Instance-wide settings, including encrypted model API keys.' },
    delete: 'keep',
  },
  instance_setting_change: {
    link: 'instance and user',
    export: { mode: 'exclude', reason: 'Instance admin history is not a reader\'s workspace export.' },
    delete: 'anonymise',
    note: 'History keeps the change and loses the user name (user_id set null).',
  },
  admin_action: {
    link: 'instance and user (actor and optional target)',
    export: { mode: 'exclude', reason: 'Operator console audit log is instance bookkeeping, not reader content.' },
    delete: 'anonymise',
    note: 'Actor and target links are cleared (set null) when an account is deleted; the action and time stay.',
  },
  error_event: {
    link: 'instance (no account)',
    export: { mode: 'exclude', reason: 'Instance-wide sanitised error records hold no account or reader data.' },
    delete: 'keep',
    note: 'Operational error tracking: time, route or task, sanitised code and stack frames only; purged after 14 days.',
  },
  mail_send: {
    link: 'workspace and user (nullable); recipient address',
    export: { mode: 'exclude', reason: 'Delivery records hold the recipient address and no message content.' },
    delete: 'delete',
    note: 'Rows for the account or its address go on account deletion; a sole workspace cascade also clears its rows. Purged after 30 days.',
  },
  limit_hit: {
    link: 'instance (no account or address)',
    export: { mode: 'exclude', reason: 'Hourly cap-hit counters for the operator console; no reader data.' },
    delete: 'keep',
    note: 'Operational counters of signup and global mail cap hits by hour; no addresses, purged after 30 days.',
  },
  signup_request: {
    link: 'email address only; no user or workspace',
    export: { mode: 'exclude', reason: 'Short-lived public request row holding only the normalised email address.' },
    delete: 'delete',
    note: 'Holds the address only while a public reset, resend or waitlist request is pending; deleted when the job finishes and by housekeeping within 24 hours. Deleted with an account of the same address.',
  },

  // Migration bookkeeping.
  kysely_migration: {
    link: 'none',
    export: { mode: 'exclude', reason: 'Migration bookkeeping.' },
    delete: 'keep',
  },
  kysely_migration_lock: {
    link: 'none',
    export: { mode: 'exclude', reason: 'Migration bookkeeping.' },
    delete: 'keep',
  },
};

/** Tables whose rows belong to one reader; shared-workspace export keeps only the exporting member's rows. */
export const USER_OWNED_TABLES: ReadonlySet<string> = new Set(
  Object.entries(ACCOUNT_INVENTORY).filter(([, entry]) => entry.ownedBy === 'user').map(([table]) => table),
);

export function exportTreatment(table: string): ExportTreatment {
  return ACCOUNT_INVENTORY[table]?.export ?? { mode: 'exclude', reason: 'Not classified in the account inventory.' };
}

export function deletionTreatment(table: string): DeletionTreatment {
  return ACCOUNT_INVENTORY[table]?.delete ?? 'keep';
}
