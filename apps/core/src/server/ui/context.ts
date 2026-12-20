import type { Kysely } from 'kysely';
import type { Config } from '../../config.ts';
import type { Database } from '../../db/types.ts';
import type { LoginAuth, Session } from '../../login-auth.ts';
import type { SystemActions } from './system-actions.ts';
import { html } from './html.ts';
import { csrfToken } from './protection.ts';
export interface UiEnv { Variables: { session: Session; form: Record<string, string | File> } }
export interface UiContext { config: Config; appDb: Kysely<Database>; systemDb: Kysely<Database>; auth: LoginAuth; actions: SystemActions }
export function formText(form: Record<string, string | File>, key: string): string {
  return typeof form[key] === 'string' ? form[key] : '';
}
export function hiddenCsrf(session: Session) { return html`<input type="hidden" name="csrf" value="${csrfToken(session)}">`; }
