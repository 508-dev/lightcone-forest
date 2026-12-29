import { isIP } from 'node:net';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { decryptSecret, encryptSecret, secretsAvailable, type SecretContext } from '../social/crypto.ts';

/**
 * Outbound mail settings (#18): SMTP host, port, security, optional username and password,
 * sender identity and optional reply-to. Saved values live in instance_setting under `mail.smtp`;
 * the password is encrypted with LF_SECRETS_KEY and never shown back. Each field can be overridden
 * by an LF_SMTP_* environment variable, which wins over the saved value.
 */
export const MAIL_SECURITY_VALUES = ['tls', 'starttls', 'none'] as const;
export type MailSecurity = typeof MAIL_SECURITY_VALUES[number];

export const MAIL_FIELDS = ['host', 'port', 'security', 'username', 'password', 'fromAddress', 'fromName', 'replyTo', 'allowSelfSigned', 'globalHourlyLimit', 'editionHourlyLimit', 'editionMaxAgeHours'] as const;
export type MailField = typeof MAIL_FIELDS[number];
export type MailValueSource = 'saved' | 'environment' | 'unset';

export const MAIL_ENV: Record<MailField, string> = {
  host: 'LF_SMTP_HOST',
  port: 'LF_SMTP_PORT',
  security: 'LF_SMTP_SECURITY',
  username: 'LF_SMTP_USERNAME',
  password: 'LF_SMTP_PASSWORD',
  fromAddress: 'LF_SMTP_FROM',
  fromName: 'LF_SMTP_FROM_NAME',
  replyTo: 'LF_SMTP_REPLY_TO',
  allowSelfSigned: 'LF_SMTP_ALLOW_SELF_SIGNED',
  globalHourlyLimit: 'LF_MAIL_GLOBAL_HOURLY_LIMIT',
  editionHourlyLimit: 'LF_MAIL_EDITION_HOURLY_LIMIT',
  editionMaxAgeHours: 'LF_MAIL_EDITION_MAX_AGE_HOURS',
};

export const DEFAULT_MAIL_PORT = 587;
export const DEFAULT_MAIL_SECURITY: MailSecurity = 'starttls';
export const DEFAULT_MAIL_GLOBAL_HOURLY_LIMIT = 100;
export const DEFAULT_MAIL_EDITION_HOURLY_LIMIT = 1000;
export const DEFAULT_EDITION_MAIL_MAX_AGE_HOURS = 12;
export const MAX_EDITION_MAIL_MAX_AGE_HOURS = 168;
export const MAX_MAIL_GLOBAL_HOURLY_LIMIT = 1_000_000;
export const MAIL_NOT_CONFIGURED = 'Mail is not set up. Set it up under Settings → Instance.';

export interface MailConfig {
  host: string;
  port: number;
  security: MailSecurity;
  username: string;
  password: string | undefined;
  fromAddress: string;
  fromName: string;
  replyTo: string;
  allowSelfSigned: boolean;
  globalHourlyLimit: number;
  editionHourlyLimit: number;
  editionMaxAgeHours: number;
}

export interface MailInput {
  host?: unknown;
  port?: unknown;
  security?: unknown;
  username?: unknown;
  password?: unknown;
  clearPassword?: unknown;
  fromAddress?: unknown;
  fromName?: unknown;
  replyTo?: unknown;
  allowSelfSigned?: unknown;
  globalHourlyLimit?: unknown;
  editionHourlyLimit?: unknown;
  editionMaxAgeHours?: unknown;
}

interface SavedSmtp {
  host?: string;
  port?: number;
  security?: MailSecurity;
  username?: string;
  password?: string;
  fromAddress?: string;
  fromName?: string;
  replyTo?: string;
  allowSelfSigned?: boolean;
  globalHourlyLimit?: number;
  editionHourlyLimit?: number;
  editionMaxAgeHours?: number;
}

