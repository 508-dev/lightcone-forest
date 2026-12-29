// Invented posts, people, links and stories for the v6 social-signals tests. Nothing here is real data.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import type { ZodType } from 'zod';
import type { ChatMessage } from '../src/enrich/llm.ts';
import { addSocialFeed, storeSocialPage } from '../src/social/store.ts';
import type { Credential } from '../src/social/credentials.ts';
import type { SocialData, SocialFeed, SocialPost } from '../src/social/types.ts';
import type { SocialWindowPost } from '../src/social/window.ts';
import type { SignalModel } from '../src/signals/model.ts';
import type { SignalPost, SignalStory } from '../src/signals/load.ts';
import { insertEnrichment } from '../src/enrich/db.ts';
import type { Fixture, TestDb } from './helpers.ts';

export const DIM = 32;
/** A deterministic pseudo-random generator, so every run sees the same vectors. */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x100000000; };
}
export function basis(i: number, dim = DIM): number[] { const v = new Array<number>(dim).fill(0); v[i] = 1; return v; }
/** A unit vector near `center`, with Gaussian-ish noise of the given size. */
export function near(center: number[], noise: number, rand: () => number): number[] {
  const v = center.map(x => x + noise * (rand() + rand() + rand() - 1.5));
  const n = Math.hypot(...v);
  return v.map(x => x / n);
}
/** A unit vector at cosine `cos` to basis(0), in the plane of basis(0) and basis(axis). */
export function atCosine(cos: number, axis = 1, dim = DIM): number[] {
  const v = new Array<number>(dim).fill(0); v[0] = cos; v[axis] = Math.sqrt(1 - cos * cos); return v;
}

export interface PostSpec {
  id: string; network?: 'bluesky' | 'mastodon' | 'instagram'; author?: string; text?: string; links?: string[]; quoteLinks?: string[];
  quoteText?: string; cardTitle?: string; parents?: string[]; selfKeys?: string[]; vec?: number[] | null;
  quotable?: boolean; sensitive?: boolean; engagement?: number; weight?: number;
}
export function signalPost(p: PostSpec): SignalPost {
  const author = p.author ?? `${p.id}-author`;
  return {
    id: p.id, network: p.network ?? 'bluesky', url: `https://social.example.test/${p.id}`, text: p.text ?? `An invented post called ${p.id} about something`,
    author: { id: author, handle: `${author}.example.test` }, links: p.links ?? [], quoteLinks: p.quoteLinks ?? [], quoteText: p.quoteText ?? '',
    cardTitle: p.cardTitle ?? '', selfKeys: p.selfKeys ?? [`at://${p.id}`], parents: p.parents ?? [], engagement: p.engagement ?? 1,
    weight: p.weight ?? 1, feeds: ['feed-1'], quotable: p.quotable ?? true, sensitive: p.sensitive ?? false,
    firstSeenAt: '2026-11-20T12:00:00.000Z', vec: p.vec === undefined ? null : p.vec,
  };
}
export function signalStory(key: string, title: string, vec: number[] | null, linkKeys: string[] = []): SignalStory {
  return { key, itemIds: [`item-${key}`], title, summary: `An invented summary of ${title}.`, url: `https://news.example.test/${key}`, linkKeys, vec, source: 'Invented Feed' };
}

type Handler = (messages: ChatMessage[]) => unknown;
/** A SignalModel stand-in: per-feature handlers, every call recorded. A missing handler throws. */
export function fakeSignalModel(handlers: Partial<Record<string, Handler>>): SignalModel & { calls: Array<{ feature: string; messages: ChatMessage[] }> } {
  const calls: Array<{ feature: string; messages: ChatMessage[] }> = [];
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, byFeature: {} as Record<string, number> };
  return {
    calls, usage,
    async json<T>(feature: string, messages: ChatMessage[], schema: ZodType<T>): Promise<T> {
      calls.push({ feature, messages }); usage.calls++; usage.byFeature[feature] = (usage.byFeature[feature] ?? 0) + 1;
      const handler = handlers[feature];
      if (!handler) throw new Error(`no fake answer for ${feature}`);
      return schema.parse(handler(messages));
    },
  };
}

