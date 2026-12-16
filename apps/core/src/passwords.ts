import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const PASSWORD_PARAMETERS = { logN: 17, r: 8, p: 1 };
export function normalizeEmail(email: string): string { return email.trim().toLowerCase(); }

export function passwordError(password: string, email: string): string | null {
  const normalized = password.normalize('NFKC');
  const length = [...normalized].length;
  if (length < 12 || length > 256) return 'Use between 12 and 256 characters.';
  if (normalizeEmail(normalized) === normalizeEmail(email.normalize('NFKC'))) {
    return 'Choose a password different from your email address.';
  }
  return null;
}

function derive(password: string, salt: Buffer, logN: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 64,
      { N: 2 ** logN, r, p, maxmem: 256 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const { logN, r, p } = PASSWORD_PARAMETERS;
  const key = await derive(password, salt, logN, r, p);
  return `scrypt$${logN}$${r}$${p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  const [algorithm, n, r, p, salt, key] = parts;
  // Bound stored parameters too: malformed hashes must not exhaust memory/CPU.
  if (parts.length !== 6 || algorithm !== 'scrypt' || !/^\d+$/.test(n ?? '') ||
      Number(n) < 10 || Number(n) > 17 || r !== '8' || p !== '1' ||
      !/^[a-f0-9]{32}$/.test(salt ?? '') || !/^[a-f0-9]{128}$/.test(key ?? '')) return false;
  const actual = await derive(password, Buffer.from(salt!, 'hex'), Number(n), 8, 1);
  return timingSafeEqual(actual, Buffer.from(key!, 'hex'));
}

export function needsRehash(encoded: string): boolean {
  return !encoded.startsWith('scrypt$17$8$1$');
}

// A real, fixed-shape scrypt verification even for an unknown account. It need
// not match a real password: deriving the candidate costs exactly one verify.
export const DUMMY_HASH = `scrypt$17$8$1$${'00'.repeat(16)}$${'00'.repeat(64)}`;
