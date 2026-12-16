import { z } from 'zod';
import { isoUtcSchema } from './iso.ts';
const postId = /^t3_[a-z0-9]{1,32}$/;
const commentId = /^t1_[a-z0-9]{1,32}$/;
/**
 * Reddit-owned registrable domains (each also covers its subdomains). The one
 * list used by ingest validation and the article fetcher's host blocklist; the
 * browser extension mirrors it in scope.js, checked by its unit tests.
 */
export const REDDIT_DOMAINS: readonly string[] = Object.freeze(['reddit.com', 'redd.it', 'redditmedia.com', 'redditstatic.com',
  'redditinc.com', 'reddithelp.com', 'redditblog.com', 'redditstatus.com', 'redditmail.com', 'redditgifts.com',
  'redditspace.com', 'reddit.app']);
export function isRedditHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  return REDDIT_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`));
}
/** True for an IPv4 or bracketed IPv6 URL host (WHATWG URL has already normalized hex, octal and integer IPv4 forms). */
export function isIpLiteralHost(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname.replace(/\.$/, ''));
}
const httpUrl = z.string().max(4096).refine(value => {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; } catch { return false; }
}, 'expected an HTTP(S) URL without credentials');
// Real outbound article links use hostnames: Reddit's own hosts and IP literals
// (which could reach Reddit's CDN without naming it) are refused at ingest.
const outboundUrl = httpUrl.refine(value => {
  const { hostname } = new URL(value);
  return !isRedditHost(hostname) && !isIpLiteralHost(hostname);
}, 'outbound link must be an external hostname, not Reddit or an IP address');
// Strip unrecognized fields at every level, including raw and actor. Reddit
// snapshots are deliberately narrower than the general bridge contract.
export const redditItemSchema = z.object({
  sourcePlatform: z.literal('reddit'), sourceId: z.string(), type: z.enum(['note','article']),
  title: z.string().trim().max(300).nullish(), content: z.string().max(8000).nullish(),
  url: z.string().max(4096).nullish(), published: isoUtcSchema.nullish(), fetchedAt: isoUtcSchema.nullish(),
  capture: z.object({kind:z.enum(['post','comment']), subreddit:z.string().regex(/^[A-Za-z0-9_]{2,21}$/),
    outboundUrl:outboundUrl.nullish(), capturedAt:isoUtcSchema}),
  thread:z.object({root:z.string().regex(postId),parent:z.string().regex(/^t[13]_[a-z0-9]{1,32}$/)}).nullish(),
  engagement:z.object({score:z.number().int().min(-2147483648).max(2147483647),comments:z.number().int().min(0).max(2147483647).optional()}),
}).superRefine((item, ctx) => {
  const fail = (message:string) => ctx.addIssue({code:'custom',message});
  if (item.capture.kind === 'post') {
    if (!postId.test(item.sourceId)) fail('invalid Reddit post id');
    if (!item.title || item.thread != null) fail('posts need a title and cannot have a thread parent');
    if (item.url !== `https://www.reddit.com/r/${item.capture.subreddit}/comments/${item.sourceId.slice(3)}/`) fail('mismatched canonical Reddit permalink');
    if (item.engagement.comments == null) fail('posts need an integer comment count');
  } else {
    if (!commentId.test(item.sourceId) || !item.thread) fail('comments need a comment id, root and parent');
    if (item.thread?.parent.startsWith('t3_') && item.thread.parent !== item.thread.root) fail('comment parent does not match root');
    if ((item.content?.length ?? 0) > 2000 || !item.content?.trim()) fail('comment text must have 1–2000 characters');
    if (item.capture.outboundUrl || item.title || item.type !== 'note') fail('invalid comment fields');
    const canonical = `https://www.reddit.com/r/${item.capture.subreddit}/comments/${item.thread?.root.slice(3)}/_/${item.sourceId.slice(3)}/`;
    if (item.url != null && item.url !== canonical) fail('mismatched comment permalink');
  }
});
