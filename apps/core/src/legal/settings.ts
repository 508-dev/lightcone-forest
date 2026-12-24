import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

/** The two legal documents a reader accepts on a hosted instance. */
export const LEGAL_DOCUMENTS = ['terms', 'privacy'] as const;
export type LegalDocument = typeof LEGAL_DOCUMENTS[number];

export const LEGAL_SETTING_KEY = 'legal';
export const LEGAL_TITLES: Record<LegalDocument, string> = {
  terms: 'Terms of use',
  privacy: 'Privacy policy',
};
export const LEGAL_NOUNS: Record<LegalDocument, string> = {
  terms: 'terms of use',
  privacy: 'privacy policy',
};

export interface LegalDocumentSettings {
  version: string;
  url: string;
}
export interface LegalSettings {
  terms: LegalDocumentSettings;
  privacy: LegalDocumentSettings;
}

export interface LegalInput {
  termsVersion: string;
  termsUrl: string;
  privacyVersion: string;
  privacyUrl: string;
}
export type LegalField = keyof LegalInput;

export class LegalSettingsError extends Error {
  readonly errors: Partial<Record<LegalField, string>>;
  constructor(errors: Partial<Record<LegalField, string>>) {
    super('Check the legal settings.');
    this.name = 'LegalSettingsError';
    this.errors = errors;
  }
}

const MAX_VERSION_LENGTH = 100;
const MAX_URL_LENGTH = 2000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f\p{Cf}]/u;

export function emptyLegalSettings(): LegalSettings {
  return { terms: { version: '', url: '' }, privacy: { version: '', url: '' } };
}

function documentSettings(raw: unknown): LegalDocumentSettings {
  if (!raw || typeof raw !== 'object') return { version: '', url: '' };
  const value = raw as { version?: unknown; url?: unknown };
  return {
    version: typeof value.version === 'string' ? value.version.trim() : '',
    url: typeof value.url === 'string' ? value.url.trim() : '',
  };
}

function parseSettings(raw: unknown): LegalSettings {
  if (!raw || typeof raw !== 'object') return emptyLegalSettings();
  const value = raw as { terms?: unknown; privacy?: unknown };
  return { terms: documentSettings(value.terms), privacy: documentSettings(value.privacy) };
}

/** Operator legal settings from `instance_setting`. Blank means consent is off. */
export async function loadLegalSettings(db: Kysely<Database>): Promise<LegalSettings> {
  const value = (await sql<{ value: unknown }>`
    select value from instance_setting where key = ${LEGAL_SETTING_KEY}
  `.execute(db)).rows[0]?.value;
  return parseSettings(value);
}

/** Both documents are configured with a version and an http(s) URL. */
export function isConsentActive(settings: LegalSettings): boolean {
  return LEGAL_DOCUMENTS.every(document => settings[document].version !== '' && settings[document].url !== '');
}

export interface LegalDocumentView {
  document: LegalDocument;
  title: string;
  noun: string;
  version: string;
  url: string;
}

/** Active documents in display order; empty when consent is off. */
export function activeLegalDocuments(settings: LegalSettings): LegalDocumentView[] {
  if (!isConsentActive(settings)) return [];
  return LEGAL_DOCUMENTS.map(document => ({
    document,
    title: LEGAL_TITLES[document],
    noun: LEGAL_NOUNS[document],
    version: settings[document].version,
    url: settings[document].url,
  }));
}

function httpsUrl(raw: string): string | null {
  if (!raw || raw.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href.length <= MAX_URL_LENGTH ? url.href : null;
  } catch {
    return null;
  }
}

function validVersion(raw: string): boolean {
  return raw.length > 0 && raw.length <= MAX_VERSION_LENGTH && !CONTROL_CHARS.test(raw);
}

export function validateLegalSettings(input: Partial<Record<LegalField, unknown>>): LegalInput {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const termsVersion = text(input.termsVersion);
  const termsUrlRaw = text(input.termsUrl);
  const privacyVersion = text(input.privacyVersion);
  const privacyUrlRaw = text(input.privacyUrl);
  const errors: Partial<Record<LegalField, string>> = {};
  const any = Boolean(termsVersion || termsUrlRaw || privacyVersion || privacyUrlRaw);

  if (any) {
    if (!validVersion(termsVersion)) errors.termsVersion = `Enter the current terms version, up to ${MAX_VERSION_LENGTH} characters.`;
    if (!validVersion(privacyVersion)) errors.privacyVersion = `Enter the current privacy policy version, up to ${MAX_VERSION_LENGTH} characters.`;
    if (!termsUrlRaw) errors.termsUrl = 'Enter the terms document URL.';
    if (!privacyUrlRaw) errors.privacyUrl = 'Enter the privacy policy document URL.';
  }
  const termsUrl = termsUrlRaw ? httpsUrl(termsUrlRaw) : '';
  const privacyUrl = privacyUrlRaw ? httpsUrl(privacyUrlRaw) : '';
  if (termsUrlRaw && !termsUrl) errors.termsUrl = 'Enter an https URL without credentials.';
  if (privacyUrlRaw && !privacyUrl) errors.privacyUrl = 'Enter an https URL without credentials.';
  if (Object.keys(errors).length) throw new LegalSettingsError(errors);
  return { termsVersion, termsUrl: termsUrl ?? '', privacyVersion, privacyUrl: privacyUrl ?? '' };
}

function nextSettings(input: LegalInput): LegalSettings {
  return {
    terms: { version: input.termsVersion, url: input.termsUrl },
    privacy: { version: input.privacyVersion, url: input.privacyUrl },
  };
}

function isBlank(settings: LegalSettings): boolean {
  return LEGAL_DOCUMENTS.every(document => settings[document].version === '' && settings[document].url === '');
}

/** Save the legal section atomically and record the change in instance_setting_change. */
export async function saveLegalSettings(
  db: Kysely<Database>, input: Partial<Record<LegalField, unknown>>, actorUserId: string | null,
): Promise<LegalSettings> {
  const validated = validateLegalSettings(input);
  const next = nextSettings(validated);
  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 16)`.execute(trx);
    const oldRaw = (await sql<{ value: unknown }>`select value from instance_setting where key = ${LEGAL_SETTING_KEY}`.execute(trx)).rows[0]?.value ?? null;
    const old = parseSettings(oldRaw);
    if (JSON.stringify(old) === JSON.stringify(next)) return;
    const blank = isBlank(next);
    const oldLog = oldRaw === null ? null : isBlank(old) ? null : old;
    const newLog = blank ? null : next;
    if (blank) await sql`delete from instance_setting where key = ${LEGAL_SETTING_KEY}`.execute(trx);
    else {
      await sql`insert into instance_setting(key, value) values (${LEGAL_SETTING_KEY}, ${JSON.stringify(next)}::jsonb)
        on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(trx);
    }
    await sql`insert into instance_setting_change(user_id, key, old_value, new_value)
      values (${actorUserId}, ${LEGAL_SETTING_KEY}, ${JSON.stringify(oldLog)}::jsonb, ${JSON.stringify(newLog)}::jsonb)`.execute(trx);
  });
  return next;
}

/** Retired environment variables still need one honest startup warning. */
export function legalEnvWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const set = ['LF_TERMS_URL', 'LF_PRIVACY_URL'].filter(name => (env[name] ?? '').trim() !== '');
  if (!set.length) return null;
  return `WARNING: ${set.join(' and ')} ${set.length === 1 ? 'is' : 'are'} no longer read. ` +
    'Set the terms and privacy policy versions and URLs under Settings → Instance → Legal.';
}
