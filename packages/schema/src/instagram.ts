import { z } from 'zod';
import { isoUtcSchema } from './iso.ts';

const shortcode = /^[A-Za-z0-9_-]{5,40}$/;
const handle = /^[A-Za-z0-9._]{1,30}$/;
const captionUrl = z.string().max(4096).refine(value => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}, 'expected an HTTP(S) URL without credentials');

export const instagramActorSchema = z.object({
  handle: z.string().regex(handle, 'invalid Instagram handle'),
  url: z.string(),
}).strict();

export const instagramEngagementSchema = z.object({
  likes: z.number().int().min(0).max(2147483647).optional(),
  comments: z.number().int().min(0).max(2147483647).optional(),
}).strict();

export const instagramCaptureSchema = z.object({
  kind: z.literal('post'),
  altText: z.array(z.string().max(1000)).max(20),
  links: z.array(captionUrl).max(10).optional(),
  capturedAt: isoUtcSchema,
}).strict();

/**
 * An Instagram post captured by the browser extension. Captions are shown only as
 * signals (never edition stories), and images or media are never accepted: only the
 * caption text, alt text, permalink, author handle and visible engagement counts.
 * Unknown fields are stripped at every level, as for Reddit captures.
 */
export const instagramItemSchema = z.object({
  sourcePlatform: z.literal('instagram'),
  sourceId: z.string(),
  type: z.literal('note'),
  url: z.string(),
  content: z.string().trim().max(4000),
  actor: instagramActorSchema,
  published: isoUtcSchema,
  fetchedAt: isoUtcSchema.nullish(),
  engagement: instagramEngagementSchema.optional(),
  capture: instagramCaptureSchema,
}).strict().superRefine((item, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (!shortcode.test(item.sourceId)) fail('invalid Instagram shortcode');
  if (item.url !== `https://www.instagram.com/p/${item.sourceId}/`) fail('mismatched Instagram permalink');
  if (item.actor.url !== `https://www.instagram.com/${item.actor.handle}/`) fail('mismatched Instagram profile URL');
});

export type InstagramItem = z.infer<typeof instagramItemSchema>;
export type InstagramActor = z.infer<typeof instagramActorSchema>;
export type InstagramEngagement = z.infer<typeof instagramEngagementSchema>;
export type InstagramCapture = z.infer<typeof instagramCaptureSchema>;
