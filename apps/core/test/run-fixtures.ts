import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { readConfig, type Config } from '../src/config.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import type { UiOptions } from '../src/server/ui/system-actions.ts';
import type { SocialDeps } from '../src/social/http.ts';
import { createWorkspaceUser, type TestDb } from './helpers.ts';
import { Browser } from './ui-helpers.ts';
import { csrfToken } from '../src/server/ui/protection.ts';

/** A loopback OpenAI-compatible fake: /models, /embeddings and chat completions. */
export async function fakeModels(): Promise<{url: string; requests: string[]; close: () => Promise<void>}> {
  const requests: string[] = [];
  const server: Server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    requests.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end('{"data":[]}');
    if (req.url?.endsWith('/embeddings')) return res.end(JSON.stringify({data: [{embedding: [1, 0, 0]}]}));
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({summary: 'A synthetic summary.', one_line: 'Synthetic.', key_points: []})}}]}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as {port: number}).port}/v1`;
  return {url, requests, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })};
}

/** A loopback URL that refuses connections (a port we opened and closed). */
export async function deadUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as {port: number}).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1`;
}

export function enrichFor(url: string, embeddingUrl = url) {
  return readEnrichConfig({LF_LLM_BASE_URL: url, LF_LLM_MODEL: 'test-chat', LF_EMBEDDING_BASE_URL: embeddingUrl,
    LF_EMBEDDING_MODEL: 'test-embedding', LF_WAYBACK_FALLBACK: 'false'});
}

export const PASSWORD = 'a synthetic run password';

/** A signed-in reader in a fresh workspace with its own app instance. */
export async function signedIn(t: TestDb, name: string, options: UiOptions = {}, network: SocialDeps = {}, config: Config = readConfig()) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const app = createApp({config: {...config, db: t.config}, appDb: t.appDb, systemDb: t.systemDb}, network, options);
  const browser = new Browser(app, config.publicBaseUrl);
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  browser.cookies.set('lf_session', result.token);
  const csrf = csrfToken(result.session);
  return {...ws, email, app, browser, csrf, session: result.session};
}

/** Every listed POST refuses a missing or wrong token and a foreign origin. */
export async function assertCsrf(browser: Browser, csrf: string, paths: string[], body: Record<string, string> = {}) {
  for (const path of paths) {
    const attempts: Array<[string, RequestInit]> = [
      ['missing token', {method: 'POST', headers: {origin: browser.origin}, body: new URLSearchParams(body)}],
      ['wrong token', {method: 'POST', headers: {origin: browser.origin}, body: new URLSearchParams({...body, csrf: csrf.slice(1) + 'x'})}],
      ['foreign origin', {method: 'POST', headers: {origin: 'https://evil.example'}, body: new URLSearchParams({...body, csrf})}],
      ['no origin', {method: 'POST', body: new URLSearchParams({...body, csrf})}],
    ];
    for (const [label, init] of attempts) {
      const response = await browser.request(path, init);
      assert.equal(response.status, 403, `${path}: ${label}`);
    }
  }
}

export async function waitFor<T>(load: () => Promise<T>, done: (value: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await load();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${JSON.stringify(value)}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
