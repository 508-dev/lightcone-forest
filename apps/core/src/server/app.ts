import type { UiOptions } from './ui/system-actions.ts';
import { Hono } from 'hono';
import type { AppContext } from './context.ts';
import { ingestHandler } from './ingest-handler.ts';
import { feedHandler } from './feed-handler.ts';
import { bodyLimit } from 'hono/body-limit';
import { feedbackHandler, FEEDBACK_MAX_FORM_BYTES } from './feedback-handler.ts';
import { createLoginAuth } from '../login-auth.ts';
import { createUi } from './ui/app.ts';
import { createSystemActions } from './ui/system-actions.ts';
import type { SocialDeps } from '../social/http.ts';

export function createApp(ctx: AppContext, uiFeedDeps: SocialDeps = {}, imapDeps: UiOptions = {}): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => { c.header('X-Content-Type-Options', 'nosniff'); await next(); });
  app.get('/healthz', (c) => c.json({ ok: true }));
  app.post('/api/v1/ingest', (c) => ingestHandler(c, ctx));
  app.get('/feeds/:token/editions.atom', (c) => feedHandler(c, ctx, 'atom'));
  app.get('/feeds/:token/editions.json', (c) => feedHandler(c, ctx, 'json'));
  app.get('/f/:token', (c) => feedbackHandler(c, ctx, 'get'));
  // The feedback form body is a single optional field; cap it even when the
  // client sends no Content-Length (chunked), which the handler's own check misses.
  app.post(
    '/f/:token',
    bodyLimit({ maxSize: FEEDBACK_MAX_FORM_BYTES, onError: (c) => c.text('Bad request.', 413) }),
    (c) => feedbackHandler(c, ctx, 'post'),
  );
  app.all('/f/:token', c => { c.header('Allow','GET, HEAD, POST'); return c.text('Method not allowed.',405); });
  app.route('/', createUi({ config: ctx.config, appDb: ctx.appDb, systemDb: ctx.systemDb, auth: createLoginAuth(ctx.systemDb), actions: createSystemActions(ctx.appDb,ctx.systemDb,uiFeedDeps,imapDeps) }));
  return app;
}
