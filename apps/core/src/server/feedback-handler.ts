import type { Context } from 'hono';
import { sql } from 'kysely';
import type { AppContext } from './context.ts';
import { withUserScope } from '../db/scope.ts';
import { verifyLinkToken, type FeedbackAction, type LinkPayload } from '../links.ts';
import { page as uiPage, raw } from './ui/html.ts';
import { CSP } from './ui/protection.ts';
import { escapeHtml } from '../edition/render.ts';

export const FEEDBACK_MAX_FORM_BYTES = 4096;

function page(title: string, body: string, status = 200): Response {
  const html = uiPage(title, raw(body));
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' },
  });
}

/** A tiny form (no JavaScript, no external assets) that POSTs to the token URL. */
function postForm(token: string, label: string, undo: boolean): string {
  const extra = undo ? '<input type="hidden" name="undo" value="1">' : '';
  return (
    `<form method="post" action="/f/${escapeHtml(token)}">${extra}` +
    `<button class="btn btn--primary" type="submit">${escapeHtml(label)}</button></form>`
  );
}

function actionEffect(action: FeedbackAction): string {
  switch (action) {
    case 'like_story': return 'We’ll show more stories like this.';
    case 'less_story': return 'We’ll show fewer stories like this.';
    case 'like_theme': return 'We’ll show more stories with this theme.';
    case 'less_theme': return 'We’ll show fewer stories with this theme.';
    case 'like_topic': return 'We’ll show more topics like this.';
    case 'less_topic': return 'We’ll show fewer topics like this.';
    case 'mute_topic': return 'We’ll hide this topic and topics like it.';
  }
}

function actionVerb(action: FeedbackAction): string {
  switch (action) {
    case 'like_story':
      return 'Like';
    case 'less_story':
      return 'Show less like';
    case 'like_theme':
      return 'More like theme';
    case 'less_theme':
      return 'Less like theme';
    case 'like_topic':
      return 'More like';
    case 'less_topic':
      return 'Less like';
    case 'mute_topic':
      return 'Mute the topic';
  }
}

const isTopic = (action: FeedbackAction) => action === 'like_topic' || action === 'less_topic' || action === 'mute_topic';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A topic link names an edition_topic row (M7), which a rebuild never overwrites; older links name a topic
 * id in that day's social digest. Either way the event stores the topic's title and centroid.
 */
async function resolveTopic(ctx: AppContext, payload: LinkPayload): Promise<{ title: string; centroid: number[]; model: string | null } | null> {
  return withUserScope(ctx.appDb, payload.user, payload.workspace, async (db) => {
    if (UUID.test(payload.target)) {
      const stored = (await sql<{ title: string; centroid: number[]; model: string | null }>`select title, centroid, embedding_model as model
        from edition_topic where id = ${payload.target} and workspace_id = ${payload.workspace}`.execute(db)).rows[0];
      if (stored) return stored;
    }
    const result = await sql<{ title: string; centroid: number[] | null; model: string | null }>`
      select t->>'title' as title, t->'centroid' as centroid, d.digest->>'embeddingModel' as model
      from social_digest d, jsonb_array_elements(d.digest->'topics') t
      where d.workspace_id = ${payload.workspace} and d.day = ${payload.edition} and d.status = 'done'
        and t->>'id' = ${payload.target}
      limit 1
    `.execute(db);
    const row = result.rows[0];
    return row && Array.isArray(row.centroid) && row.centroid.length ? { title: row.title, centroid: row.centroid, model: row.model } : null;
  });
}

/** Resolve the display label for the link's target: a story title or the theme. */
async function resolveLabel(ctx: AppContext, payload: LinkPayload): Promise<string> {
  if (payload.action === 'like_theme' || payload.action === 'less_theme') {
    return payload.target;
  }
  if (isTopic(payload.action)) {
    return (await resolveTopic(ctx, payload))?.title ?? 'this topic';
  }
  const title = await withUserScope(ctx.appDb, payload.user, payload.workspace, async (db) => {
    const result = await sql<{ title: string | null }>`
      select title from item where id = ${payload.target}
    `.execute(db);
    return result.rows[0]?.title ?? null;
  });
  return title ?? 'this story';
}

async function resolveEditionId(ctx: AppContext, payload: LinkPayload): Promise<string | null> {
  const result = await sql<{ id: string }>`
    select id from edition
    where workspace_id = ${payload.workspace} and period = ${payload.edition}
    order by created_at desc limit 1
  `.execute(ctx.systemDb);
  return result.rows[0]?.id ?? null;
}

