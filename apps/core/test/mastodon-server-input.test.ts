import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mastodonServerUrl, mastodonConnectError, mastodonTokenRefused, SocialError } from '../src/social/http.ts';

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
  assert.equal(mastodonConnectError(new SocialError(401)), "That server didn't accept the access token. Copy “Your access token”, not the client key or client secret.");
  assert.equal(mastodonConnectError(new SocialError(403)), "That token can't read your account. Create the application again with read:statuses, read:lists, and read:accounts ticked, and copy its access token.");
  assert.equal(mastodonConnectError(new Error('private details')), "We couldn't reach that server.");
});

test('Mastodon server input leaves IP literals to the fetch guard, and never takes credentials for a handle', () => {
  // The normaliser does not decide which addresses are public; fetchGuardedRaw does, on the real request.
  assert.equal(mastodonServerUrl('10.0.0.5'), 'https://10.0.0.5');
  assert.equal(mastodonServerUrl('https://[::1]'), 'https://[::1]');
  for (const input of ['alice:secret@social.example.test', 'https://alice@social.example.test', 'alice@social.example.test/@alice', 'https://social.example.test:99999']) {
    assert.throws(() => mastodonServerUrl(input), { message: new SocialError().message }, input);
  }
});

test('only a 401 or 403 from the server counts as a refused token', () => {
  assert.equal(mastodonTokenRefused(new SocialError(401)), true);
  assert.equal(mastodonTokenRefused(new SocialError(403)), true);
  for (const error of [new SocialError(), new SocialError(404), new SocialError(500), new Error('401'), undefined]) assert.equal(mastodonTokenRefused(error), false);
  let invalid: unknown;
  try { mastodonServerUrl(''); } catch (error) { invalid = error; }
  assert.equal(mastodonTokenRefused(invalid), false);
});
