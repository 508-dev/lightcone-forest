import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import {
  activeLegalDocuments, isConsentActive, loadLegalSettings, type LegalDocument, type LegalDocumentView, type LegalSettings,
} from './settings.ts';

export interface ConsentRecord {
  document: LegalDocument;
  version: string;
  accepted_at: Date;
}

export interface MissingConsent extends LegalDocumentView {
  /** The latest older version this account accepted, or null when there is no record yet. */
  previousVersion: string | null;
}

export interface ConsentState {
  settings: LegalSettings;
  active: boolean;
  missing: MissingConsent[];
}

/** Every consent record for one account, newest first, without ids or workspace data. */
export async function consentRecordsForUser(db: Kysely<Database>, userId: string): Promise<ConsentRecord[]> {
  return (await sql<ConsentRecord>`
    select document, version, accepted_at
    from consent_record where user_id = ${userId}
    order by accepted_at desc, document asc, version asc
  `.execute(db)).rows;
}

/** Which active documents this account has not yet accepted at their current versions. */
export async function missingConsents(
  db: Kysely<Database>, userId: string, settings?: LegalSettings,
): Promise<ConsentState> {
  const current = settings ?? await loadLegalSettings(db);
  const active = isConsentActive(current);
  if (!active) return { settings: current, active, missing: [] };
  const records = await consentRecordsForUser(db, userId);
  const previous = new Map<LegalDocument, string>();
  for (const record of records) {
    if (!previous.has(record.document)) previous.set(record.document, record.version);
  }
  const accepted = new Set(records.map(record => `${record.document}\u0000${record.version}`));
  const missing: MissingConsent[] = activeLegalDocuments(current)
    .filter(document => !accepted.has(`${document.document}\u0000${document.version}`))
    .map(document => ({
      ...document,
      previousVersion: previous.get(document.document) ?? null,
    }));
  return { settings: current, active, missing };
}

/** Record acceptance for the given active document views, one row per document. Stores no IP or user agent. */
export async function recordConsents(
  db: Kysely<Database>, userId: string, documents: readonly LegalDocumentView[], now = new Date(),
): Promise<void> {
  for (const document of documents) {
    await sql`insert into consent_record(user_id, document, version, accepted_at)
      values (${userId}, ${document.document}, ${document.version}, ${now}::timestamptz)
      on conflict (user_id, document, version) do nothing`.execute(db);
  }
}

export const CONSENT_CHANGED_MESSAGE = 'The documents changed while you were reading. Please review the new versions and accept them.';
export const ACCEPT_MESSAGE = 'Please accept the terms and privacy policy.';

export interface ShownVersions {
  termsVersion?: string;
  privacyVersion?: string;
}

/** Whether the hidden version fields match the published versions in this snapshot. */
export function shownVersionsMatch(settings: LegalSettings, shown: ShownVersions): boolean {
  return shown.termsVersion === settings.terms.version && shown.privacyVersion === settings.privacy.version;
}

export type BoundAcceptOutcome =
  | { status: 'accepted'; count: number }
  | { status: 'stale'; settings: LegalSettings; missing: MissingConsent[] }
  | { status: 'inactive' };

/** Compare the submitted hidden versions with a transaction snapshot, record only if they match. */
export async function acceptCurrentLegalBound(
  db: Kysely<Database>, userId: string, shown: ShownVersions, now = new Date(),
): Promise<BoundAcceptOutcome> {
  return db.transaction().execute(async trx => {
    const settings = await loadLegalSettings(trx);
    if (!isConsentActive(settings)) return { status: 'inactive' as const };
    if (!shownVersionsMatch(settings, shown)) {
      const state = await missingConsents(trx, userId, settings);
      return { status: 'stale' as const, settings, missing: state.missing };
    }
    const state = await missingConsents(trx, userId, settings);
    if (state.missing.length) await recordConsents(trx, userId, state.missing, now);
    return { status: 'accepted' as const, count: state.missing.length };
  });
}

/** Accept every current version the account is missing; returns how many document records were touched. */
export async function acceptCurrentLegal(
  db: Kysely<Database>, userId: string, settings?: LegalSettings, now = new Date(),
): Promise<number> {
  const state = await missingConsents(db, userId, settings);
  if (!state.missing.length) return 0;
  await recordConsents(db, userId, state.missing, now);
  return state.missing.length;
}