async function recordEvent(ctx: AppContext, payload: LinkPayload, undo: boolean, idempotent = false): Promise<boolean> {
  const isTheme = payload.action === 'like_theme' || payload.action === 'less_theme';
  const topic = isTopic(payload.action) ? await resolveTopic(ctx, payload) : null;
  if (isTopic(payload.action) && !topic) return false;
  // A topic is its title and centroid: two days' "AI" topics with different centroids are different topics.
  const centroid = topic ? `{${topic.centroid.map(Number).join(',')}}` : '';
  const sameTarget = topic ? sql`theme_text = ${topic.title} and topic_embedding = ${centroid}::real[]`
    : isTheme ? sql`theme_text = ${payload.target}` : sql`item_id = ${payload.target}`;
  await withUserScope(ctx.appDb, payload.user, payload.workspace, async (db) => {
    // Serialize repeats from enhanced controls. HTML confirmation behavior stays unchanged.
    if (idempotent) {
      await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([payload.workspace,payload.user,payload.action,payload.target])},73))`.execute(db);
      if (!undo) {
        const existing = await sql`select id from preference_event where workspace_id=${payload.workspace}
          and user_id=${payload.user} and kind=${payload.action} and undone_at is null
          and (${sameTarget}) limit 1`.execute(db);
        if (existing.rows.length) return;
      }
    }
    if (undo) {
      // Soft-delete the most recent matching, non-undone event.
      await sql`
        update preference_event set undone_at = now()
        where id = (
          select id from preference_event
          where workspace_id = ${payload.workspace}
            and user_id = ${payload.user}
            and kind = ${payload.action}
            and undone_at is null
            and (${sameTarget})
          order by created_at desc limit 1
        )
      `.execute(db);
      return;
    }

    const editionId = await resolveEditionId(ctx, payload);
    const origin = payload.origin ?? 'edition';
    if (topic) {
      await sql`
        insert into preference_event (workspace_id, user_id, kind, item_id, theme_text, topic_embedding, embedding_model, edition_id, origin)
        values (${payload.workspace}, ${payload.user}, ${payload.action}, null, ${topic.title},
          ${centroid}::real[], ${topic.model}, ${editionId}, ${origin})
      `.execute(db);
    } else if (isTheme) {
      await sql`
        insert into preference_event (workspace_id, user_id, kind, item_id, theme_text, edition_id, origin)
        values (${payload.workspace}, ${payload.user}, ${payload.action}, null, ${payload.target}, ${editionId}, ${origin})
      `.execute(db);
    } else {
      await sql`
        insert into preference_event (workspace_id, user_id, kind, item_id, theme_text, edition_id, origin)
        values (${payload.workspace}, ${payload.user}, ${payload.action}, ${payload.target}, null, ${editionId}, ${origin})
      `.execute(db);
    }
  });
  return true;
}

export async function feedbackHandler(
  c: Context,
  ctx: AppContext,
  method: 'get' | 'post',
): Promise<Response> {
  const json = method === 'post' && (c.req.header('accept') ?? '').split(',').some(v => v.trim().split(';')[0] === 'application/json');
  const token = c.req.param('token') ?? '';
  const payload = verifyLinkToken(ctx.config.linkSecret, token);
  if (!payload) {
    if (json) return c.json({error:'Invalid or expired link.'},400);
    return page('Link not valid', '<p>This link is invalid or has expired.</p>');
  }
  const owner = (await sql<{ disabled_at: Date | null }>`select l.disabled_at from app_user u
    left join login_identity l on l.user_id = u.id where u.id::text = ${payload.user} limit 1`.execute(ctx.systemDb)).rows[0];
  if (owner?.disabled_at) {
    if (json) return c.json({error:'This link is not available.'},403);
    return page('Link not available', '<p>This link is not available.</p>', 403);
  }

  if (method === 'get') {
    const label = await resolveLabel(ctx, payload);
    const editionId = await resolveEditionId(ctx, payload);
    const back = editionId && UUID.test(editionId) ? `/editions/${editionId}` : '/editions';
    return page(
      `${actionVerb(payload.action)} “${label}”?`,
      `<div class="confirm"><p>Nothing is saved until you confirm.</p><p>${escapeHtml(actionEffect(payload.action))}</p>${postForm(token, 'Confirm', false)}<a class="btn btn--text" href="${back}">Back to the edition</a></div>`,
    );
  }

  // POST: read a tiny urlencoded form body. GET never writes; only this POST
  // records (or undoes) the event.
  const contentLength = Number(c.req.header('content-length') ?? '0');
  if (contentLength > FEEDBACK_MAX_FORM_BYTES) {
    return page('Bad request', '<p>Bad request.</p>');
  }
  const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, string | File>;
  const undoValue = body.undo;
  const undo =
    typeof undoValue === 'string' && (undoValue === '1' || undoValue === 'true' || undoValue === 'on');

  if (!(await recordEvent(ctx, payload, undo, json))) {
    if (json) return c.json({error:'Topic unavailable.'},410);
    return page('Nothing to save', '<p>This topic is no longer in that day’s edition, so there is nothing to save.</p>');
  }

  if (json) { c.header('Cache-Control','no-store'); return c.json({state:undo?'undone':'saved'}); }
  const editionId = await resolveEditionId(ctx, payload);
  const back = editionId && UUID.test(editionId) ? `/editions/${editionId}` : '/editions';
  if (undo) {
    return page('Undone', `<div class="confirm"><p>Your feedback was undone.</p>${postForm(token, 'Save again', false)}<a class="btn btn--text" href="${back}">Back to the edition</a></div>`);
  }
  return page('Saved', `<div class="confirm"><p>Your feedback was saved.</p>${postForm(token, 'Undo', true)}<a class="btn btn--text" href="${back}">Back to the edition</a></div>`);
}
