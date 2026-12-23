import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  buildFeedbackUrl,
  createLinkToken,
  reissueFeedbackUrl,
  verifyLinkToken,
  type LinkPayload,
} from '../src/links.ts';

const SECRET = 'test-secret';

function payload(overrides: Partial<LinkPayload> = {}): LinkPayload {
  return {
    workspace: '11111111-1111-1111-1111-111111111111',
    user: '22222222-2222-2222-2222-222222222222',
    action: 'like_story',
    target: '33333333-3333-3333-3333-333333333333',
    edition: '2026-12-09',
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  };
}

test('a link token round-trips through sign and verify', () => {
  const token = createLinkToken(SECRET, payload());
  assert.deepEqual(verifyLinkToken(SECRET, token), payload());
});

test('a tampered token is rejected', () => {
  const token = createLinkToken(SECRET, payload());
  const flipped = token.endsWith('a') ? token.slice(0, -1) + 'b' : token.slice(0, -1) + 'a';
  assert.equal(verifyLinkToken(SECRET, flipped), null);
});

test('a token signed with a different secret is rejected', () => {
  const token = createLinkToken('other-secret', payload());
  assert.equal(verifyLinkToken(SECRET, token), null);
});

test('an expired token is rejected', () => {
  const token = createLinkToken(SECRET, payload({ exp: Math.floor(Date.now() / 1000) - 1 }));
  assert.equal(verifyLinkToken(SECRET, token), null);
});

test('a token with an unknown action is rejected', () => {
  const token = createLinkToken(SECRET, { ...payload(), action: 'like_everything' } as unknown as LinkPayload);
  assert.equal(verifyLinkToken(SECRET, token), null);
});

test('a token that is not two dot-separated parts is rejected', () => {
  assert.equal(verifyLinkToken(SECRET, 'garbage'), null);
  assert.equal(verifyLinkToken(SECRET, 'a.b.c'), null);
});

test('buildFeedbackUrl joins the base URL and compact token path', () => {
  const url = buildFeedbackUrl('http://127.0.0.1:47801/', SECRET, payload());
  assert.match(url, /^http:\/\/127\.0\.0\.1:47801\/f\/[A-Za-z0-9_-]+$/);
  const token = url.split('/f/')[1]!;
  assert.ok(token.length < 160, `compact token is short (${token.length})`);
  assert.equal(token.includes('.'), false);
});

function legacyToken(secret: string, value: LinkPayload): string {
  const part = Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(part).digest('base64url');
  return `${part}.${sig}`;
}

test('old legacy tokens are still accepted and new compact tokens round-trip', () => {
  const value = payload();
  const old = legacyToken(SECRET, value);
  assert.deepEqual(verifyLinkToken(SECRET, old), value);
  const compact = createLinkToken(SECRET, { ...value, origin: 'left_out' });
  assert.deepEqual(verifyLinkToken(SECRET, compact), { ...value, origin: 'left_out' });
  const theme = payload({ action: 'like_theme', target: 'post-quantum crypto' });
  assert.deepEqual(verifyLinkToken(SECRET, createLinkToken(SECRET, theme)), theme);
  assert.equal(verifyLinkToken(SECRET, legacyToken('other-secret', value)), null);
  assert.equal(verifyLinkToken(SECRET, legacyToken(SECRET, { ...value, exp: 1 })), null);
});

test('a tampered compact token is rejected', () => {
  const token = createLinkToken(SECRET, payload());
  const flipped = token.endsWith('A') ? token.slice(0, -1) + 'B' : token.slice(0, -1) + 'A';
  assert.equal(verifyLinkToken(SECRET, flipped), null);
  const expired = createLinkToken(SECRET, payload({ exp: Math.floor(Date.now() / 1000) - 1 }));
  assert.equal(verifyLinkToken(SECRET, expired), null);
});

test('noncanonical signature encodings are rejected even when decoded bytes match', () => {
  const token = legacyToken(SECRET, payload({exp:2000000000}));
  const [part,sig] = token.split('.');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const index = alphabet.indexOf(sig!.at(-1)!);
  const alias = sig!.slice(0,-1) + alphabet[index+1];
  assert.deepEqual(Buffer.from(alias,'base64url'), Buffer.from(sig!,'base64url'));
  assert.equal(verifyLinkToken(SECRET,`${part}.${alias}`),null);
  const compact = createLinkToken(SECRET, payload({exp:2000000000}));
  const raw = Buffer.from(compact, 'base64url');
  const canonical = raw.toString('base64url');
  assert.deepEqual(verifyLinkToken(SECRET, canonical), payload({exp:2000000000}));
});