/** The refs ("p1", …) and texts of the public posts a reaction or topic prompt lists. */
export function promptPosts(messages: ChatMessage[]): Array<{ ref: string; text: string; marked: boolean }> {
  return [...messages.at(-1)!.content.matchAll(/^(p\d+)( \[(?:private|warned)\])?: (.*?)(?: \(link: .*\))?$/gm)]
    .map(m => ({ ref: m[1]!, marked: !!m[2], text: m[3]! }));
}

// ---- Database fixtures -------------------------------------------------------------------------------

export async function socialFeed(t: TestDb, ws: Fixture, network: 'bluesky' | 'mastodon', kind: SocialFeed['kind'] = 'following', title = 'Following'): Promise<SocialFeed> {
  const id = randomUUID();
  await sql`insert into source_credential(id,workspace_id,user_id,network,account_id,handle,server)
    values (${id},${ws.workspaceId},${ws.userId},${network},${`acct-${id.slice(0, 8)}`},'reader.example.test','https://social.example.test')`.execute(t.systemDb);
  const credential = { id, workspace_id: ws.workspaceId, network } as unknown as Credential;
  const feedId = await addSocialFeed(t.systemDb, credential, kind, `${kind}-${id.slice(0, 8)}`, title);
  return (await sql<SocialFeed>`select * from social_feed where id=${feedId}`.execute(t.systemDb)).rows[0]!;
}

export interface StoredPost {
  key: string; author: string; text: string; links?: string[]; network?: 'bluesky' | 'mastodon' | 'instagram';
  visibility?: string; spoiler?: string; likes?: number; quote?: SocialData['quote']; reply?: string; labels?: string[];
}
/** Store posts through the same write path the fetchers use, first seen at `seenAt`. Returns item ids by key. */
export async function storePosts(t: TestDb, feed: SocialFeed, posts: StoredPost[], seenAt: string): Promise<Map<string, string>> {
  const network = posts[0]?.network ?? 'bluesky';
  const social: SocialPost[] = posts.map((p, position) => {
    const uri = network === 'bluesky' ? `at://did:plc:${p.author}/app.bsky.feed.post/${p.key}` : `https://social.example.test/users/${p.author}/statuses/${p.key}`;
    const data: SocialData = { uri, links: p.links ?? [], mediaDescriptions: [], languages: ['en'], labels: p.labels ?? [], visibility: p.visibility ?? 'public',
      sensitive: false, spoilerText: p.spoiler ?? '', ...(p.quote ? { quote: p.quote } : {}), ...(p.reply ? { reply: { parent: p.reply } } : {}) };
    return { item: { sourcePlatform: network, sourceId: uri, type: 'note', url: `https://social.example.test/${p.author}/${p.key}`, content: p.text,
      actor: { id: `did:plc:${p.author}`, handle: `${p.author}.example.test` }, published: seenAt,
      engagement: { likes: p.likes ?? 0, reposts: 0, replies: 0, quotes: 0, asOf: seenAt } }, data, appearanceKey: 'original', position };
  });
  await storeSocialPage(t.systemDb, feed, social, {});
  const rows = (await sql<{ id: string; source_item_id: string }>`update item set created_at=${seenAt}::timestamptz
    where source_id=${feed.source_id} and source_item_id=any(${social.map(s => s.data.uri)}::text[]) returning id, source_item_id`.execute(t.systemDb)).rows;
  return new Map(posts.map((p, i) => [p.key, rows.find(r => r.source_item_id === social[i]!.data.uri)!.id]));
}

export async function storeEmbedding(t: TestDb, itemId: string, vec: number[]): Promise<void> {
  await insertEnrichment(t.systemDb, { itemId, kind: 'embedding', inputHash: `fixture-${itemId}`, promptVersion: 'v1', model: 'fake', status: 'done',
    output: { embedding: vec }, error: null });
}

