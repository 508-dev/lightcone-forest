import { createHash } from 'node:crypto';

/** Hash of the input plus the prompt version. Recomputed when either changes. */
export function inputHash(promptVersion: string, input: string): string {
  return createHash('sha256').update(`${promptVersion}\n${input}`, 'utf8').digest('hex');
}
