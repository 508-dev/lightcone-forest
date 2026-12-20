import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { encryptSecret, decryptSecret } from '../social/crypto.ts';
export interface MailSettings { host:string;port:143|993;user:string;folder:string;markSeen:boolean }
interface Connection { id:string;workspace_id:string;user_id:string;source_id:string;settings:MailSettings;secret:string }
export function validateMailSettings(input:MailSettings,password:string):void {
  if (!/^[a-zA-Z0-9.:-]+$/.test(input.host)||input.host.length>253||![143,993].includes(input.port)||
    !input.user||input.user.length>320||!input.folder||input.folder.length>200||
    /[\x00-\x1f\x7f]/.test(input.user+input.folder)||!password||password.length>4096||/[\r\n\x00]/.test(password))
    throw new Error('Check the mailbox fields. Use port 993 or 143 with STARTTLS.');
}
export async function saveMailbox(db:Kysely<Database>,workspace:string,user:string,settings:MailSettings,password:string):Promise<void> {
  validateMailSettings(settings,password);
  await db.transaction().execute(async trx=> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspace},52))`.execute(trx);
    const existing=(await sql<{id:string}>`select id from newsletter_connection where workspace_id=${workspace}`.execute(trx)).rows[0];
    const id=existing?.id??randomUUID();
    const secret=encryptSecret(password,{id,workspaceId:workspace,network:'imap'});
    const source=(await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
      values('imap','email','newsletters','personal',${workspace})
      on conflict (owner_workspace_id,key) where scope='personal' do update set updated_at=now() returning id`.execute(trx)).rows[0]!;
    await sql`insert into newsletter_connection(id,workspace_id,user_id,source_id,settings,secret)
      values(${id},${workspace},${user},${source.id},${JSON.stringify(settings)}::jsonb,${secret})
      on conflict(workspace_id) do update set settings=excluded.settings,secret=excluded.secret,user_id=excluded.user_id,updated_at=now()`.execute(trx);
  });
}
export async function mailboxInfo(db:Kysely<Database>,workspace:string):Promise<MailSettings|null> {
  return (await sql<{settings:MailSettings}>`select settings from newsletter_connection where workspace_id=${workspace}`.execute(db)).rows[0]?.settings??null;
}
export async function unlockMailbox(db:Kysely<Database>,workspace:string) {
  const row=(await sql<Connection>`select * from newsletter_connection where workspace_id=${workspace}`.execute(db)).rows[0];
  if (!row)return null;
  return {...row,password:decryptSecret(row.secret,{id:row.id,workspaceId:workspace,network:'imap'})};
}
