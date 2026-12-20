import { domainToASCII } from 'node:url';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';

export const DEFAULT_FETCH_INFO_URL = 'https://github.com/508-dev/lightcone-forest';
export interface FetchPolicy { infoUrl: string; optOut: string[] }

export function normalizeOptOut(input: string): string {
  const domain = domainToASCII(input.trim().toLowerCase().replace(/\.+$/, ''));
  if (!domain || domain.length > 253 || !/^[a-z0-9.-]+$/.test(domain) ||
    domain.split('.').some(part => !part || part.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) {
    throw new Error('Enter hostnames only, one per line.');
  }
  return domain;
}

export function validFetchInfoUrl(input: string): string {
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || input.length > 512) throw new Error();
    return url.href;
  } catch { throw new Error('Enter a valid HTTP or HTTPS information URL without credentials.'); }
}

export function optedOut(host: string, list: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.+$/, '');
  return list.some(domain => name === domain || name.endsWith(`.${domain}`));
}

export async function fetchPolicy(db?: Kysely<Database>): Promise<FetchPolicy> {
  const rows = db ? (await sql<{key:string;value:unknown}>`select key,value from instance_setting
    where key in ('fetch.info_url', 'fetch.opt_out')`.execute(db)).rows : [];
  const rawUrl = process.env.LF_FETCH_INFO_URL?.trim() || rows.find(row => row.key === 'fetch.info_url')?.value || DEFAULT_FETCH_INFO_URL;
  const rawList = rows.find(row => row.key === 'fetch.opt_out')?.value;
  let infoUrl = DEFAULT_FETCH_INFO_URL;
  try { infoUrl = validFetchInfoUrl(typeof rawUrl === 'string' ? rawUrl : DEFAULT_FETCH_INFO_URL); } catch { /* startup validates the environment */ }
  const optOut: string[] = [];
  if (Array.isArray(rawList)) for (const value of rawList) {
    try { optOut.push(normalizeOptOut(String(value))); } catch { /* ignore malformed saved entries */ }
  }
  return { infoUrl, optOut };
}

export async function saveFetchPolicy(db: Kysely<Database>, input: FetchPolicy, userId: string | null): Promise<void> {
  const infoUrl = validFetchInfoUrl(input.infoUrl);
  const optOut = [...new Set(input.optOut.map(normalizeOptOut))].sort();
  if (optOut.length > 10_000) throw new Error('The list can contain at most 10,000 hosts.');
  await db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(5151, 10)`.execute(trx);
    for (const [name, value] of [['fetch.info_url', infoUrl], ['fetch.opt_out', optOut]] as const) {
      if (name === 'fetch.info_url' && process.env.LF_FETCH_INFO_URL?.trim()) continue;
      const old = (await sql<{value:unknown}>`select value from instance_setting where key=${name}`.execute(trx)).rows[0]?.value;
      if (JSON.stringify(old) === JSON.stringify(value)) continue;
      await sql`insert into instance_setting(key,value) values (${name},${JSON.stringify(value)}::jsonb)
        on conflict (key) do update set value=excluded.value,updated_at=now()`.execute(trx);
      await sql`insert into instance_setting_change(user_id,key,old_value,new_value)
        values (${userId},${name},${JSON.stringify(old ?? null)}::jsonb,${JSON.stringify(value)}::jsonb)`.execute(trx);
    }
  });
}

let policyDb: Kysely<Database> | undefined;
/** Called by a core or CLI process before it starts guarded fetching. */
export function configureFetchPolicyDb(db: Kysely<Database> | undefined): void { policyDb = db; }
export function activeFetchPolicy(): Promise<FetchPolicy> { return fetchPolicy(policyDb); }