interface SmtpFieldView { value: string; source: MailValueSource }
export interface MailPasswordView { set: boolean; source: MailValueSource; unreadable: boolean }
export interface MailSettingsView {
  host: SmtpFieldView;
  port: SmtpFieldView;
  security: SmtpFieldView;
  username: SmtpFieldView;
  password: MailPasswordView;
  fromAddress: SmtpFieldView;
  fromName: SmtpFieldView;
  replyTo: SmtpFieldView;
  allowSelfSigned: SmtpFieldView;
  globalHourlyLimit: SmtpFieldView;
  editionHourlyLimit: SmtpFieldView;
  editionMaxAgeHours: SmtpFieldView;
  environment: MailField[];
  configured: boolean;
  problem: string | null;
}

export interface ResolvedMailSettings {
  view: MailSettingsView;
  config: MailConfig | null;
  problem: string | null;
}

export class MailSettingsError extends Error {
  readonly field: MailField;
  constructor(field: MailField, message: string) { super(message); this.field = field; }
}

const MAIL_KEY = 'mail.smtp';
const secretContext = (): SecretContext => ({ workspaceId: 'instance', network: 'smtp', id: 'password' });

function text(value: unknown): string { return typeof value === 'string' ? value : ''; }
function hasEnv(env: NodeJS.ProcessEnv, field: MailField): boolean { return env[MAIL_ENV[field]] !== undefined; }

export function isLoopbackMailHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return clean === 'localhost' || clean === '::1' || /^127(?:\.\d{1,3}){3}$/.test(clean);
}

export function normalizeMailHost(raw: string): string {
  const host = raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return '';
  if (host.length > 253 || /[\s/@]/.test(host) || host.includes('://')) {
    throw new MailSettingsError('host', 'Enter a hostname or IP address, without http:// or a port.');
  }
  if (isIP(host)) return host;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes('..')) {
    throw new MailSettingsError('host', 'Enter a valid hostname or IP address.');
  }
  return host;
}

export function normalizeMailSecurity(raw: string): MailSecurity | null {
  const value = raw.trim().toLowerCase();
  if (value === 'tls' || value === 'ssl' || value === 'implicit' || value === 'implicit-tls') return 'tls';
  if (value === 'starttls' || value === 'start-tls') return 'starttls';
  if (value === 'none' || value === 'plain') return 'none';
  return null;
}

function parsePort(raw: string): number {
  const trimmed = raw.trim();
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new MailSettingsError('port', 'Enter a port from 1 to 65535.');
  return n;
}

function parseFlag(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  const value = text(raw).trim().toLowerCase();
  return value === 'on' || value === '1' || value === 'true' || value === 'yes';
}

function envFlag(raw: string): boolean {
  const value = raw.trim().toLowerCase();
  return value === 'on' || value === '1' || value === 'true';
}

/**
 * Strict ASCII addr-spec: one @, a dot-atom local part, and LDH domain labels with a dot.
 * Quoted local parts, commas, angle brackets, spaces and IDN domains are refused.
 */
export function validMailAddress(raw: string): boolean {
  if (/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) return false;
  const value = raw.trim();
  if (!value || value.length > 320) return false;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64) return false;
  if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)) return false;
  if (!domain || domain.length > 253 || !domain.includes('.') || /[^A-Za-z0-9.-]/.test(domain)) return false;
  return domain.split('.').every(label => label.length > 0 && label.length <= 63
    && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}

function parseGlobalLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_MAIL_GLOBAL_HOURLY_LIMIT ? value : null;
}

function parseEditionMaxAge(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_EDITION_MAIL_MAX_AGE_HOURS ? value : null;
}

function cleanAddress(raw: string, field: 'fromAddress' | 'replyTo', required: boolean): string {
  const value = raw.trim();
  if (!value) {
    if (required) throw new MailSettingsError(field, 'Enter the address mail is sent from.');
    return '';
  }
  if (!validMailAddress(value)) throw new MailSettingsError(field, 'Enter a valid email address.');
  return value;
}

function cleanLine(raw: string, field: 'fromName' | 'username', max: number, label: string): string {
  const value = raw.trim();
  if (value.length > max) throw new MailSettingsError(field, `${label} is too long.`);
  if (/[\r\n]/.test(value)) throw new MailSettingsError(field, `${label} must be one line.`);
  return value;
}

