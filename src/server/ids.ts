// Ids and token secrets. Everything random comes from node:crypto.

import { createHash, randomBytes } from 'node:crypto';

import { TOKEN_PREFIX } from '../shared/api.ts';
import type { TokenKind } from '../shared/types.ts';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** A short id such as `n_k3x9p2mq4t`: easy to read aloud, no look-alike characters. */
export function shortId(prefix: string, length = 10): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[(bytes[i] as number) % ALPHABET.length];
  return `${prefix}_${out}`;
}

/** The id of a stored file: 128 random bits. Knowing it is the access check. */
export function fileId(): string {
  return randomBytes(16).toString('hex');
}

export function newTokenSecret(kind: TokenKind): string {
  return TOKEN_PREFIX[kind] + randomBytes(32).toString('base64url');
}

export function hashToken(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function now(): string {
  return new Date().toISOString();
}
