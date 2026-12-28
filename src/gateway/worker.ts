// The gateway as a Cloudflare Worker, built into one file: `pinshift gateway init` writes it with its settings.
//
// Two ways to use it. On a route in front of the site (`example.com/*`) it passes every request through and adds the
// overlay to the pages of signed-in reviewers, so the site itself does not change. Or without a route, behind a service
// binding of the site's own Worker, which sends it `/_pinshift` requests and asks `/_pinshift/page` for the tag.

import { accessLogin, createGateway } from './index.ts';
import type { Gateway } from './index.ts';

interface Env {
  /** Host name to pinshift site id. */
  PINSHIFT_SITES?: Record<string, string>;
  ACCESS_TEAM?: string;
  ACCESS_AUD?: string;
  /** The gateway token, a Worker secret. */
  PINSHIFT_TOKEN?: string;
  /** The private way to the service: a Workers VPC service on a Cloudflare Tunnel. */
  PINSHIFT_SERVICE?: { fetch(url: string, init?: RequestInit): Promise<Response> };
  /** Instead of PINSHIFT_SERVICE: an address of the service that this Worker can reach. */
  PINSHIFT_URL?: string;
}

interface Rewriter {
  onDocument(handlers: { end(end: { append(html: string, options: { html: boolean }): void }): void }): Rewriter;
  transform(response: Response): Response;
}
declare const HTMLRewriter: new () => Rewriter;

let made: { env: Env; gateway: Gateway | null } | null = null;

/** One gateway per running Worker, so the Access keys are fetched once. Null while a setting is missing. */
function gatewayOf(env: Env): Gateway | null {
  if (made?.env === env) return made.gateway;
  const { PINSHIFT_SITES: sites, ACCESS_TEAM: team, ACCESS_AUD: aud, PINSHIFT_TOKEN: token, PINSHIFT_SERVICE: binding, PINSHIFT_URL: url } = env;
  const service = binding ? (path: string, init: RequestInit) => binding.fetch(`http://pinshift.internal${path}`, init) : url;
  const ready = sites && team && aud && token && service;
  made = { env, gateway: ready ? createGateway({ token, service, login: accessLogin({ team, aud }), site: (host) => (Object.hasOwn(sites, host) ? (sites[host] ?? null) : null) }) : null };
  return made.gateway;
}

/** The page's own script policy may only let scripts with its nonce run. */
function withNonce(tag: string, policy: string | null): string {
  const rules = (policy ?? '').split(/[;,]/).map((rule) => rule.trim());
  // The first of these that the policy has is the one that decides about a script tag.
  const rule = ['script-src-elem', 'script-src', 'default-src'].map((name) => rules.find((r) => r.toLowerCase().startsWith(`${name} `))).find(Boolean);
  const nonce = /'nonce-([A-Za-z0-9+/_=-]+)'/.exec(rule ?? '')?.[1];
  return nonce ? tag.replace('<script ', `<script nonce="${nonce}" `) : tag;
}

/** The site's answer, with the overlay added when the visitor is a signed-in reviewer. */
async function through(request: Request, gateway: Gateway | null): Promise<Response> {
  const wantsPage = request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');
  const tag = wantsPage && gateway && (request.headers.get('cookie') ?? '').includes('CF_Authorization=') ? await gateway.tag(request) : null;
  if (!tag) return fetch(request);
  const fresh = new Request(request);
  fresh.headers.delete('if-none-match');
  fresh.headers.delete('if-modified-since');
  const answer = await fetch(fresh);
  if (!(answer.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html')) return answer;
  const page = new Response(answer.body, answer);
  // This copy is for one person. It must not be kept where another visitor could get it.
  page.headers.set('cache-control', 'private, no-store');
  page.headers.delete('etag');
  page.headers.delete('last-modified');
  // At the end of the document, not of `<body>`: a page may leave that tag out. Browsers put the script into the body.
  return new HTMLRewriter().onDocument({ end: (end) => end.append(withNonce(tag, answer.headers.get('content-security-policy')), { html: true }) }).transform(page);
}

export default {
  async fetch(request: Request, env: Env, ctx: { passThroughOnException(): void }): Promise<Response> {
    // Whatever goes wrong here, a visitor gets the site as it is.
    ctx.passThroughOnException();
    const gateway = gatewayOf(env);
    const path = new URL(request.url).pathname;
    if (path === '/_pinshift' || path.startsWith('/_pinshift/')) {
      const answer = await gateway?.handle(request);
      return answer ?? new Response('The pinshift gateway is missing a setting. See `pinshift gateway init`.', { status: 503, headers: { 'cache-control': 'no-store' } });
    }
    return through(request, gateway);
  },
};
