import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { generateToken, hashToken } from '../tokens.ts';
import { unlockMailbox } from './store.ts';
import { runMailbox, type ImapDeps } from './process.ts';
import type { StepHandler } from '../pipeline/runner.ts';
export function newsletterHandler(db:Kysely<Database>,coreUrl:string,deps:ImapDeps={}):StepHandler {
  return async ctx=> {
    const mailbox=await unlockMailbox(db,ctx.run.workspace_id);
    if(!mailbox)return {status:'skipped',message:'Connect email newsletters on Sources & feeds.'};
    await ctx.check();
    const token=generateToken();
    const id=(await sql<{id:string}>`insert into api_token(user_id,workspace_id,name,scopes,token_hash,source_id,pipeline_run_id)
      values(${ctx.run.user_id ?? mailbox.user_id},${ctx.run.workspace_id},'Newsletter run',array['ingest'],${hashToken(token)},${mailbox.source_id},${ctx.run.id}) returning id`.execute(db)).rows[0]!.id;
    try {
      const result=await runMailbox(mailbox.settings,mailbox.password,{test:false,workspace:ctx.run.workspace_id,
        source:mailbox.source_id,coreUrl,token,signal:ctx.signal},deps);
      return {message:'Newsletters fetched.',counts:{fetched:result.accepted!+result.duplicates!,new:result.accepted!,duplicates:result.duplicates!}};
    } finally {await sql`update api_token set revoked_at=now() where id=${id}`.execute(db);}
  };
}