async function readSaved(db: Kysely<Database>): Promise<SavedSmtp> {
  const row = (await sql<{ value: SavedSmtp | null }>`select value from instance_setting where key = ${MAIL_KEY}`.execute(db)).rows[0];
  return row?.value && typeof row.value === 'object' ? row.value : {};
}

async function writeSaved(db: Kysely<Database>, value: SavedSmtp): Promise<void> {
  await sql`insert into instance_setting(key, value) values (${MAIL_KEY}, ${JSON.stringify(value)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`.execute(db);
}

function fieldView(savedValue: string | undefined, envValue: string | undefined): SmtpFieldView {
  if (envValue !== undefined) return { value: envValue, source: 'environment' };
  if (savedValue !== undefined) return { value: savedValue, source: 'saved' };
  return { value: '', source: 'unset' };
}

function unlockSavedPassword(saved: SavedSmtp, env: NodeJS.ProcessEnv): { value?: string; set: boolean; source: MailValueSource; unreadable: boolean } {
  if (hasEnv(env, 'password')) {
    const value = env[MAIL_ENV.password] ?? '';
    return { value, set: value !== '', source: 'environment', unreadable: false };
  }
  if (saved.password) {
    try { return { value: decryptSecret(saved.password, secretContext()), set: true, source: 'saved', unreadable: false }; }
    catch { return { set: true, source: 'saved', unreadable: true }; }
  }
  return { set: false, source: 'unset', unreadable: false };
}

