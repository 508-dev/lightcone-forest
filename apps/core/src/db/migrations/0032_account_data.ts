import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Account deletion (#28) follows the inventory in apps/core/src/account/inventory.ts.
 *
 * Deletion is one transaction as lf_system, so the database's foreign keys carry most of the work:
 * - rows that belong to a user or a sole workspace cascade;
 * - rows a shared workspace keeps after a member leaves anonymise their user link (on delete set null);
 * - shared sources, items, enrichments and caches have no owner to delete.
 *
 * No row is rewritten here, so forced row-level security needs no lifting. The nullable columns below
 * are needed before a set-null foreign key can fire.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table pipeline_run alter column user_id drop not null`.execute(db);
  await sql`alter table interest alter column user_id drop not null`.execute(db);
  await sql`alter table interest_proposal alter column user_id drop not null`.execute(db);

  const foreignKeys: Array<[table: string, name: string, definition: string]> = [
    // Sign-in state belongs to the user.
    ['login_identity', 'login_identity_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete cascade'],
    ['user_session', 'user_session_user_id_fkey', 'foreign key (user_id) references login_identity(user_id) on delete cascade'],
    ['user_session', 'user_session_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['setup_token', 'setup_token_user_id_fkey', 'foreign key (user_id) references login_identity(user_id) on delete cascade'],

    // Workspace settings history and schedules keep their rows for remaining members; the user link goes.
    ['setting_change', 'setting_change_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete set null'],
    ['setting_change', 'setting_change_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['edition_schedule', 'edition_schedule_last_run_id_fkey', 'foreign key (last_run_id) references pipeline_run(id) on delete set null'],
    ['edition_schedule', 'edition_schedule_updated_by_fkey', 'foreign key (updated_by) references app_user(id) on delete set null'],
    ['edition_schedule', 'edition_schedule_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],

    // Social credentials and their feeds and appearances belong to the user.
    ['source_credential', 'source_credential_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete cascade'],
    ['source_credential', 'source_credential_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['social_feed', 'social_feed_credential_id_workspace_id_fkey', 'foreign key (credential_id, workspace_id) references source_credential(id, workspace_id) on delete cascade'],
    ['social_feed', 'social_feed_source_id_fkey', 'foreign key (source_id) references source(id) on delete cascade'],
    ['social_feed', 'social_feed_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['item_appearance', 'item_appearance_item_id_fkey', 'foreign key (item_id) references item(id) on delete cascade'],
    ['item_appearance', 'item_appearance_social_feed_id_workspace_id_fkey', 'foreign key (social_feed_id, workspace_id) references social_feed(id, workspace_id) on delete cascade'],
    ['item_appearance', 'item_appearance_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],

    // Newsletters, digests and interest state.
    ['newsletter_connection', 'newsletter_connection_source_id_fkey', 'foreign key (source_id) references source(id) on delete cascade'],
    ['newsletter_connection', 'newsletter_connection_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete cascade'],
    ['newsletter_connection', 'newsletter_connection_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['social_digest', 'social_digest_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['interest', 'interest_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete set null'],
    ['interest', 'interest_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['workspace_theme_embedding', 'workspace_theme_embedding_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['interest_proposal', 'interest_proposal_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete set null'],
    ['interest_proposal', 'interest_proposal_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['interest_proposal', 'interest_proposal_workspace_id_interest_id_fkey', 'foreign key (workspace_id, interest_id) references interest(workspace_id, id) on delete cascade'],
    ['interest_proposal', 'interest_proposal_workspace_id_target_id_fkey', 'foreign key (workspace_id, target_id) references interest(workspace_id, id) on delete cascade'],
    ['interest_job', 'interest_job_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete cascade'],
    ['interest_job', 'interest_job_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['text_mute', 'text_mute_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['preference_event', 'preference_interest_fk', 'foreign key (workspace_id, interest_id) references interest(workspace_id, id) on delete cascade'],

    // Pipeline runs, claims and jobs.
    ['pipeline_run', 'pipeline_run_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete set null'],
    ['pipeline_run', 'pipeline_run_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['pipeline_step', 'pipeline_step_run_id_fkey', 'foreign key (run_id) references pipeline_run(id) on delete cascade'],
    ['pipeline_step', 'pipeline_step_workspace_id_fkey', 'foreign key (workspace_id) references workspace(id) on delete cascade'],
    ['hn_fetch_claim', 'hn_fetch_claim_run_id_fkey', 'foreign key (run_id) references pipeline_run(id) on delete set null'],
    ['api_token', 'api_token_pipeline_run_id_fkey', 'foreign key (pipeline_run_id) references pipeline_run(id) on delete set null'],
    ['embedding_job', 'embedding_job_requested_by_fkey', 'foreign key (requested_by) references app_user(id) on delete set null'],

    // Instance history loses the admin's name, not the change.
    ['instance_setting_change', 'instance_setting_change_user_id_fkey', 'foreign key (user_id) references app_user(id) on delete set null'],
  ];

  for (const [table, name, definition] of foreignKeys) {
    await sql`alter table ${sql.table(table)} drop constraint if exists ${sql.id(name)}`.execute(db);
    await sql`alter table ${sql.table(table)} add constraint ${sql.id(name)} ${sql.raw(definition)}`.execute(db);
  }
}

export async function down(): Promise<void> {
  throw new Error('The account data foreign-key migration is forward-only');
}
