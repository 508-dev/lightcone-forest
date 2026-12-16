import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TOKEN_SCOPES, tokenScopesSchema } from '@lightcone-forest/schema';
import { generateToken, hashToken } from '../src/tokens.ts';

test('generateToken produces lf_ + 43 base64url chars and is unique', () => {
  const a = generateToken();
  const b = generateToken();
  assert.match(a, /^lf_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
});

test('hashToken is deterministic SHA-256 hex and never returns the token', () => {
  const token = 'gf_abc123';
  assert.equal(hashToken(token), hashToken(token));
  assert.match(hashToken(token), /^[0-9a-f]{64}$/);
  assert.notEqual(hashToken(token), token);
});

test('tokenScopesSchema accepts known scopes and rejects others', () => {
  assert.deepEqual(TOKEN_SCOPES, ['ingest', 'read', 'admin', 'feed']);
  assert.equal(tokenScopesSchema.safeParse(['ingest']).success, true);
  assert.equal(tokenScopesSchema.safeParse(['ingest', 'read', 'admin', 'feed']).success, true);
  assert.equal(tokenScopesSchema.safeParse(['nope']).success, false);
  assert.equal(tokenScopesSchema.safeParse([]).success, false);
  assert.equal(tokenScopesSchema.safeParse('ingest').success, false);
});
