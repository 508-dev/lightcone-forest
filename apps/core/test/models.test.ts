import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { readEnrichConfig, type EnrichConfig } from '../src/enrich/config.ts';
import { chatLlm, forgetQuirks, knownChatQuirks, ModelTruncatedError } from '../src/enrich/llm.ts';
import { modelErrorCode } from '../src/enrich/errors.ts';
import { completeJson, parseJsonContent } from '../src/enrich/complete.ts';
import { embedMany, embedsOneAtATime, ensureStoryQueryEmbeddings, ensureThemeQueryEmbeddings, forgetEmbeddingQuirks,
  queryEmbeddingInput, QWEN3_QUERY_TEMPLATE, runStoryEmbedding } from '../src/enrich/embedding.ts';
import { describeModels, noteEmbeddingModel, resetEndpoint, resolveEnrichConfig, saveEndpoint, suggestsQueryTemplate,
  ABSOLUTE_THRESHOLDS, ModelSettingsError } from '../src/models/settings.ts';
import { checkChat, checkEmbedding } from '../src/models/check.ts';
import { latestEmbeddingJob, requestReembed, runReembedJob } from '../src/models/reembed.ts';
import { loadEnrichments, embeddingOf } from '../src/edition/build.ts';
import { getSetting, setSetting, settingDefault, SETTING_KEYS } from '../src/edition/settings.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { ingestSource } from '../src/ingest.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { signedIn, deadUrl } from './run-fixtures.ts';
import { formData } from './ui-helpers.ts';
import { JSDOM } from 'jsdom';
import { z } from 'zod';
import { runStoryEmbeddings } from '../src/enrich/embedding.ts';
import { insertLlmUsage } from '../src/enrich/db.ts';
import { usageTotals } from '../src/models/usage.ts';
import { loadPreferenceVectors } from '../src/edition/preferences.ts';

let t: TestDb;
const savedKey = process.env.LF_SECRETS_KEY;
before(async () => { t = await setupTestDb(); process.env.LF_SECRETS_KEY = generateSecretsKey(); });
after(async () => {
  if (savedKey === undefined) delete process.env.LF_SECRETS_KEY; else process.env.LF_SECRETS_KEY = savedKey;
  if (t) await teardownTestDb(t);
});
beforeEach(async () => {
  forgetQuirks(); forgetEmbeddingQuirks();
  await sql`delete from instance_setting`.execute(t.systemDb);
});

/** The first account signed in on this fresh database is the instance admin. */
let adminSession: Awaited<ReturnType<typeof signedIn>> | undefined;
const asAdmin = async () => adminSession ??= await signedIn(t, 'Models admin');

interface Seen { path: string; body: Record<string, unknown>; auth: string | undefined }
type Reply = { status?: number; json?: unknown; text?: string };

