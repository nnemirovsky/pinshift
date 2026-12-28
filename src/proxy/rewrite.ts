// The pure half of the proxy: what it changes in a response on the way through.
// No sockets here, so every rule can be tested with strings.

import { randomBytes } from 'node:crypto';

/** Marks the tag as ours, so a page that already carries it is left alone. */
export const SCRIPT_MARK = 'data-pinshift-proxy';

/** Directives the overlay needs an entry in: the script itself, its API calls and event stream, screenshot thumbnails. */
const NEEDED = ['script-src', 'script-src-elem', 'connect-src', 'img-src'] as const;

/** Cookie name prefixes a browser only accepts over HTTPS, and what they are renamed to on a plain HTTP proxy. */
const SECURE_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['__Secure-', '__ps_Secure-'],
  ['__Host-', '__ps_Host-'],
];

export function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function scriptTag(serviceUrl: string, site: string, nonce: string | null): string {
  const src = `${serviceUrl.replace(/\/+$/, '')}/pinshift.js`;
  return `<script src="${escapeAttr(src)}" data-site="${escapeAttr(site)}" ${SCRIPT_MARK}${nonce ? ` nonce="${escapeAttr(nonce)}"` : ''} async></script>`;
}

export interface CspResult {
  /** The policy to send instead. */
  policy: string;
  /** The nonce the injected tag must carry, when the policy works by nonce. */
  nonce: string | null;
}

interface Directive {
  name: string;
  sources: string[];
}

function parsePolicy(policy: string): Directive[] {
  const out: Directive[] = [];
  for (const part of policy.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const name = tokens.shift();
    if (name) out.push({ name: name.toLowerCase(), sources: tokens });
  }
  return out;
}

function allows(sources: readonly string[], origin: string): boolean {
  const lower = sources.map((s) => s.toLowerCase());
  if (lower.includes('*')) return true;
  if (lower.includes(origin.toLowerCase())) return true;
  const scheme = `${new URL(origin).protocol}`;
  return lower.includes(scheme);
}

function nonceOf(sources: readonly string[]): string | null {
  for (const source of sources) {
    const match = /^'nonce-([A-Za-z0-9+/_=-]+)'$/.exec(source);
    if (match?.[1]) return match[1];
  }
  return null;
}

/**
 * One policy (one header value, or one comma-separated member of it) with the service origin allowed.
 * Nothing is dropped: sources are only added. A directive that was absent is added only when
 * `default-src` would otherwise decide for it.
 */
export function extendPolicy(policy: string, serviceOrigin: string, makeNonce: () => string = () => randomBytes(16).toString('base64')): CspResult {
  const directives = parsePolicy(policy);
  if (!directives.length) return { policy, nonce: null };
  const find = (name: string) => directives.find((d) => d.name === name);
  const fallback = find('default-src');

  for (const name of NEEDED) {
    let directive = find(name);
    if (!directive) {
      // script-src-elem falls back to script-src, which is handled on its own turn.
      if (name === 'script-src-elem') continue;
      if (!fallback) continue;
      directive = { name, sources: [...fallback.sources] };
      directives.push(directive);
    }
    if (allows(directive.sources, serviceOrigin)) continue;
    // 'none' must stand alone, so it gives way to the first real source.
    directive.sources = directive.sources.filter((s) => s.toLowerCase() !== "'none'");
    directive.sources.push(serviceOrigin);
  }

  // Which directive governs a <script src> element, and whether a host entry is enough for it.
  const scripts = find('script-src-elem') ?? find('script-src') ?? null;
  let nonce: string | null = scripts ? nonceOf(scripts.sources) : null;
  if (scripts && !nonce && scripts.sources.some((s) => s.toLowerCase() === "'strict-dynamic'")) {
    // With 'strict-dynamic' host entries are ignored, and this policy trusts by hash, which an
    // external script cannot meet. A nonce of our own is the one thing that lets the tag run,
    // and such a policy already ignores 'unsafe-inline', so adding one changes nothing else.
    nonce = makeNonce();
    for (const name of ['script-src', 'script-src-elem']) find(name)?.sources.push(`'nonce-${nonce}'`);
  }

  return { policy: directives.map((d) => [d.name, ...d.sources].join(' ')).join('; '), nonce };
}

/**
 * A whole header value, which may hold several policies separated by commas. Every policy has to
 * allow the tag, and they can disagree on the nonce, in which case the first one found is used
 * (two policies with different nonces cannot both be met by one tag).
 */
export function extendCspHeader(value: string, serviceOrigin: string, makeNonce?: () => string): CspResult {
  let nonce: string | null = null;
  const policies = value.split(',').map((policy) => {
    const result = extendPolicy(policy.trim(), serviceOrigin, nonce ? () => nonce as string : makeNonce);
    nonce = nonce ?? result.nonce;
    return result.policy;
  });
  return { policy: policies.filter(Boolean).join(', '), nonce };
}

