import type { Context } from 'hono';
import { ingestEnvelopeSchema } from '@lightcone-forest/schema';
import type { AppContext } from './context.ts';
import { readBody } from './body.ts';
import { authenticate } from '../auth.ts';
import { ingestPersonal, ingestShared } from '../ingest.ts';
import { getSource } from '../admin.ts';
import { formatZodError } from '../zod.ts';
import { missingConsents } from '../legal/consent.ts';

export async function ingestHandler(c: Context, ctx: AppContext): Promise<Response> {
  // Authenticate before touching the body, so an unauthenticated client cannot
  // make the server read and JSON-parse a 5 MB payload.
  const auth = await authenticate(ctx.systemDb, c.req.header('authorization'));
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  if (!auth.scopes.includes('ingest')) {
    return c.json({ error: 'token lacks the ingest scope' }, 403);
  }
  const source = auth.sourceId != null ? await getSource(ctx.systemDb, auth.sourceId) : null;
  // Service tokens for shared sources have no reader; personal tokens and devices stop adding
  // new content until the reader accepts. 451 is retryable for the extension relay (not 401/403).
  if (source?.scope !== 'shared' && !auth.isAdmin) {
    const state = await missingConsents(ctx.systemDb, auth.userId);
    if (state.active && state.missing.length) return c.json({ error: 'consent_required' }, 451);
  }

  const body = await readBody(c.req.raw, ctx.config.maxBodyBytes);
  if (!body.ok) return c.json({ error: body.error }, body.status);

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body.body);
  } catch {
    return c.json({ error: 'body must be valid UTF-8' }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return c.json({ error: 'body must be valid JSON' }, 400);
  }

  const envelope = ingestEnvelopeSchema.safeParse(parsed);
  if (!envelope.success) {
    return c.json({ error: formatZodError(envelope.error) }, 400);
  }

  if (auth.sourceId != null) {
    if (source?.scope === 'personal' && source.owner_workspace_id === auth.workspaceId) {
      if (envelope.data.listings?.length) return c.json({error:'personal sources cannot ingest listings'},400);
      return c.json(await ingestPersonal({appDb:ctx.appDb,userId:auth.userId,workspaceId:auth.workspaceId,
        deviceName:auth.name,sourceId:source.id,items:envelope.data.items,source:envelope.data.source}));
    }
    if (!source || source.scope !== 'shared') {
      return c.json({ error: 'service token source is missing or not shared' }, 403);
    }
    const outcome = await ingestShared({
      systemDb: ctx.systemDb,
      sourceId: source.id,
      sourcePlatform: source.platform,
      items: envelope.data.items,
      listings: envelope.data.listings,
      source: envelope.data.source,
    });
    return c.json({
      accepted: outcome.accepted,
      updated: outcome.updated,
      rejected: outcome.rejected,
      errors: outcome.errors,
    });
  }

  // Personal token.
  if (envelope.data.listings != null && envelope.data.listings.length > 0) {
    return c.json({ error: 'listings are only supported for service tokens' }, 400);
  }
  const outcome = await ingestPersonal({
    appDb: ctx.appDb,
    deviceName: auth.name,
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    items: envelope.data.items,
    source: envelope.data.source,
  });
  return c.json({
    accepted: outcome.accepted,
    updated: outcome.updated,
    rejected: outcome.rejected,
    errors: outcome.errors,
    ...(outcome.overLimit ? { overLimit: outcome.overLimit } : {}),
    ...(outcome.notice ? { notice: outcome.notice } : {}),
    ...(outcome.overLimitResetAt ? { overLimitResetAt: outcome.overLimitResetAt } : {}),
  });
}
