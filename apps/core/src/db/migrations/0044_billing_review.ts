import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Billing review 1 fixes (#34):
 * - `cancel_at_period_end` remembers whether an active subscription renews or ends at period end
 *   so the Billing page can say "Renews on" or "Ends on" (a boolean, no extra Stripe data).
 * - `subscription_created_at` / `subscription_ended_at` let a fetched subscription replace the
 *   stored one only when the stored one ended and the new one was created after it, so late events
 *   for an older subscription cannot move state backwards.
 * - `sync_seq` is a per-workspace monotonic reservation counter: each webhook sync reserves a
 *   sequence under the workspace advisory lock, fetches Stripe outside a database transaction, and
 *   only applies its result if no newer sync reserved the workspace since. A stale fetch therefore
 *   cannot overwrite a newer one, and the database lock is never held across the HTTP call.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table workspace_billing
    add column cancel_at_period_end boolean not null default false,
    add column subscription_created_at timestamptz,
    add column subscription_ended_at timestamptz,
    add column sync_seq integer not null default 0`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The billing review migration is forward-only');
}