export function windowPost(id: string, network: 'bluesky' | 'mastodon' | 'instagram', feed: { id: string; kind: SocialFeed['kind'] }, extra: Partial<SocialData> = {}): SocialWindowPost {
  return { id, itemIds: [id], sourceId: 'src', network, uri: `at://${id}`, url: null, text: `Invented text for ${id} with enough words`,
    firstSeenAt: new Date('2026-11-20T12:00:00Z'), publishedAt: null, author: { id: `${id}-a`, handle: `${id}.example.test` }, links: [], engagement: {},
    data: { uri: `at://${id}`, links: [], mediaDescriptions: [], languages: [], labels: [], visibility: 'public', sensitive: false, spoilerText: '', ...extra },
    appearances: [{ id: `ap-${id}`, itemId: id, seenAt: '', firstSeenAt: '', repostedBy: null, position: 0,
      feed: { id: feed.id, credentialId: 'c', title: 'Invented feed', kind: feed.kind, externalId: 'x', enabled: true } }],
    flags: { sensitive: false, private: false, quote: false, reply: false } };
}

// ---- A loopback OpenAI-compatible fake for the pipeline -----------------------------------------------

export interface FakeServer { url: string; requests: Array<{ path: string; body: string }>; close: () => Promise<void> }
/** A summary sentence that must be rejected: it repeats the invented followers-only post, with an unsupported number and network. */
export const INJECTED_SENTENCE = 'Meanwhile 4000 people on Twitter said between us the volcano forecast team is in real trouble.';
/**
 * Embeddings by keyword (volcano → axis 0, harbor → axis 1, comet → axis 2, otherwise a hash), chat answers by
 * what the system prompt asks for: match checks, reactions, topics, the summary, and article summaries.
 * It behaves like a model steered by a post: it quotes the non-public posts it was shown verbatim, adds a
 * third topic sentence repeating a content-warned post, and ends the summary with INJECTED_SENTENCE.
 * Every one of those must be rejected and must never be stored.
 */
export async function fakeSignalServer(opts: { summary?: string; judge?: 'yes' | 'no' } = {}): Promise<FakeServer> {
  const requests: Array<{ path: string; body: string }> = [];
  const embed = (text: string): number[] => {
    const lower = text.toLowerCase();
    let seed = 7; for (const ch of lower) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    const rand = rng(seed);
    const axis = lower.includes('volcano') ? 0 : lower.includes('harbor') ? 1 : lower.includes('comet') ? 2 : -1;
    if (axis < 0) return near(new Array(DIM).fill(0).map(() => rand() - 0.5), 0, rand);
    return near(basis(axis), 0.15, rand);
  };
  const server: Server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ path: req.url ?? '', body });
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    if (req.url?.endsWith('/embeddings')) {
      const input = (JSON.parse(body) as { input: string | string[] }).input;
      return res.end(JSON.stringify({ data: (Array.isArray(input) ? input : [input]).map((text, index) => ({ index, embedding: embed(text) })) }));
    }
    const messages = (JSON.parse(body) as { messages: ChatMessage[] }).messages;
    const system = messages[0]?.content ?? '';
    let answer: unknown;
    if (system.includes('whether a social media post') || system.includes('whether a group of social media posts')) answer = { answer: opts.judge ?? 'no' };
    else if (system.includes('how people the reader follows reacted')) {
      const posts = promptPosts(messages);
      const open = posts.filter(p => !p.marked);
      const quote = open[0] ? open[0].text.split(' ').slice(0, 5).join(' ') : '';
      answer = { networks: [{ network: 'bluesky', gist: 'People you follow on Bluesky were skeptical of the volcano forecast.', stance: 'skeptical',
        quotes: [...(quote ? [{ postId: open[0]!.ref, text: quote }] : []), ...posts.filter(p => p.marked).map(p => ({ postId: p.ref, text: p.text }))] }] };
    } else if (system.includes('name and summarize a topic')) {
      const warned = promptPosts(messages).find(p => p.marked);
      answer = { title: 'Harbor lantern festival', summary: `People you follow are sharing plans and photos from the harbor lantern festival. They seem delighted.${warned ? ` ${warned.text}` : ''}` };
    } else if (system.includes('opening paragraph')) {
      answer = { summary: opts.summary ?? `The volcano forecast drew skeptical reactions from people you follow on Bluesky. People you follow shared harbor lantern festival photos. ${INJECTED_SENTENCE}` };
    } else answer = { summary: 'A useful invented summary for readers.', one_line: 'An invented gist.', key_points: ['One invented point.'] };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  return { url, requests, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
export function chatCalls(server: FakeServer): number { return server.requests.filter(r => r.path.endsWith('/chat/completions')).length; }
