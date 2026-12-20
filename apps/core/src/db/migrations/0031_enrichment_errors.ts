import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table enrichment no force row level security`.execute(db);
  await sql`update enrichment set error = case
    when error ~ '^model-http-[1-5][0-9][0-9]$' or error in ('model-error', 'model-timeout', 'model-invalid-json', 'model-not-set', 'model-no-vector', 'model-bad-vectors',
      'item not found', 'item has no URL', 'no article text available', 'text post too short to summarize',
      'no comments', 'no article summary available', 'address not found', 'too large', 'timed out',
      'refused', 'connection dropped', 'certificate problem', 'blocked: not a public address',
      'too many redirects', 'unsupported address', 'unsupported content type', 'no article text found', 'fetch failed', 'IP-literal outbound link refused for a Reddit capture') then error
    when error ~* '^(LLM|embedding) HTTP [1-5][0-9][0-9]' then coalesce('model-http-' || substring(upper(error) from 'HTTP ([0-9]{3})'), 'model-error')
    when error ~* '^model did not return valid JSON' then 'model-invalid-json'
    when error ~* '^The (language|embedding) model isn.t set[.]' then 'model-not-set'
    when error = 'embedding service returned no vector' then 'model-no-vector'
    when error ~ '^[0-9]+ vectors for [0-9]+ inputs$' then 'model-bad-vectors'
    when kind = 'article_text' and error ~* '^blocked (hostname|address|IP-literal)' then 'blocked: not a public address'
    when kind = 'article_text' and error ~* '^body exceeds ' then 'too large'
    when kind = 'article_text' and error ~* '^could not resolve ' then 'address not found'
    when kind = 'article_text' and error ~* '^(readability found no article text|readability could not parse)' then 'no article text found'
    when kind = 'article_text' and error ~* '^unsupported content type' then 'unsupported content type'
    when kind = 'article_text' and error ~* '^HTTP 403' then 'access denied (403)'
    when kind = 'article_text' and error ~* '^HTTP 401' then 'access denied (401)'
    when kind = 'article_text' and error ~* '^HTTP 429' then 'rate limited (429)'
    when kind = 'article_text' and error ~* '^HTTP 404' then 'not found (404)'
    when kind = 'article_text' and error ~* '^HTTP 410' then 'gone (410)'
    when kind = 'article_text' and error ~* '^HTTP 5[0-9][0-9]' then coalesce('server error (' || substring(upper(error) from '^HTTP (5[0-9][0-9])') || ')', 'fetch failed')
    when kind = 'article_text' and (error ~ '^HTTP [1-5][0-9][0-9]$' or error ~ '^server error [(]5[0-9][0-9][)]$'
      or error in ('gone (410)', 'not found (404)', 'access denied (401)', 'access denied (403)', 'rate limited (429)')) then error
    when kind = 'article_text' then 'fetch failed'
    else 'model-error' end where error is not null`.execute(db);
  await sql`alter table enrichment force row level security`.execute(db);
}

export async function down(): Promise<void> { throw new Error('Error sanitization is forward-only'); }
