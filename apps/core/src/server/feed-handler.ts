import type { Context } from 'hono';
import { sql } from 'kysely';
import type { AppContext } from './context.ts';
import { resolveToken } from '../auth.ts';
import { withUserScope } from '../db/scope.ts';
import { renderAtom, renderJsonFeed, type EditionForFeed } from '../feed/render.ts';

export async function feedHandler(
  c: Context,
  ctx: AppContext,
  format: 'atom' | 'json',
): Promise<Response> {
  const token = c.req.param('token');
  if (!token) return c.json({ error: 'missing feed token' }, 400);

  const auth = await resolveToken(ctx.systemDb, token);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  if (!auth.scopes.includes('feed')) {
    return c.json({ error: 'token lacks the feed scope' }, 403);
  }

  // Served under user-scoped row security: the edition RLS policy restricts the
  // result to the token's own workspace.
  const editions = await withUserScope(ctx.appDb, auth.userId, auth.workspaceId, async (db) => {
    const result = await sql<EditionForFeed>`
      select id, workspace_id, kind, period, title, html, created_at
      from edition
      where workspace_id = ${auth.workspaceId}
      order by created_at desc
      limit 30
    `.execute(db);
    return result.rows;
  });

  if (format === 'atom') {
    return new Response(renderAtom(editions, auth.workspaceId), {
      headers: {
        'content-type': 'application/atom+xml; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }
  return c.json(renderJsonFeed(editions, auth.workspaceId));
}
