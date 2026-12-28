// The part of a reviewed site that lets signed-in people review it.
//
// It answers under `/_pinshift/` on the site's own address: it hands out the overlay, passes the overlay's calls on to the
// service with its own key, and says who the reviewer is. The browser never talks to the service and never holds a key.
// Who counts as signed in is up to `login`: Cloudflare Access (see access.ts) or the site's own login.
//
// It is written against the standard Request and Response, so it runs in a Worker, in Node and in every framework that
// speaks them.

import { GATEWAY_HEADERS, GATEWAY_PATH, ROUTES } from '../shared/api.ts';

export { accessLogin } from './access.ts';
export type { AccessOptions } from './access.ts';

export interface Reviewer {
  /** Written on the notes, for example an email address. */
  name: string;
}

export interface GatewayOptions {
  /** A gateway token: `pinshift token create --kind gateway --name <site> --site <site>`. A secret, server side only. */
  token: string;
  /** The pinshift site (id or name) a host name belongs to, null when it is not reviewed. A plain string serves every host. */
  site: string | ((host: string) => string | null);
  /** Who is behind this request, null when nobody is signed in or they may not review. */
  login: (request: Request) => Promise<Reviewer | null> | Reviewer | null;
  /** The address of the service, or a function that sends one request to it (a private binding). */
  service: string | ((path: string, init: RequestInit) => Promise<Response>);
}

export interface Gateway {
  /** The answer to a request under `/_pinshift`, null for every other address. */
  handle(request: Request): Promise<Response | null>;
  /** The script tag for a page, null when this visitor is not a signed-in reviewer. Never throws. */
  tag(request: Request): Promise<string | null>;
}

const READ = new Set(['GET', 'HEAD']);
/** What the overlay calls, from the one table of routes. Agent and admin routes never pass. */
const OPEN = Object.values(ROUTES)
  .filter((route) => route.who === 'reviewer')
  .map((route) => ({ method: route.method as string, pattern: new RegExp(`^${route.path.replace(/:[a-z]+/g, '[^/]+')}$`) }));
const FILE = /^\/files\/[0-9a-f]{32}$/;
const PASS_UP = ['content-type', 'accept', 'last-event-id', 'if-none-match'];
const PASS_DOWN = ['content-type', 'etag', 'content-disposition', 'content-security-policy', 'x-accel-buffering'];

function plain(status: number, message: string): Response {
  return new Response(message, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

function refuse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

/** The page to go back to: on this site, and not the gateway itself. */
function pageOf(url: URL): string {
  try {
    const page = new URL(url.searchParams.get('to') ?? '/', url.origin);
    if (page.protocol === url.protocol && page.host === url.host && page.pathname !== GATEWAY_PATH && !page.pathname.startsWith(`${GATEWAY_PATH}/`)) {
      const rest = page.hash.slice(1);
      return `${page.origin}${page.pathname}${page.search}#${rest ? `${rest}&` : ''}pinshift=show`;
    }
  } catch {
    // Not an address: the front page.
  }
  return `${url.origin}/#pinshift=show`;
}

export function createGateway(options: GatewayOptions): Gateway {
  const { service } = options;
  const base = typeof service === 'string' && service.endsWith('/') ? service.slice(0, -1) : service;
  const send = typeof base === 'string' ? (path: string, init: RequestInit) => fetch(base + path, init) : base;
  const siteOf = (host: string): string | null => (typeof options.site === 'string' ? options.site : options.site(host));

  const forward = async (request: Request, url: URL, path: string, site: string, reviewer: Reviewer): Promise<Response> => {
    // A fresh set of headers: the visitor's cookies and login never leave the site.
    const headers = new Headers();
    for (const name of PASS_UP) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set('authorization', `Bearer ${options.token}`);
    headers.set(GATEWAY_HEADERS.site, site);
    headers.set(GATEWAY_HEADERS.origin, url.origin);
    headers.set(GATEWAY_HEADERS.reviewer, encodeURIComponent(reviewer.name));
    const init: RequestInit & { duplex?: 'half' } = { method: request.method, headers, redirect: 'manual', signal: request.signal };
    if (!READ.has(request.method) && request.body) {
      init.body = request.body;
      init.duplex = 'half';
    }
    let answer: Response;
    try {
      answer = await send(path + url.search, init);
    } catch {
      return refuse(502, 'internal', 'pinshift is not reachable from this site right now. Try again in a moment.');
    }
    // A picture never changes, but a failed answer for one must not be kept.
    const keep = path.startsWith('/files/') && answer.status === 200 ? 'private, max-age=31536000, immutable' : path === '/pinshift.js' ? 'private, no-cache' : 'no-store';
    const down = new Headers({ 'cache-control': keep, 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
    for (const name of PASS_DOWN) {
      const value = answer.headers.get(name);
      if (value) down.set(name, value);
    }
    // The service refusing the gateway's own key is not the reviewer's login having ended.
    if (answer.status === 401) return refuse(502, 'internal', 'pinshift does not accept the key of this site. Make a new gateway token and store it again.');
    return new Response(answer.body, { status: answer.status, headers: down });
  };

  const known = async (request: Request, url: URL): Promise<{ site: string; reviewer: Reviewer } | null> => {
    const site = siteOf(url.hostname);
    if (!site) return null;
    const reviewer = await options.login(request);
    return reviewer?.name ? { site, reviewer } : null;
  };

  const tagOf = (site: string): string => `<script src="${GATEWAY_PATH}/pinshift.js" data-site="${site.replace(/[^A-Za-z0-9._-]/g, '')}" async></script>`;

  return {
    async tag(request) {
      try {
        const who = await known(request, new URL(request.url));
        return who ? tagOf(who.site) : null;
      } catch {
        return null;
      }
    },

    async handle(request) {
      const url = new URL(request.url);
      if (url.pathname !== GATEWAY_PATH && !url.pathname.startsWith(`${GATEWAY_PATH}/`)) return null;
      const path = url.pathname.slice(GATEWAY_PATH.length) || '/';
      const read = READ.has(request.method);
      let who: Awaited<ReturnType<typeof known>>;
      try {
        who = await known(request, url);
      } catch {
        return path === '/page' ? new Response(null, { status: 204 }) : plain(503, 'The sign-in could not be checked right now. Try again in a moment.');
      }

      // For a site that asks from its own code: the tag to put on this visitor's page, or nothing.
      if (path === '/page') return who ? new Response(tagOf(who.site), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }) : new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
      if (!who) return path === '/' ? plain(403, 'You are not signed in as a reviewer of this site.') : refuse(401, 'unauthorized', 'Your sign-in on this site ended. Sign in again.');
      // The browser may hold copies of the pages from before the sign-in, without the overlay: they are dropped here.
      if (path === '/') return read ? new Response(null, { status: 302, headers: { location: pageOf(url), 'cache-control': 'no-store', 'clear-site-data': '"cache"' } }) : plain(405, 'Open this address in a browser.');

      // Only the site's own pages may change anything. A browser names the calling page on every such request.
      if (!read && request.headers.get('origin') !== url.origin) return refuse(403, 'forbidden', 'This call did not come from a page of this site.');
      const passes = read && (path === '/pinshift.js' || FILE.test(path)) ? true : OPEN.some((route) => route.method === request.method && route.pattern.test(path));
      if (!passes) return refuse(404, 'not_found', `There is nothing at ${request.method} ${url.pathname}.`);
      return forward(request, url, path, who.site, who.reviewer);
    },
  };
}
