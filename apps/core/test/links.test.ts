import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFeedbackUrl,
  createLinkToken,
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

test('buildFeedbackUrl joins the base URL and token path', () => {
  const url = buildFeedbackUrl('http://127.0.0.1:47801/', SECRET, payload());
  assert.match(url, /^http:\/\/127\.0\.0\.1:47801\/f\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
});

test('noncanonical signature encodings are rejected even when decoded bytes match', () => {
  const token = createLinkToken(SECRET, payload({exp:2000000000}));
  const [part,sig] = token.split('.');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const index = alphabet.indexOf(sig!.at(-1)!);
  const alias = sig!.slice(0,-1) + alphabet[index+1];
  assert.deepEqual(Buffer.from(alias,'base64url'), Buffer.from(sig!,'base64url'));
  assert.equal(verifyLinkToken(SECRET,`${part}.${alias}`),null);
});
