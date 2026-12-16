/**
 * Environment names. The prefix is `LF_`. Until the release after 0.1.0, an
 * old `GF_X` is read when `LF_X` is unset, and the core warns once at start-up.
 */

const OLD = 'GF_';
const NEW = 'LF_';

export interface LegacyEnv {
  /** Old names whose values are used, because the new name is unset. */
  used: string[];
  /** Old names that are ignored, because the new name is set too. */
  ignored: string[];
}

export function legacyEnv(env: NodeJS.ProcessEnv): LegacyEnv {
  const used: string[] = [];
  const ignored: string[] = [];
  for (const name of Object.keys(env).sort()) {
    if (!name.startsWith(OLD) || env[name] === undefined) continue;
    (env[NEW + name.slice(OLD.length)] === undefined ? used : ignored).push(name);
  }
  return { used, ignored };
}

/** A copy of `env` with each unset `LF_X` filled from `GF_X`. */
export function withLegacyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { used } = legacyEnv(env);
  if (used.length === 0) return env;
  const copy = { ...env };
  for (const name of used) copy[NEW + name.slice(OLD.length)] = env[name];
  return copy;
}

/** The one start-up warning, or null when no old name is set. */
export function legacyEnvWarning({ used, ignored }: LegacyEnv): string | null {
  if (used.length === 0 && ignored.length === 0) return null;
  const parts: string[] = [];
  if (used.length) {
    parts.push(`WARNING: old environment names in use: ${used.join(', ')}. ` +
      `They still work in this release only. Rename them to ${used.map((n) => NEW + n.slice(OLD.length)).join(', ')}.`);
  }
  if (ignored.length) {
    parts.push(`${used.length ? '' : 'WARNING: '}Ignored because the LF_ name is also set: ${ignored.join(', ')}.`);
  }
  return parts.join(' ');
}

/**
 * Fill `LF_X` from `GF_X` in the process environment, once, at an entry point
 * (the core and the CLI), and log the warning. Returns the warning.
 */
export function applyLegacyEnv(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = console.warn): string | null {
  const found = legacyEnv(env);
  for (const name of found.used) env[NEW + name.slice(OLD.length)] = env[name];
  const warning = legacyEnvWarning(found);
  if (warning) warn(warning);
  return warning;
}