/** Fold saved settings and environment overrides into what is in effect, without raising. */
export async function resolveMailSettings(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<ResolvedMailSettings> {
  const saved = await readSaved(db);
  const environment = MAIL_FIELDS.filter(field => hasEnv(env, field));
  const problem = (message: string): ResolvedMailSettings => ({
    view: viewFrom(saved, env, environment, null, false, message),
    config: null,
    problem: message,
  });

  let host = '';
  if (hasEnv(env, 'host')) {
    try { host = normalizeMailHost(env[MAIL_ENV.host] ?? ''); }
    catch (error) { return problem(error instanceof Error ? error.message : 'Enter a valid mail server host.'); }
  } else host = saved.host ?? '';

  let port = DEFAULT_MAIL_PORT;
  if (hasEnv(env, 'port')) {
    try { port = parsePort(env[MAIL_ENV.port] ?? ''); }
    catch { return problem('LF_SMTP_PORT must be a whole number from 1 to 65535.'); }
  } else if (saved.port !== undefined) port = saved.port;

  let security: MailSecurity | null = DEFAULT_MAIL_SECURITY;
  if (hasEnv(env, 'security')) {
    security = normalizeMailSecurity(env[MAIL_ENV.security] ?? '');
    if (!security) return problem('LF_SMTP_SECURITY must be tls, starttls, or none.');
  } else if (saved.security !== undefined) security = saved.security;
  if (!security || !MAIL_SECURITY_VALUES.includes(security)) return problem('Choose a valid mail security mode.');

  const allowSelfSigned = hasEnv(env, 'allowSelfSigned')
    ? envFlag(env[MAIL_ENV.allowSelfSigned] ?? '')
    : saved.allowSelfSigned === true;

  let globalHourlyLimit = saved.globalHourlyLimit ?? DEFAULT_MAIL_GLOBAL_HOURLY_LIMIT;
  if (hasEnv(env, 'globalHourlyLimit')) {
    const parsed = parseGlobalLimit(env[MAIL_ENV.globalHourlyLimit] ?? '');
    if (parsed === null) return problem(`LF_MAIL_GLOBAL_HOURLY_LIMIT must be a whole number from 1 to ${MAX_MAIL_GLOBAL_HOURLY_LIMIT}.`);
    globalHourlyLimit = parsed;
  }
  let editionHourlyLimit = saved.editionHourlyLimit ?? DEFAULT_MAIL_EDITION_HOURLY_LIMIT;
  if (hasEnv(env, 'editionHourlyLimit')) {
    const parsed = parseGlobalLimit(env[MAIL_ENV.editionHourlyLimit] ?? '');
    if (parsed === null) return problem(`LF_MAIL_EDITION_HOURLY_LIMIT must be a whole number from 1 to ${MAX_MAIL_GLOBAL_HOURLY_LIMIT}.`);
    editionHourlyLimit = parsed;
  }
  let editionMaxAgeHours = saved.editionMaxAgeHours ?? DEFAULT_EDITION_MAIL_MAX_AGE_HOURS;
  if (hasEnv(env, 'editionMaxAgeHours')) {
    const parsed = parseEditionMaxAge(env[MAIL_ENV.editionMaxAgeHours] ?? '');
    if (parsed === null) return problem(`LF_MAIL_EDITION_MAX_AGE_HOURS must be a whole number from 1 to ${MAX_EDITION_MAIL_MAX_AGE_HOURS}.`);
    editionMaxAgeHours = parsed;
  }
  const username = hasEnv(env, 'username') ? (env[MAIL_ENV.username] ?? '').trim() : saved.username ?? '';
  const password = unlockSavedPassword(saved, env);
  const fromAddress = hasEnv(env, 'fromAddress') ? (env[MAIL_ENV.fromAddress] ?? '').trim() : saved.fromAddress ?? '';
  const fromName = hasEnv(env, 'fromName') ? (env[MAIL_ENV.fromName] ?? '').trim() : saved.fromName ?? '';
  const replyTo = hasEnv(env, 'replyTo') ? (env[MAIL_ENV.replyTo] ?? '').trim() : saved.replyTo ?? '';

  if (host && security === 'none' && !isLoopbackMailHost(host)) {
    return problem('"None" security is allowed only for a loopback host. Use STARTTLS or implicit TLS.');
  }
  if (allowSelfSigned && host && !isLoopbackMailHost(host)) {
    return problem('Self-signed certificates are allowed only for a loopback host.');
  }
  if (fromAddress && !validMailAddress(fromAddress)) return problem('Set a valid from address under Settings → Instance.');
  if (replyTo && !validMailAddress(replyTo)) return problem('Set a valid reply-to address under Settings → Instance.');
  if (password.unreadable) return problem('The saved mail password could not be unlocked: LF_SECRETS_KEY changed. Replace it.');

  const configured = host !== '' && fromAddress !== '';
  if (!configured) {
    return { view: viewFrom(saved, env, environment, password, false, null), config: null, problem: null };
  }
  const config: MailConfig = { host, port, security, username, password: password.value, fromAddress, fromName, replyTo, allowSelfSigned, globalHourlyLimit, editionHourlyLimit, editionMaxAgeHours };
  return { view: viewFrom(saved, env, environment, password, true, null), config, problem: null };
}

function viewFrom(saved: SavedSmtp, env: NodeJS.ProcessEnv, environment: MailField[], password: MailPasswordView | null, configured: boolean, problem: string | null): MailSettingsView {
  const envField = (field: MailField): string | undefined => env[MAIL_ENV[field]];
  const effectivePassword: MailPasswordView = password ?? (() => {
    const unlocked = unlockSavedPassword(saved, env);
    return { set: unlocked.set, source: unlocked.source, unreadable: unlocked.unreadable };
  })();
  return {
    host: fieldView(saved.host, envField('host')),
    port: fieldView(saved.port?.toString(), envField('port') ?? undefined),
    security: fieldView(saved.security, envField('security')),
    username: fieldView(saved.username, envField('username')),
    password: effectivePassword,
    fromAddress: fieldView(saved.fromAddress, envField('fromAddress')),
    fromName: fieldView(saved.fromName, envField('fromName')),
    replyTo: fieldView(saved.replyTo, envField('replyTo')),
    allowSelfSigned: fieldView(saved.allowSelfSigned === undefined ? undefined : saved.allowSelfSigned ? 'true' : 'false', envField('allowSelfSigned')),
    globalHourlyLimit: fieldView(saved.globalHourlyLimit?.toString(), envField('globalHourlyLimit')),
    editionHourlyLimit: fieldView(saved.editionHourlyLimit?.toString(), envField('editionHourlyLimit')),
    editionMaxAgeHours: fieldView(saved.editionMaxAgeHours?.toString(), envField('editionMaxAgeHours')),
    environment,
    configured,
    problem,
  };
}

/** What Settings → Instance shows: each value and its source, never the password. */
export async function describeMailSettings(db: Kysely<Database>, env: NodeJS.ProcessEnv = process.env): Promise<MailSettingsView> {
  return (await resolveMailSettings(db, env)).view;
}

export async function saveMailSettings(db: Kysely<Database>, input: MailInput, actorUserId: string | null, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const saved = await readSaved(db);
  const next: SavedSmtp = { ...saved };
  const changes: Array<{ field: MailField; oldValue: unknown; newValue: unknown }> = [];

  const setField = (field: MailField, value: string | number | boolean | undefined, oldValue: string | number | boolean | undefined) => {
    if (JSON.stringify(value ?? null) === JSON.stringify(oldValue ?? null)) return;
    if (value === undefined) delete next[field as keyof SavedSmtp];
    else (next as Record<string, unknown>)[field] = value;
    if (field === 'username') {
      changes.push({ field, oldValue: oldValue === undefined ? null : 'changed', newValue: value === undefined ? null : 'changed' });
    } else {
      changes.push({ field, oldValue: oldValue ?? null, newValue: value ?? null });
    }
  };

  if (!hasEnv(env, 'host')) setField('host', normalizeMailHost(text(input.host)) || undefined, saved.host);
  if (!hasEnv(env, 'port')) {
    const rawPort = input.port === undefined || text(input.port).trim() === '' ? String(DEFAULT_MAIL_PORT) : text(input.port);
    setField('port', parsePort(rawPort), saved.port);
  }
  if (!hasEnv(env, 'globalHourlyLimit')) {
    const raw = input.globalHourlyLimit === undefined || text(input.globalHourlyLimit).trim() === ''
      ? String(saved.globalHourlyLimit ?? DEFAULT_MAIL_GLOBAL_HOURLY_LIMIT) : text(input.globalHourlyLimit);
    const parsed = parseGlobalLimit(raw);
    if (parsed === null) throw new MailSettingsError('globalHourlyLimit', `Enter a whole number from 1 to ${MAX_MAIL_GLOBAL_HOURLY_LIMIT}.`);
    setField('globalHourlyLimit', parsed, saved.globalHourlyLimit);
  }
  if (!hasEnv(env, 'editionHourlyLimit')) {
    const raw = input.editionHourlyLimit === undefined || text(input.editionHourlyLimit).trim() === ''
      ? String(saved.editionHourlyLimit ?? DEFAULT_MAIL_EDITION_HOURLY_LIMIT) : text(input.editionHourlyLimit);
    const parsed = parseGlobalLimit(raw);
    if (parsed === null) throw new MailSettingsError('editionHourlyLimit', `Enter a whole number from 1 to ${MAX_MAIL_GLOBAL_HOURLY_LIMIT}.`);
    setField('editionHourlyLimit', parsed, saved.editionHourlyLimit);
  }
  if (!hasEnv(env, 'editionMaxAgeHours')) {
    const raw = input.editionMaxAgeHours === undefined || text(input.editionMaxAgeHours).trim() === ''
      ? String(saved.editionMaxAgeHours ?? DEFAULT_EDITION_MAIL_MAX_AGE_HOURS) : text(input.editionMaxAgeHours);
    const parsed = parseEditionMaxAge(raw);
    if (parsed === null) throw new MailSettingsError('editionMaxAgeHours', `Enter a whole number from 1 to ${MAX_EDITION_MAIL_MAX_AGE_HOURS}.`);
    setField('editionMaxAgeHours', parsed, saved.editionMaxAgeHours);
  }
  let security = saved.security ?? DEFAULT_MAIL_SECURITY;
  if (!hasEnv(env, 'security')) {
    const parsed = normalizeMailSecurity(text(input.security) || DEFAULT_MAIL_SECURITY);
    if (!parsed) throw new MailSettingsError('security', 'Choose implicit TLS, STARTTLS required, or none.');
    security = parsed;
    setField('security', security, saved.security);
  } else {
    const parsed = normalizeMailSecurity(env[MAIL_ENV.security] ?? '');
    if (!parsed) throw new MailSettingsError('security', 'LF_SMTP_SECURITY must be tls, starttls, or none.');
    security = parsed;
  }
  if (!hasEnv(env, 'username')) setField('username', cleanLine(text(input.username), 'username', 200, 'The username') || undefined, saved.username);
  if (!hasEnv(env, 'password')) {
    const value = text(input.password);
    if (value.length > 1000) throw new MailSettingsError('password', 'That password is too long.');
    const clear = parseFlag(input.clearPassword);
    if (value !== '') {
      if (!secretsAvailable()) throw new MailSettingsError('password', 'Set LF_SECRETS_KEY before saving a password here, or set LF_SMTP_PASSWORD in the environment.');
      next.password = encryptSecret(value, secretContext());
      changes.push({ field: 'password', oldValue: saved.password ? 'set' : null, newValue: 'set' });
    } else if (clear && saved.password) {
      delete next.password;
      changes.push({ field: 'password', oldValue: 'set', newValue: null });
    }
  }
  if (!hasEnv(env, 'fromAddress')) setField('fromAddress', cleanAddress(text(input.fromAddress), 'fromAddress', false) || undefined, saved.fromAddress);
  if (!hasEnv(env, 'fromName')) setField('fromName', cleanLine(text(input.fromName), 'fromName', 100, 'The sender name') || undefined, saved.fromName);
  if (!hasEnv(env, 'replyTo')) setField('replyTo', cleanAddress(text(input.replyTo), 'replyTo', false) || undefined, saved.replyTo);
  if (!hasEnv(env, 'allowSelfSigned')) {
    const value = parseFlag(input.allowSelfSigned);
    setField('allowSelfSigned', value ? true : undefined, saved.allowSelfSigned);
  }

  const effectiveHost = hasEnv(env, 'host') ? normalizeMailHost(env[MAIL_ENV.host] ?? '') : next.host ?? '';
  const effectiveAllowSelfSigned = hasEnv(env, 'allowSelfSigned') ? envFlag(env[MAIL_ENV.allowSelfSigned] ?? '') : next.allowSelfSigned === true;
  if (effectiveHost && security === 'none' && !isLoopbackMailHost(effectiveHost)) {
    throw new MailSettingsError('security', '"None" security is allowed only for a loopback host. Use STARTTLS or implicit TLS.');
  }
  if (effectiveAllowSelfSigned && effectiveHost && !isLoopbackMailHost(effectiveHost)) {
    throw new MailSettingsError('allowSelfSigned', 'Self-signed certificates are allowed only for a loopback host.');
  }
  const effectiveFrom = hasEnv(env, 'fromAddress') ? (env[MAIL_ENV.fromAddress] ?? '').trim() : next.fromAddress ?? '';
  if (effectiveFrom && !validMailAddress(effectiveFrom)) {
    throw new MailSettingsError('fromAddress', 'Enter a valid email address.');
  }
  const effectiveReplyTo = hasEnv(env, 'replyTo') ? (env[MAIL_ENV.replyTo] ?? '').trim() : next.replyTo ?? '';
  if (effectiveReplyTo && !validMailAddress(effectiveReplyTo)) {
    throw new MailSettingsError('replyTo', 'Enter a valid email address.');
  }

  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 12)`.execute(trx);
    if (changes.length === 0) return;
    await writeSaved(trx, next);
    for (const change of changes) {
      await sql`insert into instance_setting_change(user_id, key, old_value, new_value)
        values (${actorUserId}, ${`mail.smtp.${change.field}`}, ${JSON.stringify(change.oldValue)}::jsonb, ${JSON.stringify(change.newValue)}::jsonb)`.execute(trx);
    }
  });
}
