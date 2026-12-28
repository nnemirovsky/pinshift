// Small helpers the adapters share: reading a secret from a file, and keeping secrets and
// control characters out of every sentence that leaves an adapter.

import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type SecretRead = { ok: true; value: string } | { ok: false; reason: string };

/** `~/x` to an absolute path. Anything else is returned as it is. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * Reads a one-line secret from a file that only its owner can read.
 * The reason never holds the file's content.
 */
export async function readSecretFile(path: string): Promise<SecretRead> {
  const file = expandHome(path);
  let mode: number;
  try {
    const info = await stat(file);
    if (!info.isFile()) return { ok: false, reason: `${path} is not a file.` };
    mode = info.mode;
  } catch {
    return { ok: false, reason: `The token file ${path} does not exist or cannot be read.` };
  }
  // Windows has no group and world bits to check.
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
    return { ok: false, reason: `The token file ${path} is readable by others. Run: chmod 600 ${path}` };
  }
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return { ok: false, reason: `The token file ${path} cannot be read.` };
  }
  const value = text.trim();
  if (!value) return { ok: false, reason: `The token file ${path} is empty.` };
  if (/[\r\n\0]/.test(value)) return { ok: false, reason: `The token file ${path} must hold the token on one line and nothing else.` };
  return { ok: true, value };
}

/**
 * Text that came from outside (a server's error, a command's stderr), made safe to show:
 * every secret replaced, control characters removed, one line, cut to `max`.
 */
export function safeText(text: unknown, secrets: readonly string[], max = 200): string {
  let out = typeof text === 'string' ? text : String(text ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[token]');
    // A server may quote the value back as JSON or as a URL component.
    for (const form of [JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]) {
      if (form !== secret) out = out.split(form).join('[token]');
    }
  }
  // eslint-disable-next-line no-control-regex
  out = out.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 1).trimEnd()}…` : out;
}

/** Whether a host is this machine. Plain HTTP is accepted only for these. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
