/**
 * Explicit legacy time-zone names and their canonical IANA targets.
 *
 * ICU builds differ in whether they resolve POSIX names and whether they list older aliases, so
 * writes, tolerant stored reads and migration 0044 all consult this table before any Intl lookup.
 */
const ALIAS_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['Africa/Asmera', 'Africa/Asmara'],
  ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
  ['America/Catamarca', 'America/Argentina/Catamarca'],
  ['America/Cordoba', 'America/Argentina/Cordoba'],
  ['America/Godthab', 'America/Nuuk'],
  ['America/Indianapolis', 'America/Indiana/Indianapolis'],
  ['America/Jujuy', 'America/Argentina/Jujuy'],
  ['America/Louisville', 'America/Kentucky/Louisville'],
  ['America/Mendoza', 'America/Argentina/Mendoza'],
  ['Asia/Calcutta', 'Asia/Kolkata'],
  ['Asia/Katmandu', 'Asia/Kathmandu'],
  ['Asia/Rangoon', 'Asia/Yangon'],
  ['Asia/Saigon', 'Asia/Ho_Chi_Minh'],
  ['Atlantic/Faeroe', 'Atlantic/Faroe'],
  ['Europe/Kiev', 'Europe/Kyiv'],
  ['Pacific/Enderbury', 'Pacific/Kanton'],
  ['Pacific/Ponape', 'Pacific/Pohnpei'],
  ['Pacific/Truk', 'Pacific/Chuuk'],
  ['EST5EDT', 'America/New_York'],
  ['CST6CDT', 'America/Chicago'],
  ['MST7MDT', 'America/Denver'],
  ['PST8PDT', 'America/Los_Angeles'],
  ['GMT', 'UTC'],
  ['Etc/GMT', 'UTC'],
  ['Etc/UTC', 'UTC'],
  ['Etc/Universal', 'UTC'],
  ['Universal', 'UTC'],
  ['Zulu', 'UTC'],
  ['UCT', 'UTC'],
];

const ALIASES: ReadonlyMap<string, string> = new Map(ALIAS_ENTRIES);

/** Canonical target for an explicit legacy alias, or null when the value is not in the table. */
export function timezoneAlias(value: string): string | null {
  return ALIASES.get(value) ?? null;
}

/** Every canonical name the alias table maps to (for the canonical-name inventory). */
export const TIMEZONE_ALIAS_TARGETS: readonly string[] = [...new Set(ALIAS_ENTRIES.map(([, target]) => target))];
