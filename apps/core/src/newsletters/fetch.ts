import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { generateToken, hashToken } from '../tokens.ts';
import { unlockMailbox } from './store.ts';
import { runMailbox, type ImapDeps } from './process.ts';
import type { StepHandler } from '../pipeline/runner.ts';
import { quotasEnabled } from '../quotas.ts';
export function newsletterHandler(db:Kysely<Database>,coreUrl:string,deps:ImapDeps={}):StepHandler {
  return async ctx=> {
    const mailbox=await unlockMailbox(db,ctx.run.workspace_id);
    if(!mailbox) {
      // Forwarded newsletters arrive on their own, as the mail comes in; there is nothing to fetch.
      const forwarded=(await sql`select 1 from forwarding_address where workspace_id=${ctx.run.workspace_id}`.execute(db)).rows.length>0;
      return {status:'skipped',message:forwarded?'Newsletters arrive by forwarding. Nothing to fetch.':'Connect email newsletters on Sources → Newsletters.'};
    }
    await ctx.check();
    const token=generateToken();
    const id=(await sql<{id:string}>`insert into api_token(user_id,workspace_id,name,scopes,token_hash,source_id,pipeline_run_id)
      values(${ctx.run.user_id ?? mailbox.user_id},${ctx.run.workspace_id},'Newsletter run',array['ingest'],${hashToken(token)},${mailbox.source_id},${ctx.run.id}) returning id`.execute(db)).rows[0]!.id;
    try {
      const result=await runMailbox(mailbox.settings,mailbox.password,{test:false,workspace:ctx.run.workspace_id,
        source:mailbox.source_id,coreUrl,token,signal:ctx.signal},deps);
      const over=await quotasEnabled(db) ? Number((await sql<{n:number}>`select count(*)::int as n from quota_exclusion q
        join item i on i.id=q.item_id join pipeline_run r on r.id=${ctx.run.id}
        where q.workspace_id=${ctx.run.workspace_id} and q.reason='newsletters'
          and coalesce(i.raw->'digestEntry','null'::jsonb)='null'::jsonb
          and q.created_at>=coalesce(r.started_at,r.created_at)`.execute(db)).rows[0]?.n ?? 0) : 0;
      const quotaNote=over?` ${over} message${over===1?' was':'s were'} saved over today's newsletter limit and ${over===1?'is':'are'} not included today.`:'';
      return {message:'Newsletters fetched.'+quotaNote,
        counts:{fetched:result.accepted!+result.duplicates!,new:result.accepted!,duplicates:result.duplicates!,...(over?{overLimit:over}:{})}};
    } finally {await sql`update api_token set revoked_at=now() where id=${id}`.execute(db);}
  };
}