/** A loopback OpenAI-compatible fake whose answers a test scripts per request. */
async function fakeServer(answer: (path: string, body: Record<string, unknown>, req: IncomingMessage) => Reply) {
  const seen: Seen[] = [];
  const server: Server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const path = (req.url ?? '').replace(/^\/v1/, '');
    seen.push({ path, body, auth: req.headers.authorization });
    const reply = answer(path, body, req);
    res.statusCode = reply.status ?? 200;
    res.setHeader('content-type', reply.text !== undefined ? 'text/plain' : 'application/json');
    res.end(reply.text ?? JSON.stringify(reply.json ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  return { url, seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
const chatReply = (content: unknown, extra: Record<string, unknown> = {}): Reply =>
  ({ json: { choices: [{ message: { content, ...extra } }], usage: { prompt_tokens: 3, completion_tokens: 2 } } });
/** A deterministic vector for a text, so tests can tell inputs apart. */
// Eighths and quarters: exact in the float4 the database stores.
const vectorFor = (text: string) => { let h = 7; for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 1000; return [1, (h % 8) / 8, (h % 5) / 4, 0.5]; };
const embeddingReply = (body: Record<string, unknown>): Reply => {
  const inputs = Array.isArray(body.input) ? body.input as string[] : [body.input as string];
  return { json: { data: inputs.map((text, index) => ({ index, embedding: vectorFor(text) })) } };
};
function config(url: string, overrides: Partial<{ chatModel: string; embeddingModel: string; template: string }> = {}): EnrichConfig {
  const c = readEnrichConfig({ LF_LLM_BASE_URL: url, LF_LLM_MODEL: overrides.chatModel ?? 'chat-a', LF_EMBEDDING_BASE_URL: url,
    LF_EMBEDDING_MODEL: overrides.embeddingModel ?? 'embed-a', LF_WAYBACK_FALLBACK: 'false' });
  c.embedding.queryTemplate = overrides.template ?? '';
  return c;
}

test('saved values override the environment, the page names each source, and reset brings the environment back', async () => {
  const env = readEnrichConfig({ LF_LLM_BASE_URL: 'http://env.example.test/v1', LF_LLM_MODEL: 'env-chat',
    LF_EMBEDDING_BASE_URL: 'http://env.example.test/v1', LF_EMBEDDING_MODEL: 'env-embed', LF_LLM_API_KEY: 'env-secret-key' });
  let view = await describeModels(t.systemDb, env);
  assert.deepEqual(view.chat.model, { value: 'env-chat', source: 'environment' });
  assert.deepEqual(view.chat.apiKey, { set: true, source: 'environment', unreadable: false });
  assert.deepEqual(view.embedding.apiKey, { set: false, source: 'unset', unreadable: false });
  assert.deepEqual(view.embedding.queryTemplate, { value: '', source: 'unset' });

  await saveEndpoint(t.systemDb, 'chat', { baseUrl: 'http://saved.example.test/v1/', model: 'saved-chat' }, null, env);
  view = await describeModels(t.systemDb, env);
  assert.deepEqual(view.chat.baseUrl, { value: 'http://saved.example.test/v1', source: 'saved' });
  assert.deepEqual(view.chat.model, { value: 'saved-chat', source: 'saved' });
  let resolved = await resolveEnrichConfig(t.systemDb, env);
  assert.equal(resolved.articleSummary.model, 'saved-chat');
  assert.equal(resolved.discussionSummary.model, 'saved-chat');
  assert.equal(resolved.articleSummary.apiKey, 'env-secret-key', 'an unsaved key still comes from the environment');
  assert.equal(resolved.embedding.model, 'env-embed');

  // A value equal to the environment's isn't stored: the page keeps saying where it comes from.
  await saveEndpoint(t.systemDb, 'chat', { baseUrl: 'http://env.example.test/v1', model: 'saved-chat' }, null, env);
  view = await describeModels(t.systemDb, env);
  assert.equal(view.chat.baseUrl.source, 'environment');
  assert.equal(view.chat.model.source, 'saved');

  await resetEndpoint(t.systemDb, 'chat', null, env);
  resolved = await resolveEnrichConfig(t.systemDb, env);
  assert.equal(resolved.articleSummary.model, 'env-chat');
  assert.equal((await describeModels(t.systemDb, env)).chat.model.source, 'environment');

  // Nothing is assumed: no environment and nothing saved means unset.
  const bare = await describeModels(t.systemDb, readEnrichConfig({}));
  assert.deepEqual(bare.chat.model, { value: '', source: 'unset' });
  assert.equal(readEnrichConfig({}).embedding.model, '');

  await assert.rejects(saveEndpoint(t.systemDb, 'chat', { baseUrl: 'ftp://x.example.test', model: 'm' }, null, env), ModelSettingsError);
  await assert.rejects(saveEndpoint(t.systemDb, 'chat', { baseUrl: 'https://user:pw@x.example.test/v1', model: 'm' }, null, env), /not in the URL/);
  await assert.rejects(saveEndpoint(t.systemDb, 'embedding', { baseUrl: 'https://x.example.test/v1', model: 'm', queryTemplate: 'no slot' }, null, env), /\{text\}/);
});

test('API keys are stored encrypted, never shown again, and refused without a secrets key', async () => {
  const a = await asAdmin();
  const plain = 'sk-synthetic-model-key-1234567890';
  let page = await a.browser.get('/settings/models');
  assert.match(page, /Language model/);
  const values = formData(page, 'form#chat');
  const response = await a.browser.post('/settings/models', { ...values, base_url: 'https://api.example.test/v1', model: 'chat-x', api_key: plain, action: 'save' }, values.csrf!);
  assert.equal(response.status, 303);
  page = await a.browser.get('/settings/models');
  assert.match(page, /Language model saved/);
  assert.match(page, /API key: Set \(saved here\)/);
  assert.doesNotMatch(page, new RegExp(plain));
  assert.doesNotMatch(page, /sk-synthetic/);
  const stored = JSON.stringify((await sql`select value from instance_setting`.execute(t.systemDb)).rows);
  assert.doesNotMatch(stored, new RegExp(plain));
  assert.match(stored, /"apiKey":"v1:/);
  assert.equal((await resolveEnrichConfig(t.systemDb, readEnrichConfig({}))).articleSummary.apiKey, plain);
  // The app role can't read instance settings at all.
  await assert.rejects(sql`select * from instance_setting`.execute(t.appDb), /permission denied/);

  const key = process.env.LF_SECRETS_KEY;
  delete process.env.LF_SECRETS_KEY;
  try {
    await assert.rejects(saveEndpoint(t.systemDb, 'chat', { baseUrl: 'https://api.example.test/v1', model: 'chat-x', apiKey: 'another' }, null),
      /Set LF_SECRETS_KEY/);
    page = await a.browser.get('/settings/models');
    assert.match(page, /The saved key can't be unlocked/);
  } finally { process.env.LF_SECRETS_KEY = key; }
});

test('the Test buttons report works, cannot connect, unauthorized, model not found and the vector size', async () => {
  const server = await fakeServer((path, body, req) => {
    if (req.headers.authorization === 'Bearer wrong') return { status: 401, json: { error: { message: 'Incorrect API key provided: wrong' } } };
    if (body.model === 'missing') return { status: 404, json: { error: { message: 'The model `missing` does not exist' } } };
    if (path === '/embeddings') return embeddingReply(body);
    if (body.model === 'reasoning-chat') {
      return { json: { choices: [{ finish_reason: 'stop', message: { content: 'OK', reasoning_content: 'Let me think. '.repeat(30) } }], usage: { prompt_tokens: 3, completion_tokens: 92 } } };
    }
    if (body.model === 'reasoning-only') {
      return { json: { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'Let me think. '.repeat(40) } }], usage: { prompt_tokens: 3, completion_tokens: Number(body.max_tokens) } } };
    }
    return chatReply('OK');
  });
  try {
    assert.deepEqual(await checkChat({ baseUrl: server.url, model: 'chat-a' }), { ok: true, kind: 'works', message: 'Works: chat-a answered.' });
    assert.deepEqual(await checkChat({ baseUrl: server.url, model: 'reasoning-chat' }), { ok: true, kind: 'works', message: 'Works: reasoning-chat answered.' });
    const reasoningOnly = await checkChat({ baseUrl: server.url, model: 'reasoning-only' });
    assert.equal(reasoningOnly.ok, false);
    assert.equal(reasoningOnly.kind, 'answer');
    assert.equal(reasoningOnly.message, 'The model ran out of output tokens before answering.');
    assert.doesNotMatch(reasoningOnly.message, /unexpected reply/i);
    const embedding = await checkEmbedding({ baseUrl: server.url, model: 'embed-a' });
    assert.equal(embedding.ok, true);
    assert.equal(embedding.dimensions, 4);
    assert.match(embedding.message, /vectors of size 4/);
    const unauthorized = await checkChat({ baseUrl: server.url, model: 'chat-a', apiKey: 'wrong' });
    assert.equal(unauthorized.kind, 'unauthorized');
    assert.doesNotMatch(unauthorized.message, /Incorrect API key/, 'nothing the server says is echoed');
    assert.equal((await checkChat({ baseUrl: server.url, model: 'missing' })).kind, 'model');
    assert.equal((await checkEmbedding({ baseUrl: server.url, model: 'missing' })).kind, 'model');
    const dead = await checkChat({ baseUrl: await deadUrl(), model: 'chat-a' });
    assert.equal(dead.kind, 'connect');
    assert.match(dead.message, /Can't connect/);
    assert.equal((await checkChat({ baseUrl: '', model: '' })).kind, 'unset');
    assert.equal(server.seen.find((s) => s.path === '/chat/completions' && s.body.model === 'chat-a')!.body.max_tokens, 512, 'a small ceiling, not a tiny one');
    assert.deepEqual(server.seen.filter((s) => s.path === '/chat/completions' && s.body.model === 'reasoning-only').map((s) => s.body.max_tokens), [512, 1024], 'truncated check retries once at double the ceiling');

    // Through the page, with unsaved form values, for the admin only.
    const a = await asAdmin();
    const values = formData(await a.browser.get('/settings/models'), 'form#embedding');
    await a.browser.post('/settings/models', { ...values, base_url: server.url, model: 'embed-a', action: 'test' }, values.csrf!);
    const page = await a.browser.get('/settings/models');
    assert.match(page, /Embedding model: Works: embed-a returns vectors of size 4\./);
    assert.match(page, new RegExp(`value="${server.url}"`), 'the tested values stay in the form');
    assert.equal((await describeModels(t.systemDb, readEnrichConfig({}))).embedding.model.source, 'unset', 'testing saves nothing');

    // The Test button checks the URL as saving does, and sends nothing for a bad one.
    const seen = server.seen.length;
    const withKey = server.url.replace('http://', 'http://user:key@');
    await a.browser.post('/settings/models', { ...values, base_url: withKey, model: 'embed-a', action: 'test' }, values.csrf!);
    assert.match(await a.browser.get('/settings/models'), /Embedding model: Put the API key in the key field, not in the URL\./);
    await a.browser.post('/settings/models', { ...values, base_url: 'file:///etc/passwd', model: 'embed-a', action: 'test' }, values.csrf!);
    assert.match(await a.browser.get('/settings/models'), /Embedding model: Enter a URL starting with http:\/\/ or https:\/\/\./);
    assert.equal(server.seen.length, seen, 'no request for a refused URL');
  } finally { await server.close(); }
});

test('only the instance admin opens Settings → Models, and its forms are CSRF-protected', async () => {
  const adminReader = await asAdmin();
  const other = await signedIn(t, 'Models not admin');
  const admins = (await sql<{ id: string }>`select id from app_user where is_admin`.execute(t.systemDb)).rows.map((r) => r.id);
  assert.deepEqual(admins, [adminReader.session.userId], 'one admin per instance: the first account');
  const denied = await other.browser.request('/settings/models');
  assert.equal((await adminReader.browser.request('/settings/models')).status, 200);
  assert.match(await adminReader.browser.get('/today'), /href="\/settings\/models"/);
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /Only the instance admin/);
  assert.doesNotMatch(await other.browser.get('/today'), /href="\/settings\/models"/);
  const posted = await other.browser.post('/settings/models', { endpoint: 'chat', base_url: 'http://x.example.test/v1', model: 'x', action: 'save' }, other.csrf);
  assert.equal(posted.status, 403);
  assert.equal((await other.browser.post('/settings/models/reembed', {}, other.csrf)).status, 403);
  const { assertCsrf } = await import('./run-fixtures.ts');
  await assertCsrf(adminReader.browser, adminReader.csrf, ['/settings/models', '/settings/models/reembed', '/settings/models/dismiss'], { endpoint: 'chat' });

  // Re-embedding shows its progress and polls while it runs.
  await sql`insert into embedding_job (status, model, message, requested_by, counts) values ('running', 'embed-a',
    'Re-embedding 3 recent stories and posts.', ${adminReader.session.userId}, '{"items":3,"done":1,"failed":0}')`.execute(t.systemDb);
  const progress = await adminReader.browser.get('/settings/models');
  assert.match(progress, /id="reembed-section"[^>]*data-poll="\/settings\/models"/);
  assert.match(progress, /Running\.<\/strong>\s*Re-embedding 3 recent stories and posts\. \(1 of 3\)/);
  await sql`update embedding_job set status = 'done', finished_at = now(), message = 'Done.'`.execute(t.systemDb);
  assert.doesNotMatch(await adminReader.browser.get('/settings/models'), /data-poll=/);
});

test('provider quirks: temperature, max_completion_tokens, code fences and reasoning_content', async () => {
  const server = await fakeServer((_path, body) => {
    if (body.model === 'no-temperature' && 'temperature' in body) {
      return { status: 400, json: { error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } } };
    }
    if (body.model === 'new-tokens' && 'max_tokens' in body) {
      return { status: 400, json: { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } } };
    }
    if (body.model === 'fenced') return chatReply('Here you go:\n```json\n{"answer":"yes"}\n```\nAnything else?');
    if (body.model === 'reasoner') return chatReply('{"answer":"no"}', { reasoning_content: 'Let me think {"answer":"yes"}' });
    if (body.model === 'thinker') return chatReply('<think>{"answer":"yes"}</think>\n{"answer":"no"}');
    return chatReply('{"answer":"yes"}');
  });
  try {
    const cfg = (model: string) => ({ baseUrl: server.url, model });
    assert.equal((await chatLlm(cfg('no-temperature'), [{ role: 'user', content: 'q' }])).content, '{"answer":"yes"}');
    assert.deepEqual(knownChatQuirks(cfg('no-temperature')), { noTemperature: true });
    const before = server.seen.length;
    await chatLlm(cfg('no-temperature'), [{ role: 'user', content: 'q' }]);
    assert.equal(server.seen.length, before + 1, 'remembered: no second rejected call');
    assert.equal('temperature' in server.seen.at(-1)!.body, false);

    await chatLlm(cfg('new-tokens'), [{ role: 'user', content: 'q' }], { maxTokens: 33 });
    assert.deepEqual(knownChatQuirks(cfg('new-tokens')), { maxCompletionTokens: true });
    assert.equal(server.seen.at(-1)!.body.max_completion_tokens, 33);
    assert.equal('max_tokens' in server.seen.at(-1)!.body, false);
    assert.equal(server.seen.at(-1)!.body.temperature, 0, 'only the rejected parameter is left out');
    assert.deepEqual(knownChatQuirks(cfg('other')), {}, 'remembered per endpoint and model');

    const schema = z.object({ answer: z.enum(['yes', 'no']) });
    const ask = (model: string) => completeJson(t.systemDb, 'quirk_test', cfg(model), [{ role: 'user', content: 'q' }], schema, { record: false });
    assert.deepEqual(await ask('fenced'), { answer: 'yes' });
    assert.deepEqual(await ask('reasoner'), { answer: 'no' }, 'reasoning_content is never the answer');
    assert.deepEqual(await ask('thinker'), { answer: 'no' }, 'inline thinking is dropped');
    assert.deepEqual(parseJsonContent('```\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(parseJsonContent('Sure! {"a":[1,2]} Hope that helps.'), { a: [1, 2] });
    assert.equal(parseJsonContent('no json here'), null);
  } finally { await server.close(); }
});

test('a cut-off reasoning reply gets its own error and retries once with double the ceiling', async () => {
  const server = await fakeServer((_path, body) => {
    const maxTokens = Number(body.max_tokens ?? 0);
    if (maxTokens < 4096) {
      return { json: { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'Thinking without an answer. '.repeat(20) } }],
        usage: { prompt_tokens: 3, completion_tokens: maxTokens } } };
    }
    return { json: { choices: [{ finish_reason: 'length', message: { content: '<think>plan the answer</think>\n{"answer":"yes"}', reasoning_content: 'plan the answer' } }],
      usage: { prompt_tokens: 3, completion_tokens: 20 } } };
  });
  const alwaysTruncated = await fakeServer((_path, body) => ({ json: {
    choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'Thinking forever. '.repeat(50) } }],
    usage: { prompt_tokens: 3, completion_tokens: Number(body.max_tokens) },
  } }));
  try {
    const schema = z.object({ answer: z.enum(['yes', 'no']) });
    const cfg = { baseUrl: server.url, model: 'reasoner' };
    assert.deepEqual(await completeJson(t.systemDb, 'truncated-retry', cfg, [{ role: 'user', content: 'q' }], schema,
      { record: false, maxTokens: 2048 }), { answer: 'yes' });
    assert.deepEqual(server.seen.map((s) => s.body.max_tokens), [2048, 4096], 'retried once with double the ceiling');
    assert.ok(server.seen.every((s) => s.body.temperature === 0));

    const alwaysCfg = { baseUrl: alwaysTruncated.url, model: 'reasoner' };
    await assert.rejects(
      completeJson(t.systemDb, 'truncated-fail', alwaysCfg, [{ role: 'user', content: 'q' }], schema, { record: false }),
      (error: unknown) => error instanceof ModelTruncatedError && error.message === 'The model ran out of output tokens before answering.',
    );
    assert.deepEqual(alwaysTruncated.seen.map((s) => s.body.max_tokens), [8192, 16384], 'default ceiling doubles and stops at 16,384');
    assert.equal(modelErrorCode(new ModelTruncatedError()), 'model-truncated');
  } finally {
    await server.close();
    await alwaysTruncated.close();
  }
});

