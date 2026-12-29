import { withLegacyEnv } from './env.ts';
import { validFetchInfoUrl } from './instance/fetch-policy.ts';

export interface DbRole {
  user: string;
  password: string;
}

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  owner: DbRole;
  app: DbRole;
  system: DbRole;
  admin: DbRole;
}

export interface Config {
  host: string;
  port: number;
  maxBodyBytes: number;
  maxItems: number;
  /** How many pipeline jobs one core runs at once (LF_JOB_CONCURRENCY, default 1). */
  jobConcurrency: number;
  /** Process-wide limits on concurrent model requests (default 1 each). */
  modelConcurrencyChat: number;
  modelConcurrencyEmbedding: number;
  db: DbConfig;
  linkSecret: string;
  publicBaseUrl: string;
}

/** Parse a positive whole number from the environment, falling back when unset or invalid. */
export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/**
 * Connection limit for the background (`lf_system`) pool. At the default job concurrency of 1 it
 * stays 10, as before. Shared-work leases are short statements, so no connection spans a model call
 * or fetch; higher concurrency needs room for each job's short queries and lease renewals plus the
 * runner lease, graphile-worker's LISTEN connection and housekeeping. About two per job plus six.
 */
export function systemPoolSize(jobConcurrency: number): number {
  return Math.max(10, 2 * Math.max(1, Math.trunc(jobConcurrency)) + 6);
}

/**
 * Read configuration from the environment (`LF_*`, or an old `GF_*` name for
 * one release), falling back to development defaults. All default passwords
 * are dev-only placeholders; deployments set them in the environment. The
 * database name defaults to `lightcone`; installs from before the rename keep
 * `gf` and set `LF_DB_NAME=gf`.
 */
export function readConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const env = withLegacyEnv(source);
  if (env.LF_FETCH_INFO_URL?.trim()) {
    try { validFetchInfoUrl(env.LF_FETCH_INFO_URL); }
    catch { throw new Error('LF_FETCH_INFO_URL must be a valid HTTP or HTTPS URL without credentials, query, or fragment.'); }
  }
  return {
    host: env.LF_HOST ?? '127.0.0.1',
    port: Number(env.LF_PORT ?? 47801),
    maxBodyBytes: Number(env.LF_MAX_BODY_BYTES ?? 5 * 1024 * 1024),
    maxItems: Number(env.LF_MAX_ITEMS ?? 500),
    jobConcurrency: parsePositiveInt(env.LF_JOB_CONCURRENCY, 1),
    modelConcurrencyChat: parsePositiveInt(env.LF_MODEL_CONCURRENCY_CHAT, 1),
    modelConcurrencyEmbedding: parsePositiveInt(env.LF_MODEL_CONCURRENCY_EMBEDDING, 1),
    db: {
      host: env.LF_DB_HOST ?? '127.0.0.1',
      port: Number(env.LF_DB_PORT ?? 55432),
      database: env.LF_DB_NAME ?? 'lightcone',
      owner: { user: 'lf_owner', password: env.LF_OWNER_PASSWORD ?? 'lf_owner_dev' },
      app: { user: 'lf_app', password: env.LF_APP_PASSWORD ?? 'lf_app_dev' },
      system: { user: 'lf_system', password: env.LF_SYSTEM_PASSWORD ?? 'lf_system_dev' },
      admin: { user: 'postgres', password: env.LF_ADMIN_PASSWORD ?? 'postgres' },
    },
    linkSecret: env.LF_LINK_SECRET ?? 'lf_link_secret_dev',
    publicBaseUrl: env.LF_PUBLIC_BASE_URL ?? 'http://127.0.0.1:47801',
  };
}

// gf_link_secret_dev is the default from before the rename, which upgraded installs may keep for a while.
const DEV_SECRETS = new Set(['lf_owner_dev', 'lf_app_dev', 'lf_system_dev', 'postgres', 'lf_link_secret_dev', 'gf_link_secret_dev']);

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

/**
 * Refuse to start when a non-loopback host is configured while any role
 * password or the feedback-link secret is still a development default. This
 * prevents accidentally exposing the default-credentialed Postgres roles, the
 * (unguarded) HTTP API, or forgeable feedback links to the network.
 */
export function assertSafeConfig(config: Config, options: { superuser?: boolean } = {}): void {
  const nonLoopback: string[] = [];
  if (!isLoopback(config.host)) nonLoopback.push(`LF_HOST=${config.host}`);
  if (!isLoopback(config.db.host)) nonLoopback.push(`LF_DB_HOST=${config.db.host}`);
  if (nonLoopback.length === 0) return;

  // The core never connects as the Postgres superuser, so its password only matters to the CLI
  // (bootstrap, upgrade-names); in a container the core doesn't even get it.
  const hasDevSecret = [
    config.db.owner.password,
    config.db.app.password,
    config.db.system.password,
    ...(options.superuser === false ? [] : [config.db.admin.password]),
    config.linkSecret,
  ].some((secret) => DEV_SECRETS.has(secret));

  if (hasDevSecret) {
    throw new Error(
      `Refusing to start: ${nonLoopback.join(', ')} is not a loopback address while a role ` +
        'password or LF_LINK_SECRET is still a development default. Set LF_OWNER_PASSWORD, ' +
        `LF_APP_PASSWORD, LF_SYSTEM_PASSWORD, ${options.superuser === false ? '' : 'LF_ADMIN_PASSWORD, '}and LF_LINK_SECRET to non-default ` +
        'values before exposing the service.',
    );
  }
}

/**
 * The HTTP server (API and admin UI) binds to loopback unless the operator
 * explicitly opts out with LF_ALLOW_NON_LOOPBACK=1. Returns a warning to log
 * when the opt-out is in use; throws when a non-loopback bind is not allowed.
 */
export function checkBindAddress(config: Config, env: NodeJS.ProcessEnv = process.env): string | null {
  if (isLoopback(config.host)) return null;
  if (withLegacyEnv(env).LF_ALLOW_NON_LOOPBACK !== '1') {
    throw new Error(
      `Refusing to start: LF_HOST=${config.host} is not a loopback address. The server listens on ` +
        'loopback only by default. To bind elsewhere, put a TLS reverse proxy in front, set an ' +
        'https:// LF_PUBLIC_BASE_URL, and set LF_ALLOW_NON_LOOPBACK=1.',
    );
  }
  const https = config.publicBaseUrl.startsWith('https://');
  // The image sets LF_CONTAINER=1: listening on every address inside a container is normal, and who can
  // reach the core depends on the published port.
  if (withLegacyEnv(env).LF_CONTAINER === '1') {
    return `Listening on ${config.host}:${config.port} inside the container; reachable only where its port is published ` +
      `(compose.yaml publishes it on 127.0.0.1 unless LF_BIND_ADDRESS says otherwise). Readers use ${config.publicBaseUrl}` +
      (https ? '.' : '; to reach it from other machines, put a TLS reverse proxy in front and use its https:// address.');
  }
  return `WARNING: LF_ALLOW_NON_LOOPBACK=1: listening on ${config.host}, not loopback. ` +
    'Put a TLS reverse proxy in front of this server and set an https:// LF_PUBLIC_BASE_URL' +
    (https ? '.' : ` (currently ${config.publicBaseUrl}). Sign-in cookies and passwords must not cross the network over plain HTTP.`);
}
