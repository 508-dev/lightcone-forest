import type { Context } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.ts';
import { readBody } from './body.ts';
import { forwardingEnabled, inboundDomain, inboundTokenMatches } from '../forwarding/config.ts';
import { resolveRecipient } from '../forwarding/address.ts';
import { deliverInbound, inboundMessageSchema, InboundRejected } from '../forwarding/inbound.ts';

/**
 * The two endpoints of the inbound SMTP bridge (#23). They take only the instance inbound token
 * (`LF_INBOUND_TOKEN`), which is not an `api_token` row: it opens these two routes and nothing else,
 * and no workspace token opens them. With forwarding off (no domain or no token) they do not exist.
 * Nothing here logs an address, a subject or content.
 */
const recipientSchema = z.object({ address: z.string().min(3).max(254) });
const RECIPIENT_BODY_BYTES = 4096;

type Checked = { ok: true; domain: string } | { ok: false; response: Response };

function check(c: Context): Checked {
  if (!forwardingEnabled()) return { ok: false, response: c.json({ error: 'not found' }, 404) };
  if (!inboundTokenMatches(c.req.header('authorization'))) return { ok: false, response: c.json({ error: 'unauthorized' }, 401) };
  return { ok: true, domain: inboundDomain()! };
}

async function readJson(c: Context, maxBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const body = await readBody(c.req.raw, maxBytes);
  if (!body.ok) return { ok: false, response: c.json({ error: body.error }, body.status) };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.body)) };
  } catch {
    return { ok: false, response: c.json({ error: 'body must be valid UTF-8 JSON' }, 400) };
  }
}

/** POST /api/v1/inbound/recipient: is this address active right now? */
export async function inboundRecipientHandler(c: Context, ctx: AppContext): Promise<Response> {
  const checked = check(c);
  if (!checked.ok) return checked.response;
  const json = await readJson(c, RECIPIENT_BODY_BYTES);
  if (!json.ok) return json.response;
  const parsed = recipientSchema.safeParse(json.value);
  if (!parsed.success) return c.json({ error: 'invalid request' }, 400);
  const recipient = await resolveRecipient(ctx.systemDb, parsed.data.address, checked.domain);
  return c.json({ active: recipient !== null });
}

/** POST /api/v1/inbound/message: a message and its recipients. Answers how many recipients it reached. */
export async function inboundMessageHandler(c: Context, ctx: AppContext): Promise<Response> {
  const checked = check(c);
  if (!checked.ok) return checked.response;
  const json = await readJson(c, ctx.config.maxBodyBytes);
  if (!json.ok) return json.response;
  const parsed = inboundMessageSchema.safeParse(json.value);
  if (!parsed.success) return c.json({ error: 'invalid request' }, 400);
  try {
    return c.json(await deliverInbound(ctx, checked.domain, parsed.data.recipients, parsed.data.item, parsed.data.confirmationText));
  } catch (error) {
    if (error instanceof InboundRejected) return c.json({ error: 'message refused' }, 422);
    throw error;
  }
}
