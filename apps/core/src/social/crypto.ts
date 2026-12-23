import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export type Network = 'bluesky' | 'mastodon';
export interface SecretContext { workspaceId: string; network: Network | 'imap' | 'model-chat' | 'model-embedding' | 'smtp'; id: string }
export function generateSecretsKey(): string { return randomBytes(32).toString('base64'); }
export function secretsKey(value = process.env.LF_SECRETS_KEY): Buffer {
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('Set LF_SECRETS_KEY to connect accounts');
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw new Error('Set LF_SECRETS_KEY to connect accounts');
  return key;
}
export function secretsAvailable(): boolean { try { secretsKey(); return true; } catch { return false; } }
// The label keeps the old prefix on purpose: it is bound into every stored
// ciphertext, so changing it would make saved credentials unreadable.
function aad(context: SecretContext): Buffer {
  return Buffer.from(JSON.stringify(['gf-source-credential-v1', context.workspaceId, context.network, context.id]));
}
export function encryptSecret(plain: string, context: SecretContext, key = secretsKey()): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(context));
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64'), ciphertext.toString('base64'), cipher.getAuthTag().toString('base64')].join(':');
}
export function decryptSecret(value: string, context: SecretContext, key = secretsKey()): string {
  try {
    const parts = value.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error();
    const nonce = Buffer.from(parts[1]!, 'base64'), tag = Buffer.from(parts[3]!, 'base64');
    if (nonce.length !== 12 || tag.length !== 16) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad(context)); decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(parts[2]!, 'base64')), decipher.final()]).toString('utf8');
  } catch { throw new Error('Account credentials could not be unlocked'); }
}
