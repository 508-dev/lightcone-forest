import type { UiOptions } from './ui/system-actions.ts';
import { Hono, type Context } from 'hono';
import type { AppContext } from './context.ts';
import { ingestHandler } from './ingest-handler.ts';
import { inboundMessageHandler, inboundRecipientHandler } from './inbound-handler.ts';
import { stripeWebhookHandler } from './billing-handler.ts';
import { STRIPE_WEBHOOK_MAX_BYTES } from '../billing/webhook.ts';
import { feedHandler } from './feed-handler.ts';
import { bodyLimit } from 'hono/body-limit';
import { feedbackHandler, FEEDBACK_MAX_FORM_BYTES } from './feedback-handler.ts';
import { editionUnsubscribeHandler } from './unsubscribe-handler.ts';
import { createLoginAuth } from '../login-auth.ts';
import { createUi } from './ui/app.ts';
import { createSystemActions } from './ui/system-actions.ts';
import type { SocialDeps } from '../social/http.ts';
import { checkReadiness } from '../operations/readiness.ts';
import { renderMetrics } from '../operations/metrics.ts';
import { recordErrorSafely, routePlace } from '../operations/errors.ts';
import { clientAddress, equal, isLoopbackAddress } from './ui/protection.ts';
import { withLegacyEnv } from '../env.ts';
import { cachedSearchIndexing, refreshSearchIndexing, searchIndexingEnabled } from '../instance/features.ts';
import { withSearchIndexing } from './ui/html.ts';
import { resolveSourceUrl, withSourceUrl } from './ui/source-url.ts';

export interface CreateAppOptions {
  /** Whether this process is expected to run jobs and hold the runner lease. Defaults to LF_JOBS !== 'off'. */
  expectsJobs?: boolean;
  /** Test hook for the background search_indexing feature read. */
  searchIndexingLoader?: () => Promise<boolean>;
}

function readsSearchIndexing(path: string): boolean {
  return path !== '/healthz' && path !== '/readyz' && path !== '/metrics' && path !== '/favicon.ico' && !path.startsWith('/static/');
}

function hasForwardedHeaders(c: Context): boolean {
  return c.req.header('x-forwarded-for') !== undefined
    || c.req.header('forwarded') !== undefined
    || c.req.header('x-real-ip') !== undefined;
}

function metricsAccessAllowed(c: Context, publicBaseUrl: string): boolean {
  const token = process.env.LF_METRICS_TOKEN?.trim() ?? '';
  const header = c.req.header('authorization') ?? '';
  const tokenOk = token !== '' && header.startsWith('Bearer ') && equal(header.slice('Bearer '.length).trim(), token);
  // With HTTPS the public URL means a TLS proxy is in front: always require the token.
  if (publicBaseUrl.startsWith('https://')) return tokenOk;
  // Any forwarded header makes a loopback socket untrusted (same-host proxy).
  if (!hasForwardedHeaders(c) && isLoopbackAddress(clientAddress(c))) return true;
  return tokenOk;
}

export function createApp(ctx: AppContext, uiFeedDeps: SocialDeps = {}, imapDeps: UiOptions = {}, options: CreateAppOptions = {}): Hono {
  const app = new Hono();
  const sourceUrl = resolveSourceUrl(process.env.LF_SOURCE_URL);
  const expectsJobs = options.expectsJobs ?? (withLegacyEnv(process.env).LF_JOBS !== 'off');
  const loadSearchIndexing = options.searchIndexingLoader ?? (() => searchIndexingEnabled(ctx.systemDb));
  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    if (readsSearchIndexing(c.req.path)) refreshSearchIndexing(loadSearchIndexing);
    const allowed = cachedSearchIndexing();
    if (!allowed) c.header('X-Robots-Tag', 'noindex, nofollow');
    await withSourceUrl(sourceUrl, () => withSearchIndexing(allowed, () => next()));
    // Handlers that return a raw Response discard headers set before next().
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    if (!allowed) c.res.headers.set('X-Robots-Tag', 'noindex, nofollow');
  });
  app.get('/robots.txt', (c) => {
    if (cachedSearchIndexing()) return c.notFound();
    return c.text('User-agent: *\nDisallow: /\n', 200, { 'content-type': 'text/plain; charset=utf-8' });
  });
  app.get('/healthz', (c) => c.json({ ok: true }));
  app.get('/readyz', async (c) => {
    const result = await checkReadiness(ctx.systemDb, { expectsJobs });
    return c.json(result.ok ? { ok: true } : { ok: false, reason: result.reason }, result.ok ? 200 : 503);
  });
  app.get('/metrics', async (c) => {
    if (process.env.LF_METRICS !== 'on' && process.env.LF_METRICS !== '1' && process.env.LF_METRICS !== 'true') return c.notFound();
    if (!metricsAccessAllowed(c, ctx.config.publicBaseUrl)) return c.text('Not found', 404);
    return c.text(await renderMetrics(ctx.systemDb), 200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
  });
  app.onError((error, c) => {
    void recordErrorSafely(ctx.systemDb, { place: routePlace(c, 'api'), code: 'http-500', error });
    return c.json({ error: 'internal error' }, 500);
  });
  app.post('/api/v1/ingest', (c) => ingestHandler(c, ctx));
  app.post('/api/v1/inbound/recipient', (c) => inboundRecipientHandler(c, ctx));
  app.post('/api/v1/inbound/message', (c) => inboundMessageHandler(c, ctx));
  app.post(
    '/api/v1/stripe/webhook',
    bodyLimit({ maxSize: STRIPE_WEBHOOK_MAX_BYTES, onError: c => c.text('Payload too large.', 413) }),
    (c) => stripeWebhookHandler(c, ctx),
  );
  app.all('/api/v1/stripe/webhook', c => { c.header('Allow', 'POST'); return c.text('Method not allowed.', 405); });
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
  app.get('/unsubscribe/edition/:token', c => editionUnsubscribeHandler(c, ctx, 'get'));
  app.post('/unsubscribe/edition/:token', c => editionUnsubscribeHandler(c, ctx, 'post'));
  app.all('/unsubscribe/edition/:token', c => { c.header('Allow','GET, HEAD, POST'); return c.text('Method not allowed.',405); });
  app.route('/', createUi({ config: ctx.config, appDb: ctx.appDb, systemDb: ctx.systemDb, auth: createLoginAuth(ctx.systemDb), actions: createSystemActions(ctx.appDb,ctx.systemDb,uiFeedDeps,imapDeps) }));
  return app;
}
