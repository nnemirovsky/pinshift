// The HTTP face of the service: one handler per entry of ROUTES, with the token check, CORS and body limits in front.

import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';

import { GATEWAY_HEADERS, LIMITS, ROUTES, SESSION_HEADER } from '../shared/api.ts';
import type { ApiError, RouteName } from '../shared/api.ts';
import { handleMcpRequest } from '../mcp/http.ts';
import type { SkillSet } from '../mcp/skills.ts';
import { PageFailure, REVIEWER_SESSION_MS } from './core.ts';
import type { Auth, Core, Redirect } from './core.ts';
import { ApiFailure, badRequest, forbidden, notFound, tooLarge } from './errors.ts';
import { confirmPage, messagePage, sentPage } from './pages.ts';
import type { EventRow } from './store.ts';
import { originMatches } from './validate.ts';

export interface HttpOptions {
  core: Core;
  skills: SkillSet | null;
  log: (line: string) => void;
  /** Where the built overlay bundle is. */
  overlayPath?: string;
}

interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  /** Null on public routes. */
  auth: Auth | null;
}

type Handler = (ctx: Context) => Promise<void>;

interface Compiled {
  name: RouteName;
  method: string;
  who: 'public' | 'reviewer' | 'agent' | 'admin';
  pattern: RegExp;
  keys: string[];
}

const HEARTBEAT_MS = 20_000;
const GATEWAY_STREAM_MS = 5 * 60_000;
const FORM_BYTES = 64 * 1024;
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'";
const ALLOW_HEADERS = `authorization, content-type, last-event-id, ${SESSION_HEADER}`;

function compile(): Compiled[] {
  return (Object.keys(ROUTES) as RouteName[]).map((name) => {
    const route = ROUTES[name];
    const keys: string[] = [];
    const source = route.path.replace(/:([a-z]+)/g, (_all, key: string) => {
      keys.push(key);
      return '([^/]+)';
    });
    return { name, method: route.method, who: route.who, pattern: new RegExp(`^${source}$`), keys };
  });
}

function header(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function bearer(req: IncomingMessage): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header(req, 'authorization') ?? '');
  return match ? (match[1] as string) : null;
}

