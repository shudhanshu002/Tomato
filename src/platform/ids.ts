import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** Readable in logs ("ord_...") and not guessable: 100 random bits. */
export function newId(prefix: string): string {
  let out = '';
  for (const byte of randomBytes(20)) out += ALPHABET[byte & 31];
  return `${prefix}_${out}`;
}
