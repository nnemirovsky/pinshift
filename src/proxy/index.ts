// A reverse proxy that puts the overlay's script tag on a site that cannot carry it itself.
// It forwards everything, adds one tag to HTML pages, and rewrites the few headers that would
// otherwise send the browser back to the real host. What it cannot fix is in docs/proxy.md.

import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  bookmarkletSource,
  extendCspHeader,
  extendMetaCsp,
  injectTag,
  restoreCookieNames,
  rewriteOrigin,
  rewriteSetCookie,
  rewriteUrl,
  SCRIPT_MARK,
  scriptTag,
} from './rewrite.ts';

export interface ProxyOptions {
  /** The site to put the overlay on, for example `https://staging.example.com`. */
  target: string;
  /** Where the proxy listens. */
  host: string;
  port: number;
  /** Address of the pinshift service the injected script tag loads from. */
  service_url: string;
  /** Site id written into the script tag. */
  site: string;
}

export interface RunningProxy {
  url: string;
  close(): Promise<void>;
}

/** Pages above this size pass through without the tag. No real HTML page is this large. */
const MAX_HTML_BYTES = 16 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;

/** Headers that belong to one connection and are never forwarded. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const CSP_HEADERS = ['content-security-policy', 'content-security-policy-report-only'] as const;

const gunzip = promisify(zlib.gunzip);
const brotliDecompress = promisify(zlib.brotliDecompress);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);

function parseHttpUrl(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} is not a URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${what} must start with http:// or https://`);
  return url;
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The address the browser used to reach the proxy, which differs from the listen address behind `tailscale serve`. */
function externalOrigin(req: IncomingMessage, fallback: string): { origin: string; https: boolean } {
  const proto = (first(req.headers['x-forwarded-proto']) ?? '').split(',')[0]?.trim().toLowerCase();
  const host = (first(req.headers['x-forwarded-host']) ?? '').split(',')[0]?.trim() || req.headers.host;
  if (!host || !/^[A-Za-z0-9.\-:[\]]+$/.test(host)) return { origin: fallback, https: fallback.startsWith('https:') };
  const scheme = proto === 'https' ? 'https' : 'http';
  return { origin: `${scheme}://${host}`, https: scheme === 'https' };
}

