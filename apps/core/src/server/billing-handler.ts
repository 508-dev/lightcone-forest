import type { Context } from 'hono';
import type { AppContext } from './context.ts';
import { handleStripeWebhook } from '../billing/webhook.ts';
import { StripeError } from '../billing/stripe.ts';
import { recordErrorSafely, routePlace, safeCode } from '../operations/errors.ts';

/**
 * Stripe webhook endpoint: raw body, no CSRF and no session (it is outside the UI routes).
 * The signature is checked against the exact bytes received. Errors are fixed codes only.
 */
export async function stripeWebhookHandler(c: Context, ctx: AppContext): Promise<Response> {
  try {
    // The route's bodyLimit middleware enforces STRIPE_WEBHOOK_MAX_BYTES before reading the body.
    const raw = await c.req.text();
    const result = await handleStripeWebhook(ctx.systemDb, {
      rawBody: raw,
      signature: c.req.header('stripe-signature'),
    });
    return c.json(result.body, result.status as 200 | 400 | 404);
  } catch (error) {
    const code = error instanceof StripeError ? error.code : 'billing-webhook-error';
    await recordErrorSafely(ctx.systemDb, { place: routePlace(c, 'stripe-webhook'), code: safeCode(code) });
    return c.json({ error: 'retry' }, 500);
  }
}