function cookieOf(req: IncomingMessage, name: string): string | null {
  for (const part of (header(req, 'cookie') ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return null;
}

/** Reads the body up to `max` bytes. Past it the request is refused and the rest is not kept. */
function readBody(req: IncomingMessage, max: number, tooBig: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(header(req, 'content-length') ?? '0');
    if (declared > max) {
      req.resume();
      reject(tooLarge(tooBig));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        reject(tooLarge(tooBig));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on('error', () => reject(badRequest('The request body could not be read. Send it again.')));
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req, LIMITS.body_bytes, `A request body can be at most ${Math.floor(LIMITS.body_bytes / 1024)} KB. Send less in one call.`);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw badRequest('The request body is not valid JSON.');
  }
}

function number(value: string | null, field: string): number | null {
  if (value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw badRequest(`${field} must be a whole number, zero or more.`);
  return parsed;
}

export function createHttpHandler(options: HttpOptions): { handle(req: IncomingMessage, res: ServerResponse): void; closeStreams(): void } {
  const { core, log } = options;
  const routes = compile();
  const overlayPath = options.overlayPath ?? fileURLToPath(new URL('../../dist/pinshift.js', import.meta.url));
  const secure = core.publicUrl.startsWith('https:');
  const cookieName = secure ? '__Host-pinshift_reviewer' : 'pinshift_reviewer';
  const streams = new Set<() => void>();
  let overlay: { mtime: number; size: number; etag: string; body: Buffer } | null = null;

  const loadOverlay = (): typeof overlay => {
    try {
      const stat = statSync(overlayPath);
      if (!overlay || overlay.mtime !== stat.mtimeMs || overlay.size !== stat.size) {
        const body = readFileSync(overlayPath);
        overlay = { mtime: stat.mtimeMs, size: stat.size, body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"` };
      }
      return overlay;
    } catch {
      overlay = null;
      return null;
    }
  };

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(text), ...headers });
    res.end(text);
  };

  const html = (res: ServerResponse, status: number, body: string): void => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': PAGE_CSP,
      'x-frame-options': 'DENY',
      // The reviewed page opens the confirmation tab. This cuts its handle on it, so a script there cannot steer the tab elsewhere.
      'cross-origin-opener-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  const redirect = (res: ServerResponse, target: Redirect): void => {
    const headers: Record<string, string> = { location: target.location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-length': '0' };
    if (target.cookie) {
      headers['set-cookie'] = `${cookieName}=${target.cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(REVIEWER_SESSION_MS / 1000)}${secure ? '; Secure' : ''}`;
    }
    res.writeHead(302, headers);
    res.end();
  };

  const registeredAnywhere = (origin: string): boolean => core.store.listSites().some((site) => site.origins.some((o) => originMatches(o, origin)));

  /** CORS headers for an answer on an API route, when the calling page may read it. */
  const cors = (req: IncomingMessage, auth: Auth | null): Record<string, string> => {
    const origin = header(req, 'origin');
    if (!origin) return {};
    let allowed: boolean;
    if (auth?.token.kind === 'reviewer' && auth.token.site_id) {
      const site = core.store.getSite(auth.token.site_id);
      allowed = !!site && site.origins.some((o) => originMatches(o, origin));
    } else if (auth) {
      allowed = false;
    } else {
      // No token was accepted: a registered page may still read why, so the overlay can say it.
      allowed = registeredAnywhere(origin);
    }
    return allowed ? { 'access-control-allow-origin': origin, vary: 'Origin' } : { vary: 'Origin' };
  };

  const reply = (ctx: Context, status: number, body: unknown): void => json(ctx.res, status, body, cors(ctx.req, ctx.auth));
  const need = (ctx: Context): Auth => ctx.auth as Auth;
  const query = (ctx: Context, name: string): string | null => ctx.url.searchParams.get(name);
  const id = (ctx: Context): string => ctx.params.id as string;
  /** An agent token never sees drafts, also on the routes a reviewer may call. */
  const agentView = (ctx: Context): boolean => need(ctx).token.kind === 'agent';

  const eventStream = async (ctx: Context): Promise<void> => {
    const auth = need(ctx);
    const site = core.eventSite(auth, query(ctx, 'site'));
    const since = number(query(ctx, 'since') ?? header(ctx.req, 'last-event-id'), 'since');
    const { res } = ctx;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff', ...cors(ctx.req, auth) });
    res.write(': connected\n\n');

    let last = since ?? core.store.cursor();
    let chain: Promise<void> = Promise.resolve();
    let open = true;
    const push = (row: EventRow): void => {
      chain = chain.then(async () => {
        if (!open || row.id <= last) return;
        // A token revoked since the stream opened gets nothing more.
        if (!core.store.tokenWorks(auth.token.id)) return stop();
        last = row.id;
        const event = await core.materialize(row, auth).catch(() => null);
        if (event && open) res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });
    };
    // Listen first, then replay: an event that lands in between is seen twice and dropped by its id.
    const unsubscribe = core.hub.subscribe(site.id, push);
    if (since !== null) {
      let after = since;
      for (;;) {
        const rows = core.store.eventsAfter(site.id, after);
        for (const row of rows) push(row);
        if (rows.length < 1000) break;
        after = (rows[rows.length - 1] as EventRow).id;
      }
    }
    const stop = (): void => {
      if (!open) return;
      open = false;
      clearInterval(beat);
      unsubscribe();
      streams.delete(stop);
      res.end();
    };
    const opened = Date.now();
    const beat = setInterval(() => {
      // A token that ran out or was revoked ends its stream; the overlay renews and reconnects. Behind a gateway the
      // stream also ends now and then, so that the gateway looks at the sign-in again.
      if (!core.store.tokenWorks(auth.token.id) || (auth.gateway && Date.now() - opened > GATEWAY_STREAM_MS)) stop();
      else res.write(': ping\n\n');
    }, HEARTBEAT_MS);
    beat.unref();
    streams.add(stop);
    ctx.req.on('close', stop);
  };

  const handlers: Record<RouteName, Handler> = {
    health: async (ctx) => json(ctx.res, 200, core.health(loadOverlay() !== null)),

    overlayScript: async (ctx) => {
      const built = loadOverlay();
      const open = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' };
      if (!built) {
        json(ctx.res, 503, { error: { code: 'internal', message: 'The overlay is not built yet. Run `npm run build` in the pinshift directory, then load the page again.' } } satisfies ApiError, open);
        return;
      }
      const headers = { ...open, etag: built.etag, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' };
      if (header(ctx.req, 'if-none-match') === built.etag) {
        ctx.res.writeHead(304, headers);
        ctx.res.end();
        return;
      }
      ctx.res.writeHead(200, { ...headers, 'content-type': 'text/javascript; charset=utf-8', 'content-length': built.body.length });
      ctx.res.end(ctx.req.method === 'HEAD' ? undefined : built.body);
    },

    file: async (ctx) => {
      const fileId = id(ctx);
      const attachment = /^[0-9a-f]{32}$/.test(fileId) ? core.store.getAttachment(fileId) : null;
      const gone = notFound('There is no such file.');
      if (!attachment) throw gone;
      let size: number;
      try {
        size = statSync(core.filePath(fileId)).size;
      } catch {
        throw gone;
      }
      ctx.res.writeHead(200, {
        'content-type': attachment.mime,
        'content-length': size,
        'x-content-type-options': 'nosniff',
        'content-disposition': 'inline',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'private, max-age=31536000, immutable',
        'access-control-allow-origin': '*',
        'cross-origin-resource-policy': 'cross-origin',
      });
      if (ctx.req.method === 'HEAD') ctx.res.end();
      else createReadStream(core.filePath(fileId)).pipe(ctx.res);
    },

    reviewEntry: async (ctx) => redirect(ctx.res, core.reviewEntry(ctx.params.code as string, query(ctx, 'to'), cookieOf(ctx.req, cookieName))),
    reviewRenew: async (ctx) => redirect(ctx.res, core.reviewRenew(query(ctx, 'site'), query(ctx, 'to'), cookieOf(ctx.req, cookieName))),
    confirmPage: async (ctx) => html(ctx.res, 200, confirmPage(await core.confirmView(id(ctx), cookieOf(ctx.req, cookieName)), core.publicUrl)),
    confirmSubmit: async (ctx) => {
      if (!(header(ctx.req, 'content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
        throw new PageFailure(400, 'This form is not valid', 'Nothing was done. Open the confirmation page and use its button.');
      }
      let origin = header(ctx.req, 'origin');
      if (!origin) {
        try {
          origin = new URL(header(ctx.req, 'referer') ?? '').origin;
        } catch {
          origin = null;
        }
      }
      let form: URLSearchParams;
      try {
        form = new URLSearchParams((await readBody(ctx.req, FORM_BYTES, 'The form is too large.')).toString('utf8'));
      } catch {
        throw new PageFailure(400, 'This form is not valid', 'Nothing was done. Reload the confirmation page and try again.');
      }
      html(ctx.res, 200, sentPage(await core.confirmSubmit(id(ctx), cookieOf(ctx.req, cookieName), origin, form)));
    },

    bootstrap: async (ctx) => reply(ctx, 200, await core.bootstrap(need(ctx), query(ctx, 'site'), query(ctx, 'build') || null, query(ctx, 'threads') === '1')),
    events: eventStream,
    createNote: async (ctx) => {
      const body = await readJson(ctx.req);
      const named = body && typeof body === 'object' ? (body as { site?: unknown }).site : null;
      reply(ctx, 201, await core.createNote(need(ctx), query(ctx, 'site') ?? (typeof named === 'string' ? named : null), body));
    },
    updateNote: async (ctx) => reply(ctx, 200, await core.updateNote(need(ctx), id(ctx), await readJson(ctx.req))),
    deleteNote: async (ctx) => reply(ctx, 200, await core.deleteNote(need(ctx), id(ctx))),
    addScreenshot: async (ctx) => {
      const bytes = await readBody(ctx.req, LIMITS.screenshot_bytes, `A screenshot can be at most ${Math.floor(LIMITS.screenshot_bytes / 1024 / 1024)} MB. Send a smaller or more compressed picture.`);
      reply(ctx, 201, await core.addScreenshot(need(ctx), id(ctx), { role: query(ctx, 'role'), w: query(ctx, 'w'), h: query(ctx, 'h') }, header(ctx.req, 'content-type'), bytes));
    },
    addMessage: async (ctx) => reply(ctx, 201, await core.addMessage(need(ctx), id(ctx), await readJson(ctx.req))),
    acceptNote: async (ctx) => reply(ctx, 200, await core.acceptNote(need(ctx), id(ctx))),
    reopenNote: async (ctx) => reply(ctx, 200, await core.reopenNote(need(ctx), id(ctx), await readJson(ctx.req))),
    sendRound: async (ctx) => reply(ctx, 201, await core.sendRound(need(ctx), await readJson(ctx.req))),

    listNotes: async (ctx) =>
      reply(
        ctx,
        200,
        await core.listNotes(
          need(ctx),
          { site: query(ctx, 'site'), status: query(ctx, 'status'), round: query(ctx, 'round'), session: query(ctx, 'session'), path: query(ctx, 'path'), build: query(ctx, 'build') || null, mine: query(ctx, 'mine') === '1' || query(ctx, 'mine') === 'true' },
          agentView(ctx),
        ),
      ),
    getNote: async (ctx) => reply(ctx, 200, { note: (await core.getNote(need(ctx), id(ctx), query(ctx, 'build') || null, agentView(ctx))).note }),
    claimNote: async (ctx) => reply(ctx, 200, await core.claimNote(need(ctx), id(ctx), ((await readJson(ctx.req)) as { session?: unknown } | null)?.session)),
    releaseNote: async (ctx) => reply(ctx, 200, await core.releaseNote(need(ctx), id(ctx), ((await readJson(ctx.req)) as { session?: unknown } | null)?.session)),
    replyNote: async (ctx) => reply(ctx, 201, await core.replyNote(need(ctx), id(ctx), await readJson(ctx.req))),
    resolveNote: async (ctx) => reply(ctx, 200, await core.resolveNote(need(ctx), id(ctx), await readJson(ctx.req))),
    wait: async (ctx) => {
      const abort = new AbortController();
      ctx.res.on('close', () => abort.abort());
      const result = await core.wait(need(ctx), { site: query(ctx, 'site'), session: query(ctx, 'session'), since: number(query(ctx, 'since'), 'since'), timeout: number(query(ctx, 'timeout'), 'timeout') }, abort.signal);
      if (!ctx.res.destroyed) reply(ctx, 200, result);
    },
    attach: async (ctx) => reply(ctx, 200, await core.attach(need(ctx), await readJson(ctx.req))),
    createLink: async (ctx) => reply(ctx, 201, await core.createLink(need(ctx), await readJson(ctx.req))),
    listSites: async (ctx) => reply(ctx, 200, core.listSites(need(ctx))),
    listRounds: async (ctx) => reply(ctx, 200, core.listRounds(need(ctx), query(ctx, 'site'))),
    mcp: async (ctx) => handleMcpRequest(core, need(ctx), options.skills, ctx.req, ctx.res, await readJson(ctx.req)),

    createSite: async (ctx) => reply(ctx, 201, await core.createSite(await readJson(ctx.req))),
    updateSite: async (ctx) => reply(ctx, 200, await core.updateSite(id(ctx), await readJson(ctx.req))),
    createToken: async (ctx) => reply(ctx, 201, core.createToken(await readJson(ctx.req))),
    listTokens: async (ctx) => reply(ctx, 200, core.listTokens()),
    revokeToken: async (ctx) => reply(ctx, 200, core.revokeToken(id(ctx))),
  };

  const isPage = (name: RouteName): boolean => name === 'reviewEntry' || name === 'reviewRenew' || name === 'confirmPage' || name === 'confirmSubmit';

  const preflight = (req: IncomingMessage, res: ServerResponse, matches: Compiled[]): void => {
    const first = matches[0] as Compiled;
    const methods = [...new Set(matches.map((m) => m.method))].join(', ');
    if (first.name === 'overlayScript' || first.name === 'file') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET', 'access-control-max-age': '600' });
      res.end();
      return;
    }
    const origin = header(req, 'origin');
    const api = first.name !== 'mcp' && first.name !== 'health' && !isPage(first.name);
    if (!api || !origin || !registeredAnywhere(origin)) {
      json(res, 403, { error: { code: 'forbidden', message: 'This origin is not registered for any site, so a page on it cannot call pinshift. Add it with `pinshift site set <name> --add-origin <origin>`.' } } satisfies ApiError, { vary: 'Origin' });
      return;
    }
    res.writeHead(204, { 'access-control-allow-origin': origin, 'access-control-allow-methods': methods, 'access-control-allow-headers': ALLOW_HEADERS, 'access-control-max-age': '600', vary: 'Origin' });
    res.end();
  };

  const run = async (req: IncomingMessage, res: ServerResponse): Promise<string> => {
    const url = new URL(req.url ?? '/', 'http://pinshift.invalid');
    const method = (req.method ?? 'GET').toUpperCase();
    const matches = routes.filter((route) => route.pattern.test(url.pathname));
    if (matches.length === 0) {
      json(res, 404, { error: { code: 'not_found', message: `There is nothing at ${method} ${url.pathname}.` } } satisfies ApiError);
      return 'unknown';
    }
    if (method === 'OPTIONS') {
      preflight(req, res, matches);
      return 'preflight';
    }
    const route = matches.find((m) => m.method === method || (method === 'HEAD' && (m.name === 'overlayScript' || m.name === 'file' || m.name === 'health')));
    if (!route) {
      const allow = [...new Set(matches.map((m) => m.method))].join(', ');
      json(res, 405, { error: { code: 'bad_request', message: `This address takes ${allow}, not ${method}.` } } satisfies ApiError, { allow });
      return 'method';
    }
    const params: Record<string, string> = {};
    const found = route.pattern.exec(url.pathname) as RegExpExecArray;
    try {
      route.keys.forEach((key, index) => {
        params[key] = decodeURIComponent(found[index + 1] as string);
      });
    } catch {
      json(res, 400, { error: { code: 'bad_request', message: 'The address is not valid.' } } satisfies ApiError);
      return route.name;
    }
    const ctx: Context = { req, res, url, params, auth: null };
    try {
      if (route.who !== 'public') {
        ctx.auth = core.authenticate(bearer(req), header(req, SESSION_HEADER));
        if (ctx.auth.token.kind === 'gateway') {
          if (route.who !== 'reviewer') throw forbidden('A gateway token can only do what a reviewer can.');
          ctx.auth = core.throughGateway(ctx.auth, { site: header(req, GATEWAY_HEADERS.site), origin: header(req, GATEWAY_HEADERS.origin), reviewer: header(req, GATEWAY_HEADERS.reviewer) });
        }
        const kind = ctx.auth.token.kind;
        if (route.who === 'admin' && kind !== 'admin') throw forbidden('This needs an admin token. The local one is in the data directory, and `pinshift` on the same machine uses it by itself.');
        if (route.who === 'agent' && kind === 'reviewer') throw forbidden('A reviewer token cannot do this. It needs an agent token.');
        const origin = header(req, 'origin');
        if (kind === 'reviewer' && origin) {
          const site = ctx.auth.token.site_id ? core.store.getSite(ctx.auth.token.site_id) : null;
          if (!site || !site.origins.some((o) => originMatches(o, origin))) {
            throw forbidden(`${origin} is not one of the origins of the site this token belongs to. Add it with \`pinshift site set ${site?.name ?? '<name>'} --add-origin ${origin}\`.`);
          }
        }
      }
      await handlers[route.name](ctx);
    } catch (error) {
      if (res.headersSent) {
        res.end();
      } else if (error instanceof PageFailure) {
        html(res, error.status, messagePage(error.title, error.message));
      } else if (error instanceof ApiFailure) {
        if (isPage(route.name)) html(res, error.status, messagePage('This did not work', error.message));
        else json(res, error.status, error.toJSON(), route.name === 'mcp' ? {} : cors(req, ctx.auth));
      } else {
        log(`error route=${route.name} ${error instanceof Error ? error.message : 'unknown error'}`);
        const message = 'The service hit an error. Try again. If it repeats, look at the service log.';
        if (isPage(route.name)) html(res, 500, messagePage('Something went wrong', message));
        else json(res, 500, { error: { code: 'internal', message } } satisfies ApiError, cors(req, ctx.auth));
      }
    }
    return route.name;
  };

  return {
    handle(req, res) {
      const started = Date.now();
      void run(req, res)
        .then((name) => {
          // The route name, never the address: a review link carries its secret in the path.
          if (name !== 'events') log(`${req.method ?? 'GET'} ${name} ${res.statusCode} ${Date.now() - started}ms`);
        })
        .catch(() => {
          if (!res.headersSent) json(res, 500, { error: { code: 'internal', message: 'The service hit an error. Try again.' } } satisfies ApiError);
          else res.end();
        });
    },
    closeStreams() {
      for (const stop of [...streams]) stop();
    },
  };
}