async function decode(body: Buffer, encoding: string): Promise<Buffer | null> {
  try {
    switch (encoding) {
      case '':
      case 'identity':
        return body;
      case 'gzip':
      case 'x-gzip':
        return await gunzip(body);
      case 'br':
        return await brotliDecompress(body);
      case 'deflate':
        // Servers send both the zlib form and the bare one under this name.
        return await inflate(body).catch(() => inflateRaw(body));
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** What the client accepts, cut down to what `decode` can open. A client that names none gets the body uncompressed. */
function acceptedEncodings(header: string | string[] | undefined): string {
  const asked = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => !/;\s*q\s*=\s*0(\.0*)?$/.test(part))
    .map((part) => part.split(';')[0]?.trim() ?? '');
  const usable = ['gzip', 'br', 'deflate'].filter((name) => asked.includes(name) || asked.includes('*'));
  return usable.length ? usable.join(', ') : 'identity';
}

function isHtml(headers: IncomingHttpHeaders): boolean {
  const type = (headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('text/html') && !type.startsWith('application/xhtml+xml')) return false;
  // The tag is spliced in as single bytes, which only holds for ASCII-compatible encodings.
  return !/charset\s*=\s*"?utf-(16|32)/.test(type);
}

export async function startProxy(options: ProxyOptions): Promise<RunningProxy> {
  const target = parseHttpUrl(options.target, 'The proxy target');
  const service = parseHttpUrl(options.service_url, 'The service address');
  const targetOrigin = target.origin;
  const serviceOrigin = service.origin;
  const basePath = target.pathname.replace(/\/+$/, '');
  const client = target.protocol === 'https:' ? https : http;
  const agent = target.protocol === 'https:' ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
  const sockets = new Set<Duplex>();
  let listenOrigin = '';

  function upstreamHeaders(req: IncomingMessage, proxy: { origin: string; https: boolean }, upgrade: boolean): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP.has(name) && !(upgrade && (name === 'connection' || name === 'upgrade'))) continue;
      if (name.startsWith('x-forwarded-')) continue;
      headers[name] = value;
    }
    headers.host = target.host;
    // Origin checks on the site compare against its own address, not the proxy's.
    for (const name of ['origin', 'referer'] as const) {
      const value = first(req.headers[name]);
      if (value?.startsWith(proxy.origin)) headers[name] = targetOrigin + value.slice(proxy.origin.length);
    }
    if (typeof req.headers.cookie === 'string') headers.cookie = restoreCookieNames(req.headers.cookie, proxy.https);
    // Only encodings both the browser and the proxy can open, so an HTML page can be read and the tag added.
    if (!upgrade) headers['accept-encoding'] = acceptedEncodings(req.headers['accept-encoding']);
    return headers;
  }

  function responseHeaders(source: IncomingHttpHeaders, proxy: { origin: string; https: boolean }): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(source)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      // HSTS would pin the proxy's host to HTTPS in the reviewer's browser.
      if (name === 'strict-transport-security') continue;
      headers[name] = value;
    }
    for (const name of ['location', 'content-location'] as const) {
      const value = first(source[name]);
      if (value) headers[name] = rewriteUrl(value, targetOrigin, proxy.origin);
    }
    const allowed = first(source['access-control-allow-origin']);
    if (allowed) headers['access-control-allow-origin'] = rewriteOrigin(allowed, targetOrigin, proxy.origin);
    const cookies = source['set-cookie'];
    if (cookies) headers['set-cookie'] = cookies.map((cookie) => rewriteSetCookie(cookie, proxy.https));
    return headers;
  }

  /** Extends every policy header in place and returns the nonce the tag must carry, if any. */
  function extendCsp(headers: OutgoingHttpHeaders): string | null {
    let nonce: string | null = null;
    for (const name of CSP_HEADERS) {
      const value = headers[name];
      if (value === undefined) continue;
      const list = Array.isArray(value) ? value.map(String) : [String(value)];
      const out = list.map((policy) => {
        const result = extendCspHeader(policy, serviceOrigin, nonce ? () => nonce as string : undefined);
        nonce = nonce ?? result.nonce;
        return result.policy;
      });
      (headers as Record<string, string | string[]>)[name] = out.length === 1 ? (out[0] as string) : out;
    }
    return nonce;
  }

  function fail(res: ServerResponse, status: number, message: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`pinshift proxy: ${message}\n`);
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const proxy = externalOrigin(req, listenOrigin);
    const upstream = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        method: req.method,
        path: basePath + (req.url ?? '/'),
        headers: upstreamHeaders(req, proxy, false),
        agent,
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (answer) => {
        const headers = responseHeaders(answer.headers, proxy);
        const status = answer.statusCode ?? 502;
        const hasBody = req.method !== 'HEAD' && status !== 204 && status !== 304 && status >= 200;
        const declared = Number(answer.headers['content-length'] ?? Number.NaN);
        if (!hasBody || !isHtml(answer.headers) || (Number.isFinite(declared) && declared > MAX_HTML_BYTES)) {
          // Not a page to touch. The policy is still extended, so a later fetch from the overlay is not blocked.
          extendCsp(headers);
          res.writeHead(status, answer.statusMessage, headers);
          answer.pipe(res);
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        let passthrough = false;
        answer.on('data', (chunk: Buffer) => {
          if (passthrough) {
            if (!res.write(chunk)) {
              answer.pause();
              res.once('drain', () => answer.resume());
            }
            return;
          }
          chunks.push(chunk);
          size += chunk.length;
          if (size > MAX_HTML_BYTES) {
            // Too large to hold: send what was read as it came, then the rest, untouched.
            passthrough = true;
            extendCsp(headers);
            res.writeHead(status, answer.statusMessage, headers);
            for (const held of chunks) res.write(held);
            chunks.length = 0;
          }
        });
        answer.on('error', () => res.destroy());
        answer.on('end', () => {
          if (passthrough) {
            res.end();
            return;
          }
          const raw = Buffer.concat(chunks);
          const encoding = String(answer.headers['content-encoding'] ?? '').trim().toLowerCase();
          void decode(raw, encoding).then((plain) => {
            if (!plain) {
              // An encoding the proxy cannot open: pass the page on as it is, without the tag.
              extendCsp(headers);
              res.writeHead(status, answer.statusMessage, headers);
              res.end(raw);
              return;
            }
            let html = plain.toString('latin1');
            let body = plain;
            if (!html.includes(SCRIPT_MARK)) {
              const headerNonce = extendCsp(headers);
              const meta = extendMetaCsp(html, serviceOrigin, headerNonce);
              // The page is held as one char per byte, so the tag goes in as its UTF-8 bytes.
              const tag = Buffer.from(scriptTag(options.service_url, options.site, meta.nonce), 'utf8').toString('latin1');
              html = injectTag(meta.html, tag);
              body = Buffer.from(html, 'latin1');
            }
            delete headers['content-encoding'];
            delete headers['content-md5'];
            delete headers.etag;
            headers['content-length'] = body.length;
            res.writeHead(status, answer.statusMessage, headers);
            res.end(body);
          });
        });
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => fail(res, 502, `${targetOrigin} could not be reached.`));
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const proxy = externalOrigin(req, listenOrigin);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const upstream = client.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method: req.method,
      path: basePath + (req.url ?? '/'),
      headers: upstreamHeaders(req, proxy, true),
      // An upgraded socket must not go back into a keep-alive pool.
      agent: false,
    });
    const refuse = () => {
      if (socket.writable) socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    };
    upstream.on('error', refuse);
    upstream.on('response', (answer) => {
      // The site answered without switching protocols: relay its answer and close.
      const lines = [`HTTP/1.1 ${answer.statusCode ?? 502} ${answer.statusMessage ?? ''}`];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) {
        const name = answer.rawHeaders[i] as string;
        if (!HOP_BY_HOP.has(name.toLowerCase())) lines.push(`${name}: ${answer.rawHeaders[i + 1]}`);
      }
      lines.push('connection: close', '', '');
      socket.write(lines.join('\r\n'));
      answer.pipe(socket);
    });
    upstream.on('upgrade', (answer, upstreamSocket, upstreamHead) => {
      sockets.add(upstreamSocket);
      upstreamSocket.on('close', () => sockets.delete(upstreamSocket));
      const lines = [`HTTP/1.1 ${answer.statusCode ?? 101} ${answer.statusMessage ?? 'Switching Protocols'}`];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      lines.push('', '');
      socket.write(lines.join('\r\n'));
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      upstreamSocket.on('error', () => socket.destroy());
      socket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstream.end();
  }

  const server = http.createServer(handle);
  server.on('upgrade', handleUpgrade);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  const shownHost = options.host.includes(':') ? `[${options.host}]` : options.host;
  listenOrigin = `http://${shownHost}:${port}`;

  return {
    url: listenOrigin,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        agent.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A `javascript:` URL that loads the overlay on whatever page it is clicked on, once, and switches it on. */
export function bookmarklet(serviceUrl: string, site: string): string {
  const service = parseHttpUrl(serviceUrl, 'The service address');
  if (!site.trim()) throw new Error('The bookmarklet needs a site id.');
  return `javascript:${encodeURIComponent(bookmarkletSource(service.origin + service.pathname.replace(/\/+$/, ''), site))}`;
}