/** The same for policies written into the page as `<meta http-equiv="Content-Security-Policy">`. */
export function extendMetaCsp(html: string, serviceOrigin: string, nonce: string | null): { html: string; nonce: string | null } {
  let found = nonce;
  const out = html.replace(/<meta\b[^>]*>/gi, (tag) => {
    if (!/http-equiv\s*=\s*["']?content-security-policy["']?/i.test(tag)) return tag;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (!content) return tag;
    const quote = content[1] !== undefined ? '"' : "'";
    const raw = (content[1] ?? content[2] ?? '').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
    const result = extendCspHeader(raw, serviceOrigin, found ? () => found as string : undefined);
    found = found ?? result.nonce;
    const encoded = quote === '"' ? result.policy.replace(/&/g, '&amp;').replace(/"/g, '&quot;') : result.policy.replace(/&/g, '&amp;').replace(/'/g, '&#39;');
    return tag.replace(content[0], `content=${quote}${encoded}${quote}`);
  });
  return { html: out, nonce: found };
}

/**
 * Puts the tag in front of the last `</body>`, or at the end when there is none.
 * Works on bytes read as latin1, which keeps every byte of a UTF-8 page where it was.
 */
export function injectTag(html: string, tag: string): string {
  if (html.includes(SCRIPT_MARK)) return html;
  const at = html.toLowerCase().lastIndexOf('</body');
  if (at === -1) return html + tag;
  return html.slice(0, at) + tag + html.slice(at);
}

/** A redirect or link that points at the site, turned to point at the proxy. Anything else is left as it is. */
export function rewriteUrl(value: string, targetOrigin: string, proxyOrigin: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  const target = new URL(targetOrigin);
  // The site may redirect between http and https on its own host: both belong behind the proxy.
  if (url.host !== target.host || (url.protocol !== 'http:' && url.protocol !== 'https:')) return value;
  return proxyOrigin + url.pathname + url.search + url.hash;
}

/** An origin header value (`Access-Control-Allow-Origin`) that names the site, turned into the proxy's origin. */
export function rewriteOrigin(value: string, targetOrigin: string, proxyOrigin: string): string {
  const host = new URL(targetOrigin).host;
  const given = value.trim().toLowerCase();
  return given === `http://${host}` || given === `https://${host}` ? proxyOrigin : value;
}

/**
 * A Set-Cookie value made to stick on the proxy's host: Domain goes (the cookie becomes host-only),
 * and on a plain HTTP proxy Secure goes too, SameSite=None becomes Lax (None needs Secure), and the
 * `__Secure-` and `__Host-` prefixes are renamed, because a browser refuses them without HTTPS.
 */
export function rewriteSetCookie(value: string, proxyIsHttps: boolean): string {
  const parts = value.split(';').map((p) => p.trim());
  let pair = parts.shift() ?? '';
  if (!proxyIsHttps) {
    for (const [from, to] of SECURE_PREFIXES) {
      if (pair.startsWith(from)) pair = to + pair.slice(from.length);
    }
  }
  const attrs: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const name = (part.split('=')[0] ?? '').trim().toLowerCase();
    if (name === 'domain') continue;
    if (!proxyIsHttps && name === 'secure') continue;
    if (!proxyIsHttps && name === 'partitioned') continue;
    if (!proxyIsHttps && name === 'samesite' && /=\s*none\s*$/i.test(part)) {
      attrs.push('SameSite=Lax');
      continue;
    }
    attrs.push(part);
  }
  return [pair, ...attrs].join('; ');
}

/** The request's Cookie header with the renamed prefixes put back, so the site sees its own names. */
export function restoreCookieNames(header: string, proxyIsHttps: boolean): string {
  if (proxyIsHttps) return header;
  return header
    .split(';')
    .map((cookie) => {
      const trimmed = cookie.trim();
      for (const [from, to] of SECURE_PREFIXES) {
        if (trimmed.startsWith(to)) return from + trimmed.slice(to.length);
      }
      return trimmed;
    })
    .join('; ');
}

/** The `javascript:` source of the bookmarklet, before it is URL-encoded. */
export function bookmarkletSource(serviceUrl: string, site: string): string {
  const src = JSON.stringify(`${serviceUrl.replace(/\/+$/, '')}/pinshift.js`);
  const id = JSON.stringify(site);
  return (
    '(function(){var w=window,d=document;' +
    'if(w.pinshift&&w.pinshift.on){w.pinshift.on();return}' +
    'w.__pinshift_activate=true;' +
    `if(d.querySelector('script[${SCRIPT_MARK}],script[data-pinshift-bookmarklet]'))return;` +
    "var s=d.createElement('script');" +
    `s.src=${src};s.async=true;s.setAttribute('data-site',${id});s.setAttribute('data-pinshift-bookmarklet','');` +
    '(d.head||d.documentElement).appendChild(s)})();'
  );
}
