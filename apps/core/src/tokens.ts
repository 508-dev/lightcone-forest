import { randomBytes, createHash } from 'node:crypto';

/** Generate a client token: `lf_` + 32 random bytes, base64url-encoded. */
export function generateToken(): string {
  return 'lf_' + randomBytes(32).toString('base64url');
}

/** SHA-256 of the full token string, hex-encoded. Only this is ever stored. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
