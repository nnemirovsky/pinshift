// Cloudflare Access as the login: checks the signed token Access gives the browser.
//
// The Access application covers only `/_pinshift` on the site. With its "cookie path" setting off, the browser then sends
// the login cookie on every page of that host, which is how a page knows its visitor is a reviewer while everybody else
// never meets a sign-in.

import type { Reviewer } from './index.ts';

export interface AccessOptions {
  /** The team name, `acme` for `acme.cloudflareaccess.com`. */
  team: string;
  /** The application's audience tag (AUD). */
  aud: string;
  /** For tests. */
  fetch?: (url: string) => Promise<Response>;
}

type VerifyKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

interface Key {
  kid: string;
  key: VerifyKey;
}

const COOKIE = 'CF_Authorization';
const HEADER = 'cf-access-jwt-assertion';
const KEYS_MS = 3600_000;
/** A token signed with a key nobody knows yet makes us look again, but not on every request. */
const RETRY_MS = 60_000;
/** While Access does not hand out its keys, the ones we have stay good for this long. */
const STALE_MS = 24 * 3600_000;
/** A page of a reviewer waits for the keys, so not for long. */
const TIMEOUT_MS = 3000;
const SKEW_S = 30;

function bytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function part(text: string): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder().decode(bytes(text))) as unknown;
  if (typeof value !== 'object' || value === null) throw new Error('not an object');
  return value as Record<string, unknown>;
}

/** Every login token on the request. A host can carry the cookie of more than one Access application. */
function tokensOf(request: Request): string[] {
  const found: string[] = [];
  const header = request.headers.get(HEADER);
  if (header) found.push(header);
  for (const piece of (request.headers.get('cookie') ?? '').split(';')) {
    const at = piece.indexOf('=');
    if (at > 0 && piece.slice(0, at).trim() === COOKIE) found.push(piece.slice(at + 1).trim());
  }
  return found.slice(0, 5);
}

export function accessLogin(options: AccessOptions): (request: Request) => Promise<Reviewer | null> {
  const issuer = `https://${options.team}.cloudflareaccess.com`;
  const load = options.fetch ?? ((url: string) => fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }));
  if (!/^[a-z0-9-]+$/i.test(options.team) || !options.aud) throw new Error('Cloudflare Access needs the team name and the audience tag of the application.');
  let keys: { at: number; list: Key[] } | null = null;
  let failedAt = -Infinity;

  const fetchKeys = async (): Promise<Key[]> => {
    const answer = await load(`${issuer}/cdn-cgi/access/certs`);
    if (!answer.ok) throw new Error(`Access answered ${answer.status} for its keys.`);
    const body = (await answer.json()) as { keys?: Array<{ kid?: string; kty?: string; n?: string; e?: string }> };
    const list: Key[] = [];
    for (const jwk of body.keys ?? []) {
      if (jwk.kty !== 'RSA' || !jwk.kid) continue;
      list.push({ kid: jwk.kid, key: await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n ?? '', e: jwk.e ?? '' }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']) });
    }
    keys = { at: Date.now(), list };
    return list;
  };

  const keyFor = async (kid: string): Promise<VerifyKey | null> => {
    const age = keys ? Date.now() - keys.at : Infinity;
    const known = keys?.list.find((k) => k.kid === kid);
    if (known && age < KEYS_MS) return known.key;
    if (keys && !known && age < RETRY_MS) return null;
    const stale = known && age < STALE_MS ? known.key : null;
    if (stale && Date.now() - failedAt < RETRY_MS) return stale;
    try {
      return (await fetchKeys()).find((k) => k.kid === kid)?.key ?? null;
    } catch (error) {
      failedAt = Date.now();
      if (stale) return stale;
      throw error;
    }
  };

  const check = async (token: string): Promise<Reviewer | null> => {
    const pieces = token.split('.');
    if (pieces.length !== 3) return null;
    const [head, body, signature] = pieces as [string, string, string];
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    let signed: Uint8Array<ArrayBuffer>;
    try {
      header = part(head);
      claims = part(body);
      signed = bytes(signature);
    } catch {
      return null;
    }
    // The cheap checks first, so another application's cookie costs no key lookup.
    const now = Date.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
    if (claims.iss !== issuer || !aud.includes(options.aud)) return null;
    if (typeof claims.exp !== 'number' || claims.exp <= now) return null;
    if (typeof claims.nbf === 'number' && claims.nbf > now + SKEW_S) return null;
    // A person, not a service token: those carry no email.
    if (typeof claims.email !== 'string' || !claims.email) return null;
    const key = await keyFor(header.kid);
    if (!key || !(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signed, new TextEncoder().encode(`${head}.${body}`)))) return null;
    return { name: claims.email };
  };

  return async (request) => {
    for (const token of tokensOf(request)) {
      const reviewer = await check(token);
      if (reviewer) return reviewer;
    }
    return null;
  };
}
