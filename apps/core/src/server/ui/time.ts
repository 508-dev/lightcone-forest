import type { Session } from '../../login-auth.ts';
import type { UiContext } from './context.ts';
import { withUserScope } from '../../db/scope.ts';
import { loadEditionSettings } from '../../edition/settings.ts';
import { html, type Html } from './html.ts';

/** Server-rendered local time, including the zone; useful with JavaScript off. */
export function localTime(value: Date | string | null | undefined, zone: string): Html {
  if (!value) return html`Never`;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return html`Unknown`;
  const label = new Intl.DateTimeFormat('en', {timeZone: zone, dateStyle: 'medium', timeStyle: 'short'}).format(date);
  return html`<time datetime="${date.toISOString()}">${label} (${zone})</time>`;
}
export async function workspaceZone(ctx: UiContext, session: Session): Promise<string> {
  return withUserScope(ctx.appDb, session.userId, session.workspaceId,
    async db => (await loadEditionSettings(db, session.workspaceId)).timezone);
}
