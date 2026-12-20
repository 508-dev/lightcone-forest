import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types.ts';

export const plainText = (max: number) => z.string().trim().min(1).max(max)
  .refine(t => !/[<>\x00-\x1f]|(?:https?:|javascript:|data:|www\.)|\[[^\]]*\]\(/i.test(t), 'Use plain text without URLs or markup.');
export const interestInput = z.object({ text: plainText(120), direction: z.enum(['more','less']), weight: z.number().min(0.1).max(5),
  note: plainText(1000).nullable().optional() });
export interface InterestExample { title: string; private: boolean }
export interface Interest {
  id: string; revision: number; workspace_id: string; user_id: string | null; text: string; note: string | null;
  direction: 'more'|'less'; weight: number; examples: InterestExample[]; origin: 'manual'|'clicks'|'imported';
  status: 'proposed'|'accepted'|'rejected'|'retired'; created_at: Date; updated_at: Date;
}
export async function listInterests(db: Kysely<Database>, workspace: string): Promise<Interest[]> {
  return (await sql<Interest>`select * from interest where workspace_id=${workspace} order by created_at,id`.execute(db)).rows;
}
export async function addInterest(db: Kysely<Database>, workspace: string, user: string, input: unknown): Promise<Interest> {
  const v=interestInput.parse(input);
  return (await sql<Interest>`insert into interest(workspace_id,user_id,text,note,direction,weight,origin,status)
    values(${workspace},${user},${v.text},${v.note??null},${v.direction},${v.weight},'manual','accepted') returning *`.execute(db)).rows[0]!;
}
export async function editInterest(db: Kysely<Database>, workspace: string, id: string, input: unknown): Promise<boolean> {
  const v=interestInput.parse(input);
  return (await sql`update interest set text=${v.text},note=${v.note??null},direction=${v.direction},weight=${v.weight},updated_at=now(),revision=revision+1
    where workspace_id=${workspace} and id::text=${id} and status='accepted' returning id`.execute(db)).rows.length>0;
}
export async function setInterestStatus(db: Kysely<Database>, workspace: string, id: string, restore: boolean): Promise<boolean> {
  return (await sql`update interest set status=${restore?'accepted':'retired'},updated_at=now(),revision=revision+1
    where workspace_id=${workspace} and id::text=${id} and status=${restore?'retired':'accepted'} returning id`.execute(db)).rows.length>0;
}
export async function unreviewedCount(db: Kysely<Database>, workspace: string): Promise<number> {
  return Number((await sql<{n:string}>`select count(*) as n from preference_event p where workspace_id=${workspace}
    and undone_at is null and kind<>'mute_topic' and not exists(select 1 from interest i
      where i.workspace_id=p.workspace_id and i.id=p.interest_id and i.status='accepted')
    and not exists(select 1 from interest_proposal r where r.workspace_id=p.workspace_id and r.status in ('proposed','rejected')
      and r.support @> jsonb_build_array(jsonb_build_object('id',p.id::text)))`.execute(db)).rows[0]!.n);
}