test('authenticated but malformed compact bodies are rejected (version, reserved bits, target length)', () => {
  const goodToken = createLinkToken(SECRET, payload());
  assert.equal(goodToken.includes('.'), false);
  const rawBytes = Buffer.from(goodToken, 'base64url');
  const raw = rawBytes.subarray(0, rawBytes.length - 32);
  const seal = (data: Buffer) => Buffer.concat([data, createHmac('sha256', SECRET).update(data).digest()]).toString('base64url');
  const mutate = (fn: (b: Buffer) => Buffer) => seal(fn(Buffer.from(raw)));
  assert.deepEqual(verifyLinkToken(SECRET, seal(raw)), payload(), 'control');
  assert.equal(verifyLinkToken(SECRET, mutate(b => { b[0] = 2; return b; })), null, 'version 2');
  assert.equal(verifyLinkToken(SECRET, mutate(b => { b[0] = 0; return b; })), null, 'version 0');
  assert.equal(verifyLinkToken(SECRET, mutate(b => { b[33] = b[33]! | 0x08; return b; })), null, 'reserved bit');
  assert.equal(verifyLinkToken(SECRET, mutate(b => { b[33] = (b[33]! & ~7) | 7; return b; })), null, 'action 7');
  assert.equal(verifyLinkToken(SECRET, mutate(b => b.subarray(0, b.length - 1))), null, 'uuid target one byte short');
  assert.equal(verifyLinkToken(SECRET, mutate(b => Buffer.concat([b, Buffer.from([0])]))), null, 'uuid target one byte long');

  const stringToken = createLinkToken(SECRET, payload({ action: 'like_theme', target: 'abc' }));
  const stringRaw = Buffer.from(stringToken, 'base64url');
  const stringBody = stringRaw.subarray(0, stringRaw.length - 32);
  assert.deepEqual(verifyLinkToken(SECRET, seal(stringBody)), payload({ action: 'like_theme', target: 'abc' }), 'string control');
  const off = 1 + 16 + 16 + 1 + 2 + 4;
  const shortLen = Buffer.from(stringBody); shortLen.writeUInt16BE(2, off);
  assert.equal(verifyLinkToken(SECRET, seal(shortLen)), null, 'declared length too short');
  const longLen = Buffer.from(stringBody); longLen.writeUInt16BE(4, off);
  assert.equal(verifyLinkToken(SECRET, seal(longLen)), null, 'declared length too long');
  const zeroLen = Buffer.concat([stringBody.subarray(0, off), Buffer.from([0, 0])]);
  assert.equal(verifyLinkToken(SECRET, seal(zeroLen)), null, 'zero length target');
  assert.equal(verifyLinkToken(SECRET, seal(Buffer.concat([stringBody, Buffer.from([1])]))), null, 'trailing byte');
  const uuidFlagOnString = Buffer.from(stringBody); uuidFlagOnString[33] = uuidFlagOnString[33]! | 0x40;
  assert.equal(verifyLinkToken(SECRET, seal(uuidFlagOnString)), null, 'UUID flag on a string target');
  const expired = Buffer.from(raw); expired.writeUInt32BE(Math.floor(Date.now() / 1000) - 5, 1 + 16 + 16 + 1 + 2);
  assert.equal(verifyLinkToken(SECRET, seal(expired)), null, 'expired with valid MAC');
  assert.equal(verifyLinkToken(SECRET, seal(Buffer.from([1]))), null, 'one-byte body');
  assert.equal(verifyLinkToken(SECRET, seal(Buffer.alloc(0))), null, 'empty body');
});

test('reissueFeedbackUrl re-signs for the recipient and returns null for an unverifiable /f/ link', () => {
  const base = 'https://forest.example.test';
  const owner = `${base}/f/${createLinkToken(SECRET, payload())}`;
  const member = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const out = reissueFeedbackUrl(SECRET, base, owner, member);
  assert.ok(out);
  const token = out.split('/f/')[1]!;
  assert.deepEqual(verifyLinkToken(SECRET, token), { ...payload(), user: member });
  // A link signed with another secret or expired is omitted, not passed through.
  const foreign = `${base}/f/${createLinkToken('another-secret', payload())}`;
  assert.equal(reissueFeedbackUrl(SECRET, base, foreign, member), null);
  const expired = `${base}/f/${createLinkToken(SECRET, payload({ exp: 5 }))}`;
  assert.equal(reissueFeedbackUrl(SECRET, base, expired, member), null);
  assert.equal(reissueFeedbackUrl(SECRET, base, 'https://x.example/page', member), 'https://x.example/page');
});