test('only an empty cut-off reply is a truncation, and a retry keeps the quirks and counts usage once', async () => {
  const cutOff = (content: string, completion: number) => ({ json: { choices: [{ finish_reason: 'length', message: { content } }], usage: { prompt_tokens: 3, completion_tokens: completion } } });
  const server = await fakeServer((_path, body) => {
    const maxTokens = Number(body.max_tokens ?? body.max_completion_tokens ?? 0);
    switch (body.model) {
      case 'open-think': return maxTokens < 4096 ? cutOff('<think>Still thinking about the question and', maxTokens)
        : { json: { choices: [{ finish_reason: 'stop', message: { content: '<think>done</think>{"answer":"no"}' } }], usage: { prompt_tokens: 3, completion_tokens: 30 } } };
      case 'partial': return cutOff('{"answer": "ye', maxTokens);
      case 'empty-stop': return { json: { choices: [{ finish_reason: 'stop', message: { content: '' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } } };
      case 'picky-reasoner':
        if ('temperature' in body) return { status: 400, json: { error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } } };
        return maxTokens < 4096 ? cutOff('', maxTokens)
          : { json: { choices: [{ finish_reason: 'stop', message: { content: '{"answer":"yes"}', reasoning_content: 'thought' } }], usage: { prompt_tokens: 3, completion_tokens: 700 } } };
      default: return chatReply('OK');
    }
  });
  try {
    forgetQuirks();
    const schema = z.object({ answer: z.enum(['yes', 'no']) });
    const ask = (model: string, opts: { record?: boolean; maxTokens?: number } = {}) =>
      completeJson(t.systemDb, 'truncation-edge', { baseUrl: server.url, model }, [{ role: 'user', content: 'q' }], schema, { record: false, maxTokens: 2048, ...opts });
    const sent = (model: string) => server.seen.filter((s) => s.body.model === model).map((s) => s.body.max_tokens ?? s.body.max_completion_tokens);

    assert.deepEqual(await ask('open-think'), { answer: 'no' }, 'a reply cut off inside <think> is truncated, then retried');
    assert.deepEqual(sent('open-think'), [2048, 4096]);

    await assert.rejects(ask('partial'), (error: unknown) => !(error instanceof ModelTruncatedError) && /valid JSON/.test((error as Error).message),
      'a partial answer is a JSON problem, not a truncation');
    assert.deepEqual(sent('partial'), [2048, 2048], 'the JSON retry, not a doubled ceiling');

    await assert.rejects(ask('empty-stop'), (error: unknown) => !(error instanceof ModelTruncatedError));
    assert.ok(sent('empty-stop').every((n) => n === 2048), 'an empty answer that was not cut off is not retried with more tokens');

    assert.deepEqual(await ask('picky-reasoner', { record: true }), { answer: 'yes' });
    assert.deepEqual(server.seen.filter((s) => s.body.model === 'picky-reasoner').map((s) => ['temperature' in s.body, s.body.max_tokens]),
      [[true, 2048], [false, 2048], [false, 4096]], 'the temperature retry keeps the ceiling; the doubled retry keeps the quirk');
    const rows = (await sql<{ output_tokens: number }>`select output_tokens from llm_usage where feature = 'truncation-edge'`.execute(t.systemDb)).rows;
    assert.deepEqual(rows.map((r) => r.output_tokens), [700], 'one usage row, for the call that answered');
  } finally { await server.close(); forgetQuirks(); }
});

test('embedding usage records reported tokens and estimates a batch whose usage is omitted', async () => {
  let calls = 0;
  const server = await fakeServer((_path, body) => {
    calls++;
    const reply = embeddingReply(body);
    const usage = calls === 1 ? { prompt_tokens: 17, total_tokens: 19 } : calls === 2 ? { total_tokens: 23 } : undefined;
    return { json: { ...(reply.json as object), usage } };
  });
  try {
    await embedMany(t.systemDb, { baseUrl: server.url, model: 'usage-test' }, ['a', 'b', 'c', 'd', 'e'], 2);
    const rows = (await sql<{ input_tokens: number; output_tokens: number; estimated: boolean }>`
      select input_tokens, output_tokens, estimated from llm_usage where model = 'usage-test'
    `.execute(t.systemDb)).rows;
    assert.deepEqual(rows.map(r => r.input_tokens).sort((a,b) => a-b), [1, 17, 23]);
    assert.deepEqual(rows.map(r => r.output_tokens), [0, 0, 0]);
    assert.deepEqual(rows.map(r => r.estimated).sort(), [false, false, true]);
  } finally { await server.close(); }
});

test('prices apply at write time and usage totals keep unpriced calls distinct', async () => {
  const admin = await asAdmin();
  const ws = await createWorkspaceUser(t.systemDb, 'Usage workspace', 'reader');
  const server = await fakeServer((path, body) => path === '/embeddings'
    ? { json: { ...(embeddingReply(body).json as object), usage: { prompt_tokens: 100 } } }
    : chatReply('{"answer":"yes"}'));
  try {
    const env = config(server.url, { chatModel: 'priced-chat', embeddingModel: 'priced-embed' });
    await completeJson(t.systemDb, 'price-test', env.articleSummary, [{ role: 'user', content: 'q' }], z.object({ answer: z.string() }));
    await embedMany(t.systemDb, env.embedding, ['a'], 2);
    await saveEndpoint(t.systemDb, 'chat', { baseUrl: server.url, model: 'priced-chat', inputPrice: '2', outputPrice: '4' }, admin.session.userId, env);
    await saveEndpoint(t.systemDb, 'embedding', { baseUrl: server.url, model: 'priced-embed', inputPrice: '5' }, admin.session.userId, env);
    await completeJson(t.systemDb, 'price-test', env.articleSummary, [{ role: 'user', content: 'q' }], z.object({ answer: z.string() }));
    await embedMany(t.systemDb, env.embedding, ['b'], 2, ws.workspaceId);
    await insertLlmUsage(t.systemDb, { feature: 'price-test', model: 'priced-chat', inputTokens: 3, outputTokens: 2, workspaceId: ws.workspaceId });
    const rows = (await sql<{ feature: string; cost_usd: string | null; workspace_id: string | null }>`select feature,cost_usd,workspace_id from llm_usage
      where model in ('priced-chat','priced-embed')`.execute(t.systemDb)).rows;
    assert.deepEqual(rows.map(row => `${row.feature}:${row.workspace_id ? 'personal' : 'shared'}:${row.cost_usd === null ? 'null' : Number(row.cost_usd)}`).sort(),
      ['embedding:personal:0.0005', 'embedding:shared:null', 'price-test:personal:0.000014', 'price-test:shared:0.000014', 'price-test:shared:null']);
    await saveEndpoint(t.systemDb, 'chat', { baseUrl: server.url, model: 'priced-chat', inputPrice: '7', outputPrice: '4' }, admin.session.userId, env);
    assert.equal(Number((await sql<{ cost_usd:string }>`select cost_usd from llm_usage where workspace_id=${ws.workspaceId} and feature='price-test'`.execute(t.systemDb)).rows[0]!.cost_usd), 0.000014);
    const totals = await usageTotals(t.systemDb);
    const shared = totals.find(row => row.days === 7 && row.workspace === 'Shared' && row.feature === 'price-test')!;
    assert.equal(shared.calls, '2'); assert.equal(shared.input_tokens, '6'); assert.equal(shared.output_tokens, '4'); assert.equal(shared.cost, null);
    const personal = totals.find(row => row.days === 30 && row.workspace.includes(ws.workspaceId) && row.feature === 'embedding')!;
    assert.equal(personal.calls, '1'); assert.equal(personal.input_tokens, '100'); assert.equal(Number(personal.cost), 0.0005);
    await sql`insert into llm_usage(workspace_id,feature,model,input_tokens,output_tokens,cost_usd,created_at)
      values (${ws.workspaceId},'embedding','priced-embed',50,0,0.001,now()-interval '12 days'),
             (${ws.workspaceId},'embedding','priced-embed',25,0,0.002,now()-interval '31 days')`.execute(t.systemDb);
    const windows = await usageTotals(t.systemDb);
    const line = (days: number) => windows.find(row => row.days === days && row.workspace.includes(ws.workspaceId) && row.feature === 'embedding')!;
    assert.equal(line(7).calls, '1'); assert.equal(line(7).input_tokens, '100');
    assert.equal(line(30).calls, '2'); assert.equal(line(30).input_tokens, '150'); assert.equal(Number(line(30).cost), 0.0015);
    const page = await admin.browser.get('/settings/models');
    assert.match(page, /no price set/); assert.match(page, /priced-embed/); assert.match(page, /Recent price changes/);
    await insertLlmUsage(t.systemDb, { feature: 'estimated-test', model: 'priced-chat', inputTokens: 100, outputTokens: 20,
      workspaceId: ws.workspaceId, estimated: true });
    const estimatedPage = await admin.browser.get('/settings/models');
    assert.match(estimatedPage, /estimated-test/);
    assert.match(estimatedPage, /<td class="num" data-label="Input tokens">100 \(estimated\)<\/td><td class="num" data-label="Output tokens">20 \(estimated\)<\/td><td class="num" data-label="Cost">\$[^<]+ \(estimated\)<\/td>/);
    const estimatedTotal = (await usageTotals(t.systemDb)).find(row => row.days === 7 && row.feature === 'estimated-test')!;
    assert.equal(estimatedTotal.estimated, true);
    assert.ok((await sql`select * from instance_setting_change`.execute(t.systemDb)).rows.length >= 4);
    const form = formData(page, 'form#chat');
    const posted = await admin.browser.post('/settings/models', { ...form, base_url: server.url, model: 'priced-chat', input_price: '9', output_price: '3', action: 'save' }, form.csrf!);
    assert.equal(posted.status, 303);
    assert.match(await admin.browser.get('/settings/models'), /name="input_price"[^>]*value="9"/);
    await assert.rejects(saveEndpoint(t.systemDb, 'embedding', { baseUrl: server.url, model: 'priced-embed', inputPrice: '-1' }, null, env), ModelSettingsError);
  } finally { await server.close(); }
});

test('model changes do not silently carry prices to a different model', async () => {
  const admin = await asAdmin();
  const base = readEnrichConfig({});
  await saveEndpoint(t.systemDb, 'chat', { baseUrl: 'https://models.example.test/v1', model: 'model-a', inputPrice: '2', outputPrice: '4' }, admin.session.userId, base);
  const form = formData(await admin.browser.get('/settings/models'), 'form#chat');
  assert.equal(form.input_price, '2'); assert.equal(form.output_price, '4');
  await admin.browser.post('/settings/models', { ...form, model: 'model-b', action: 'save' }, form.csrf!);
  let view = await describeModels(t.systemDb, base);
  assert.equal(view.chat.model.value, 'model-b');
  assert.equal(view.chat.inputPrice, ''); assert.equal(view.chat.outputPrice, '');
  await insertLlmUsage(t.systemDb, {feature:'price-model-change',model:'model-b',inputTokens:10,outputTokens:1});
  assert.equal((await sql<{cost_usd:string|null}>`select cost_usd from llm_usage where feature='price-model-change'`.execute(t.systemDb)).rows[0]!.cost_usd, null);

  await saveEndpoint(t.systemDb, 'chat', { baseUrl: 'https://models.example.test/v1', model: 'model-a', inputPrice: '2', outputPrice: '4' }, admin.session.userId, base);
  const again = formData(await admin.browser.get('/settings/models'), 'form#chat');
  await admin.browser.post('/settings/models', { ...again, model: 'model-b', confirm_prices: '1', action: 'save' }, again.csrf!);
  view = await describeModels(t.systemDb, base);
  assert.equal(view.chat.inputPrice, '2'); assert.equal(view.chat.outputPrice, '4');

  const envA = readEnrichConfig({LF_LLM_BASE_URL:'https://models.example.test/v1', LF_LLM_MODEL:'env-a'});
  const envB = readEnrichConfig({LF_LLM_BASE_URL:'https://models.example.test/v1', LF_LLM_MODEL:'env-b'});
  await saveEndpoint(t.systemDb, 'chat', { baseUrl: envA.articleSummary.baseUrl, model: 'env-a', inputPrice: '6', outputPrice: '8' }, admin.session.userId, envA);
  view = await describeModels(t.systemDb, envB);
  assert.equal(view.chat.model.value, 'env-b');
  assert.equal(view.chat.inputPrice, ''); assert.equal(view.chat.outputPrice, '');
  const previousUrl = process.env.LF_LLM_BASE_URL, previousModel = process.env.LF_LLM_MODEL;
  try {
    process.env.LF_LLM_BASE_URL = envB.articleSummary.baseUrl;
    process.env.LF_LLM_MODEL = 'env-b';
    const staleForm = formData(await admin.browser.get('/settings/models'), 'form#chat');
    assert.equal(staleForm.model, 'env-b'); assert.equal(staleForm.input_price, ''); assert.equal(staleForm.output_price, '');
    await admin.browser.post('/settings/models', { ...staleForm, action: 'save' }, staleForm.csrf!);
  } finally {
    if (previousUrl === undefined) delete process.env.LF_LLM_BASE_URL; else process.env.LF_LLM_BASE_URL = previousUrl;
    if (previousModel === undefined) delete process.env.LF_LLM_MODEL; else process.env.LF_LLM_MODEL = previousModel;
  }
  await insertLlmUsage(t.systemDb, {feature:'price-env-change',model:'env-b',inputTokens:10,outputTokens:1});
  assert.equal((await sql<{cost_usd:string|null}>`select cost_usd from llm_usage where feature='price-env-change'`.execute(t.systemDb)).rows[0]!.cost_usd, null);
});

test('the usage table distinguishes free calls from mixed unpriced calls', async () => {
  const admin = await asAdmin();
  const base = readEnrichConfig({});
  await saveEndpoint(t.systemDb, 'chat', {baseUrl:'https://models.example.test/v1',model:'free-model',inputPrice:'0',outputPrice:'0'}, admin.session.userId, base);
  await insertLlmUsage(t.systemDb, {feature:'free-feature',model:'free-model',inputTokens:5,outputTokens:0});
  await insertLlmUsage(t.systemDb, {feature:'mixed-feature',model:'free-model',inputTokens:5,outputTokens:0});
  await sql`insert into llm_usage(feature,model,input_tokens,output_tokens,cost_usd) values ('mixed-feature','free-model',1,0,null)`.execute(t.systemDb);
  const page = await admin.browser.get('/settings/models');
  assert.match(page, /<td data-label="Feature">free-feature<\/td><td data-label="Model"><code>free-model<\/code><\/td>(?:<td class="num" data-label="[^"]+">\d+<\/td>){3}<td class="num" data-label="Cost">\$0<\/td>/);
  assert.match(page, /<td data-label="Feature">mixed-feature<\/td><td data-label="Model"><code>free-model<\/code><\/td>(?:<td class="num" data-label="[^"]+">\d+<\/td>){3}<td class="num" data-label="Cost">no price set<\/td>/);
});

test('provider quirks: embeddings out of order, and endpoints that take one input at a time', async () => {
  const server = await fakeServer((_path, body) => {
    const inputs = Array.isArray(body.input) ? body.input as string[] : [body.input as string];
    if (body.model === 'single' && Array.isArray(body.input)) return { status: 400, json: { error: { message: 'input must be a string' } } };
    if (body.model === 'first-only') return { json: { data: [{ index: 0, embedding: vectorFor(inputs[0]!) }] } };
    // Out of order, with indexes.
    return { json: { data: inputs.map((text, index) => ({ index, embedding: vectorFor(text) })).reverse() } };
  });
  try {
    const texts = ['alpha', 'beta', 'gamma'];
    const ordered = await embedMany(t.systemDb, { baseUrl: server.url, model: 'shuffled' }, texts, 8);
    assert.deepEqual(ordered, texts.map(vectorFor), 'vectors come back in input order');
    for (const model of ['single', 'first-only']) {
      const cfg = { baseUrl: server.url, model };
      assert.deepEqual(await embedMany(t.systemDb, cfg, texts, 8), texts.map(vectorFor), model);
      assert.equal(embedsOneAtATime(cfg), true, `${model} is remembered as one at a time`);
      const before = server.seen.length;
      await embedMany(t.systemDb, cfg, ['delta', 'epsilon'], 8);
      assert.equal(server.seen.length, before + 2);
      assert.ok(server.seen.slice(before).every((s) => typeof s.body.input === 'string'), 'one input is sent as a string');
    }
  } finally { await server.close(); }
});

test('the query prefix is a setting: none by default, suggested for Qwen3, and a change invalidates the query caches', async () => {
  assert.equal(queryEmbeddingInput('cats'), 'cats');
  assert.equal(queryEmbeddingInput('cats', 'Query: {text}'), 'Query: cats');
  assert.equal(suggestsQueryTemplate('Qwen/Qwen3-Embedding-0.6B'), QWEN3_QUERY_TEMPLATE);
  assert.equal(suggestsQueryTemplate('qwen3-embedding:4b'), QWEN3_QUERY_TEMPLATE);
  assert.equal(suggestsQueryTemplate('text-embedding-3-small'), null);

  const server = await fakeServer((_path, body) => embeddingReply(body));
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Prefix cache', 'reader');
    const inputs = () => server.seen.flatMap((s) => (Array.isArray(s.body.input) ? s.body.input : [s.body.input]) as string[]);
    const plain = config(server.url);
    const prefixed = config(server.url, { template: 'Represent this for retrieval: {text}' });
    const first = await ensureThemeQueryEmbeddings(t.systemDb, ['quiet gardening'], plain, false, ws.workspaceId);
    assert.deepEqual(inputs(), ['quiet gardening'], 'no prefix by default');
    await ensureThemeQueryEmbeddings(t.systemDb, ['quiet gardening'], plain, false, ws.workspaceId);
    assert.equal(server.seen.length, 1, 'cached');
    const second = await ensureThemeQueryEmbeddings(t.systemDb, ['quiet gardening'], prefixed, false, ws.workspaceId);
    assert.deepEqual(inputs().at(-1), 'Represent this for retrieval: quiet gardening', 'a new template is a cache miss');
    assert.notDeepEqual(first.get('quiet gardening'), second.get('quiet gardening'));
    const cached = await ensureThemeQueryEmbeddings(t.systemDb, ['quiet gardening'], prefixed, true, ws.workspaceId);
    assert.deepEqual(cached.get('quiet gardening'), second.get('quiet gardening'));
    const otherModel = await ensureThemeQueryEmbeddings(t.systemDb, ['quiet gardening'], config(server.url, { embeddingModel: 'embed-b' }), true, ws.workspaceId);
    assert.equal(otherModel.size, 0, 'another model never reads this cache');

    // Story query embeddings: the template is part of the cache key too.
    const item = await sharedStory('Prefix story', 'https://news.example.test/prefix');
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
      values (${item},'article_summary','h','v1','chat-a','done',${JSON.stringify({ summary: 'A garden summary.', one_line: 'Gardens.' })}::jsonb)`.execute(t.systemDb);
    const a1 = (await ensureStoryQueryEmbeddings(t.systemDb, [item], plain)).get(item);
    const count = server.seen.length;
    assert.deepEqual((await ensureStoryQueryEmbeddings(t.systemDb, [item], plain)).get(item), a1);
    assert.equal(server.seen.length, count);
    const b1 = (await ensureStoryQueryEmbeddings(t.systemDb, [item], prefixed)).get(item);
    assert.equal(server.seen.length, count + 1);
    assert.notDeepEqual(a1, b1);
    assert.equal((await ensureStoryQueryEmbeddings(t.systemDb, [item], config(server.url, { embeddingModel: 'embed-b' }), true)).size, 0);
  } finally { await server.close(); }
});

let storyCount = 0;
async function sharedStory(title: string, url: string): Promise<string> {
  const ws = await createWorkspaceUser(t.systemDb, `Story owner ${++storyCount}`, 'reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, `https://feeds.example.test/models-${storyCount}`);
  const id = `models-${storyCount}`;
  await ingestSource(t.systemDb, feed, [{ sourcePlatform: 'rss', sourceId: id, type: 'article', title, url, published: new Date().toISOString() }]);
  return (await sql<{ id: string }>`select id from item where source_item_id=${id}`.execute(t.systemDb)).rows[0]!.id;
}

test('private query embeddings and re-embedding stay attributed to each workspace', async () => {
  const server = await fakeServer((_path, body) => embeddingReply(body));
  try {
    const owners = [await createWorkspaceUser(t.systemDb, 'Query owner A', 'reader'), await createWorkspaceUser(t.systemDb, 'Query owner B', 'reader')];
    const ids: string[] = [];
    for (const [i, owner] of owners.entries()) {
      const feed = await addFeed(t.systemDb, owner.workspaceId, `https://feeds.example.test/private-query-${i}`, {personal:true});
      await ingestSource(t.systemDb, feed, [{sourcePlatform:'rss',sourceId:`private-query-${i}`,type:'article',title:`Private query ${i}`}]);
      const id = (await sql<{id:string}>`select id from item where source_id=${feed}`.execute(t.systemDb)).rows[0]!.id;
      ids.push(id);
      await sql`insert into preference_event(workspace_id,user_id,kind,item_id) values (${owner.workspaceId},${owner.userId},'like_story',${id})`.execute(t.systemDb);
      await sql`insert into preference_event(workspace_id,user_id,kind,theme_text) values (${owner.workspaceId},${owner.userId},'like_theme',${`Private theme ${i}`})`.execute(t.systemDb);
    }
    const first = config(server.url, {embeddingModel:'private-query-first'});
    for (const owner of owners) await loadPreferenceVectors(t.systemDb, owner.workspaceId, first);
    const usage = async (model:string) => (await sql<{workspace_id:string|null;n:number}>`select workspace_id,count(*)::int as n from llm_usage
      where model=${model} group by workspace_id`.execute(t.systemDb)).rows;
    for (const owner of owners) assert.equal((await usage(first.embedding.model)).find(row=>row.workspace_id===owner.workspaceId)?.n, 2);
    assert.equal((await usage(first.embedding.model)).some(row=>row.workspace_id===null), false);

    const second = config(server.url, {embeddingModel:'private-query-second'});
    const before = server.seen.length;
    const job = await requestReembed(t.systemDb, owners[0]!.userId, second.embedding.model);
    await runReembedJob(t.systemDb, second, {id:job.id});
    assert.equal((await latestEmbeddingJob(t.systemDb))!.status, 'done');
    // Re-embedding is operator maintenance: recorded with no workspace, never charged to readers.
    const reembedUsage = await usage(second.embedding.model);
    assert.ok((reembedUsage.find(row => row.workspace_id === null)?.n ?? 0) > 0);
    assert.equal(reembedUsage.some(row => row.workspace_id !== null), false);
    for (const request of server.seen.slice(before)) {
      const texts = (Array.isArray(request.body.input) ? request.body.input : [request.body.input]) as string[];
      assert.ok(!(texts.some(text=>text.includes('Private query 0') || text.includes('Private theme 0')) &&
        texts.some(text=>text.includes('Private query 1') || text.includes('Private theme 1'))));
    }
    assert.equal((await ensureStoryQueryEmbeddings(t.systemDb, [ids[1]!], second, false, owners[0]!.workspaceId)).size, 0);
    const shared = await sharedStory('Shared query', 'https://news.example.test/shared-query');
    const third = config(server.url, {embeddingModel:'private-query-mixed'});
    const beforeMixed = server.seen.length;
    assert.equal((await ensureStoryQueryEmbeddings(t.systemDb, [ids[0]!,shared,ids[1]!], third)).size, 3);
    const grouped = await usage(third.embedding.model);
    assert.equal(grouped.find(row=>row.workspace_id===null)?.n, 1);
    for (const owner of owners) assert.equal(grouped.find(row=>row.workspace_id===owner.workspaceId)?.n, 1);
    assert.ok(server.seen.slice(beforeMixed).every(row => typeof row.body.input === 'string'));
  } finally { await server.close(); }
});

test('story embeddings batch requests and stop between batches', async () => {
  const server = await fakeServer((_path, body) => embeddingReply(body));
  try {
    const items = [];
    for (let i = 0; i < 5; i++) items.push(await sharedStory(`Batch story ${i}`, `https://news.example.test/batch-${i}`));
    const cfg = config(server.url);
    cfg.embeddingBatchSize = 2;
    const progress: string[] = [];
    const statuses = await runStoryEmbeddings(t.systemDb, items, cfg, { progress: async id => { progress.push(id); } });
    assert.deepEqual(statuses, ['done', 'done', 'done', 'done', 'done']);
    assert.deepEqual(progress, items);
    assert.equal(server.seen.length, 3);
    const another = config(server.url, { embeddingModel: 'stop-test' });
    another.embeddingBatchSize = 2;
    await assert.rejects(runStoryEmbeddings(t.systemDb, items, another, {
      check: async () => { if (server.seen.length === 4) throw new Error('stop'); },
    }), /stop/);
    assert.equal(server.seen.length, 4);
  } finally { await server.close(); }
});

test('a failed embedding batch does not fail other batches', async () => {
  let calls = 0;
  const server = await fakeServer((_path, body) => ++calls === 2 ? { status: 401 } : embeddingReply(body));
  try {
    const items = [];
    for (let i = 0; i < 5; i++) items.push(await sharedStory(`Failure story ${i}`, `https://news.example.test/failure-${i}`));
    const cfg = config(server.url);
    cfg.embeddingBatchSize = 2;
    assert.deepEqual(await runStoryEmbeddings(t.systemDb, items, cfg), ['done', 'done', 'failed', 'failed', 'done']);
    assert.equal(calls, 3);
  } finally { await server.close(); }
});

test('single-input fallback preserves successes around an input error', async () => {
  const server = await fakeServer((_path, body) => {
    if (Array.isArray(body.input)) return { status: 400 };
    if (body.input === 'Fallback B') return { status: body.model === 'fallback-fatal' ? 401 : 400 };
    return embeddingReply(body);
  });
  try {
    const items = [];
    for (const name of ['A', 'B', 'C']) items.push(await sharedStory(`Fallback ${name}`, `https://news.example.test/fallback-${name}`));
    const cfg = config(server.url, { embeddingModel: 'fallback-partial' });
    cfg.embeddingBatchSize = 3;
    assert.deepEqual(await runStoryEmbeddings(t.systemDb, items, cfg), ['done', 'failed', 'done']);
    assert.deepEqual(server.seen.map(s => s.body.input), [['Fallback A', 'Fallback B', 'Fallback C'], 'Fallback A', 'Fallback B', 'Fallback C']);
    const rows = (await sql<{item_id:string;status:string;output:{embedding:number[]}|null}>`
      select item_id,status,output from enrichment where item_id=any(${items}::uuid[]) and kind='embedding'`.execute(t.systemDb)).rows;
    const byItem = new Map(rows.map(row => [row.item_id,row]));
    assert.deepEqual(items.map(id => byItem.get(id)!.status), ['done', 'failed', 'done']);
    assert.deepEqual(byItem.get(items[0]!)!.output?.embedding, vectorFor('Fallback A'));
    assert.deepEqual(byItem.get(items[2]!)!.output?.embedding, vectorFor('Fallback C'));
    const usage = await sql<{n:number}>`select count(*)::int as n from llm_usage where model='fallback-partial'`.execute(t.systemDb);
    assert.equal(usage.rows[0]!.n, 2);
    const fatal = config(server.url, { embeddingModel: 'fallback-fatal' });
    fatal.embeddingBatchSize = 3;
    const before = server.seen.length;
    assert.deepEqual(await runStoryEmbeddings(t.systemDb, items, fatal), ['done', 'failed', 'failed']);
    assert.deepEqual(server.seen.slice(before).map(s => s.body.input), [['Fallback A', 'Fallback B', 'Fallback C'], 'Fallback A', 'Fallback B']);
    assert.equal((await sql<{n:number}>`select count(*)::int as n from llm_usage where model='fallback-fatal'`.execute(t.systemDb)).rows[0]!.n, 1);
  } finally { await server.close(); }
});

test('changing the embedding model: vectors stay per model, absolute thresholds reset with a notice, re-embedding is on demand', async () => {
  const server = await fakeServer((_path, body) => {
    const inputs = Array.isArray(body.input) ? body.input as string[] : [body.input as string];
    // Model B answers in another space: a different vector for the same text.
    return { json: { data: inputs.map((text, index) => ({ index, embedding: body.model === 'embed-b' ? vectorFor(text).reverse() : vectorFor(text) })) } };
  });
  try {
    const ws = await createWorkspaceUser(t.systemDb, 'Model change', 'reader');
    const quiet = await createWorkspaceUser(t.systemDb, 'Model change quiet', 'reader');
    const a = config(server.url, { embeddingModel: 'embed-a' });
    const b = config(server.url, { embeddingModel: 'embed-b' });
    const item = await sharedStory('A story about tides', 'https://news.example.test/tides');
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output)
      values (${item},'article_summary','h','v1','chat-a','done',${JSON.stringify({ summary: 'Tides and moons.', one_line: 'Tides.' })}::jsonb)`.execute(t.systemDb);
    assert.equal(await runStoryEmbedding(t.systemDb, item, a), 'done');
    assert.equal(await runStoryEmbedding(t.systemDb, item, a), 'skipped');
    const vecA = embeddingOf((await loadEnrichments(t.systemDb, [item], 'embed-a')).get(item)?.get('embedding'));
    assert.ok(vecA);
    // Under model B the story is still ready, but has no vector: nothing mixes.
    const underB = (await loadEnrichments(t.systemDb, [item], 'embed-b')).get(item)?.get('embedding');
    assert.equal(underB?.status, 'done');
    assert.equal(embeddingOf(underB), null);

    // Thresholds: the first model recorded resets nothing; a change resets the absolute ones that were changed.
    await setSetting(t.systemDb, ws.workspaceId, 'scoring.min_similarity', 0.5);
    await setSetting(t.systemDb, ws.workspaceId, 'social.mute_threshold', 0.8);
    await setSetting(t.systemDb, ws.workspaceId, 'grouping.meaning_threshold', 0.7);
    assert.equal(await noteEmbeddingModel(t.systemDb, 'embed-a', null), null);
    assert.equal(await noteEmbeddingModel(t.systemDb, 'embed-a', null), null);
    assert.equal(await noteEmbeddingModel(t.systemDb, '', null), null, 'unsetting the model changes nothing');
    const change = await noteEmbeddingModel(t.systemDb, 'embed-b', null);
    assert.deepEqual(change, { from: 'embed-a', to: 'embed-b', reset: 2 });
    assert.equal(await getSetting(t.systemDb, ws.workspaceId, 'scoring.min_similarity'), settingDefault('scoring.min_similarity'));
    assert.equal(await getSetting(t.systemDb, ws.workspaceId, 'social.mute_threshold'), settingDefault('social.mute_threshold'));
    assert.equal(await getSetting(t.systemDb, ws.workspaceId, 'grouping.meaning_threshold'), 0.7, 'day-centred thresholds stay');
    const history = (await sql<{ key: string; user_id: string | null; reason: string }>`select key,user_id,reason from setting_change
      where workspace_id=${ws.workspaceId} order by key`.execute(t.systemDb)).rows;
    assert.deepEqual(history.map((h) => h.key), ['scoring.min_similarity', 'social.mute_threshold']);
    assert.ok(history.every((h) => h.user_id === null && /embed-a to embed-b/.test(h.reason)));
    const notice = (await describeModels(t.systemDb, b)).notice!;
    assert.deepEqual(notice.reset, [{ workspace: ws.workspaceId, keys: ['scoring.min_similarity', 'social.mute_threshold'] }]);
    const { modelNotice } = await import('../src/models/settings.ts');
    assert.deepEqual((await modelNotice(t.systemDb, quiet.workspaceId))!.keys, []);

    // Re-embedding: on demand, per model, with progress.
    const reader = (await sql<{ id: string }>`select id from app_user where workspace_id=${ws.workspaceId}`.execute(t.systemDb)).rows[0]!.id;
    const job = await requestReembed(t.systemDb, reader, 'embed-b');
    assert.equal((await requestReembed(t.systemDb, reader, 'embed-b')).id, job.id, 'one job at a time');
    await runReembedJob(t.systemDb, b, { id: job.id });
    const done = (await latestEmbeddingJob(t.systemDb))!;
    assert.equal(done.status, 'done');
    assert.ok(done.counts.items >= 1 && done.counts.done >= 1, JSON.stringify(done.counts));
    const vecB = embeddingOf((await loadEnrichments(t.systemDb, [item], 'embed-b')).get(item)?.get('embedding'));
    assert.deepEqual(vecB, vectorFor('A story about tides\nTides.\nTides and moons.').reverse());
    assert.notDeepEqual(vecB, vecA);
    assert.equal(embeddingOf((await loadEnrichments(t.systemDb, [item], 'embed-a')).get(item)?.get('embedding')), null,
      'the old vector is replaced, never read as the new model');
  } finally { await server.close(); }
});

test('every similarity setting is classified for the threshold audit', () => {
  const similarity = SETTING_KEYS.filter((k) => /threshold|floor|band|similarity/.test(k));
  const relative = ['social.cluster_threshold', 'grouping.meaning_threshold', 'grouping.meaning_band', 'interests.cluster_threshold'];
  for (const key of similarity) assert.ok((ABSOLUTE_THRESHOLDS as readonly string[]).includes(key) || relative.includes(key), key);
  for (const key of ABSOLUTE_THRESHOLDS) assert.ok(SETTING_KEYS.includes(key), key);
});


test('Enter sends each model endpoint form to Save, not the suggested template or reset', async () => {
  const admin = await asAdmin();
  const base = readEnrichConfig({});
  await saveEndpoint(t.systemDb, 'chat', { baseUrl: 'https://models.example.test/v1', model: 'chat-saved' }, admin.session.userId, base);
  await saveEndpoint(t.systemDb, 'embedding', { baseUrl: 'https://models.example.test/v1', model: 'Qwen/Qwen3-Embedding-0.6B', queryTemplate: 'Query: {text}' }, admin.session.userId, base);
  let page = await admin.browser.get('/settings/models');
  const document = new JSDOM(page).window.document;
  for (const endpoint of ['chat', 'embedding']) {
    const form = document.querySelector(`form#${endpoint}`) as HTMLFormElement;
    const submits = ([...form.querySelectorAll('button')] as HTMLButtonElement[]).filter(button => button.type === 'submit');
    assert.ok(submits.length > 1, `${endpoint} has more than one submit button`);
    const first = submits[0]!;
    assert.equal(first.hidden, true, `${endpoint}: the default button is hidden`);
    assert.equal(first.getAttribute('name'), 'action');
    assert.equal(first.getAttribute('value'), 'save');
    if (endpoint === 'embedding') assert.match(form.textContent ?? '', /Use the suggested template/, 'the suggested-template button is still before the real Save button');
  }

  // The chat form: only the default button's action=save is sent, and the embedding settings stay.
  let values = formData(page, 'form#chat');
  await admin.browser.post('/settings/models', { ...values, model: 'chat-edited', action: 'save' }, values.csrf!);
  let view = await describeModels(t.systemDb, base);
  assert.equal(view.chat.model.value, 'chat-edited');
  assert.equal(view.embedding.model.value, 'Qwen/Qwen3-Embedding-0.6B');
  assert.equal(view.embedding.queryTemplate.value, 'Query: {text}');

  // The embedding form: editing the URL saves it and keeps the query template (nothing is reset).
  page = await admin.browser.get('/settings/models');
  values = formData(page, 'form#embedding');
  await admin.browser.post('/settings/models', { ...values, base_url: 'https://embed-edited.example.test/v1', action: 'save' }, values.csrf!);
  view = await describeModels(t.systemDb, base);
  assert.equal(view.embedding.baseUrl.value, 'https://embed-edited.example.test/v1');
  assert.equal(view.embedding.queryTemplate.value, 'Query: {text}');
  assert.equal(view.chat.model.value, 'chat-edited');
});
