import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptSecret, decryptSecret, generateSecretsKey, secretsKey } from '../src/social/crypto.ts';

test('credential encryption binds ciphertext to its row, network and workspace', () => {
  const key = secretsKey(generateSecretsKey());
  const context = { workspaceId: 'workspace-a', network: 'bluesky' as const, id: 'credential-a' };
  const value = encryptSecret('invented-test-secret', context, key);
  assert.equal(decryptSecret(value, context, key), 'invented-test-secret');
  assert.notEqual(value, encryptSecret('invented-test-secret', context, key));
  for (const index of [1,2,3]) {
    const parts = value.split(':'); const bytes = Buffer.from(parts[index]!, 'base64'); bytes[0] = bytes[0]! ^ 1;
    parts[index] = bytes.toString('base64');
    assert.throws(() => decryptSecret(parts.join(':'), context, key));
  }
  for (const change of [{workspaceId:'workspace-b'},{id:'credential-b'},{network:'mastodon' as const}])
    assert.throws(() => decryptSecret(value, {...context,...change}, key));
  assert.throws(() => decryptSecret(value, context, secretsKey(generateSecretsKey())));
  assert.throws(() => secretsKey(''));
  assert.throws(() => secretsKey('invalid'));
});
test('malformed credential formats fail with the generic error',()=> {
  const key=secretsKey(generateSecretsKey());
  const context={workspaceId:'workspace-a',network:'mastodon' as const,id:'credential-a'};
  const [, nonce, ciphertext, tag]=encryptSecret('invented-test-secret',context,key).split(':') as [string,string,string,string];
  const b64=(n:number)=>Buffer.alloc(n,1).toString('base64');
  for(const value of ['',`v1:${nonce}:${ciphertext}`,`v1:${nonce}:${ciphertext}:${tag}:extra`,`v2:${nonce}:${ciphertext}:${tag}`,
    `v1:!!!!:${ciphertext}:${tag}`,`v1:${nonce}:%%%%:${tag}`,`v1:${nonce}:${ciphertext}:****`,
    `v1:${b64(11)}:${ciphertext}:${tag}`,`v1:${b64(13)}:${ciphertext}:${tag}`,`v1:${nonce}:${ciphertext}:${b64(15)}`,`v1:${nonce}:${ciphertext}:${b64(12)}`])
    assert.throws(()=>decryptSecret(value,context,key),{message:'Account credentials could not be unlocked'},value);
});
