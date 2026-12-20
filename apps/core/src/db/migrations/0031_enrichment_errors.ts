import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table enrichment no force row level security`.execute(db);
  await sql`update enrichment set error = case
    when error ~ '^model-http-[1-5][0-9][0-9]$' or error in ('model-error', 'model-timeout', 'model-invalid-json',
      'item not found', 'item has no URL', 'no article text available', 'text post too short to summarize',
      'no comments', 'no article summary available', 'address not found', 'too large', 'timed out',
      'refused', 'connection dropped', 'certificate problem', 'blocked: not a public address',
      'too many redirects', 'unsupported address', 'fetch failed', 'IP-literal outbound link refused for a Reddit capture') then error
    when error ~* '^(LLM|embedding) HTTP [1-5][0-9][0-9]' then 'model-http-' || substring(error from 'HTTP ([0-9]{3})')
    when error ~* '^model did not return valid JSON' then 'model-invalid-json'
    when kind = 'article_text' and (error ~ '^HTTP [1-5][0-9][0-9]$' or error ~ '^server error [(]5[0-9][0-9][)]$'
      or error in ('gone (410)', 'not found (404)', 'access denied (401)', 'access denied (403)', 'rate limited (429)')) then error
    when kind = 'article_text' then 'fetch failed'
    else 'model-error' end where error is not null`.execute(db);
  await sql`alter table enrichment force row level security`.execute(db);
}

export async function down(): Promise<void> { throw new Error('Error sanitization is forward-only'); }
