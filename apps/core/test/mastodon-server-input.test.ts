import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mastodonServerUrl, mastodonConnectError, SocialError } from '../src/social/http.ts';

test('Mastodon server input accepts origins, handles, and profiles', () => {
  for (const input of ['social.example.test', 'https://social.example.test', 'https://social.example.test/', '@alice@social.example.test', 'alice@social.example.test', 'https://social.example.test/@alice']) {
    assert.equal(mastodonServerUrl(input), 'https://social.example.test');
  }
  assert.equal(mastodonServerUrl('http://localhost:47811'), 'http://localhost:47811');
});

test('Mastodon server input rejects unsafe or malformed addresses', () => {
  for (const input of ['', 'https://alice:secret@social.example.test', 'https://social.example.test/?token=x', 'https://social.example.test/#x', 'http://social.example.test', 'https://social.example.test/not-a-profile']) {
    assert.throws(() => mastodonServerUrl(input), { message: new SocialError().message });
  }
});

test('Mastodon connection errors are specific without exposing details', () => {
  let invalid: unknown;
  try { mastodonServerUrl(''); } catch (error) { invalid = error; }
  assert.equal(mastodonConnectError(invalid), "Enter your server's address, like mastodon.social.");
  for (const status of [401, 403]) assert.equal(mastodonConnectError(new SocialError(status)), "That server didn't accept the access token. Check you copied all of it.");
  assert.equal(mastodonConnectError(new Error('private details')), "We couldn't reach that server.");
});
