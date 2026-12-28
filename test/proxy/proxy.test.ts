import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import zlib from 'node:zlib';
import { startProxy } from '../../src/proxy/index.ts';
import type { RunningProxy } from '../../src/proxy/index.ts';

const SERVICE = 'https://pinshift.example.ts.net';
const SITE = 'site_demo';
const TAG = `<script src="${SERVICE}/pinshift.js" data-site="${SITE}" data-pinshift-proxy async></script>`;
const PAGE = '<!doctype html><html><head><title>t</title></head><body><h1>Caf\u00e9</h1></body></html>';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

let upstream: http.Server;
let upstreamOrigin = '';
let proxy: RunningProxy;
const seen: Seen[] = [];
const upgrades: IncomingHttpHeaders[] = [];
const last = () => seen[seen.length - 1] as Seen;

function page(res: ServerResponse, body: string | Buffer, headers: Record<string, string | string[]> = {}): void {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': bytes.length, ...headers });
  res.end(bytes);
}

function route(req: IncomingMessage, res: ServerResponse, body: string): void {
  const url = new URL(req.url ?? '/', upstreamOrigin);
  seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
  switch (url.pathname) {
    case '/':
      return page(res, PAGE, { etag: '"v1"', 'strict-transport-security': 'max-age=31536000' });
    case '/gzip':
      return page(res, zlib.gzipSync(PAGE), { 'content-encoding': 'gzip' });
    case '/br':
      return page(res, zlib.brotliCompressSync(PAGE), { 'content-encoding': 'br' });
    case '/deflate':
      return page(res, zlib.deflateSync(PAGE), { 'content-encoding': 'deflate' });
    case '/deflate-raw':
      return page(res, zlib.deflateRawSync(PAGE), { 'content-encoding': 'deflate' });
    case '/zstd':
      return page(res, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]), { 'content-encoding': 'zstd' });
    case '/broken-gzip':
      return page(res, Buffer.from('not gzip at all'), { 'content-encoding': 'gzip' });
    case '/chunked':
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html><body><p>one</p>');
      setTimeout(() => res.end('<p>two</p></body></html>'), 10);
      return;
    case '/fragment':
      return page(res, '<p>no body tag</p>');
    case '/tagged':
      return page(res, `<html><body>${TAG}</body></html>`);
    case '/utf16':
      return page(res, Buffer.from('\ufeff<html><body>x</body></html>', 'utf16le'), { 'content-type': 'text/html; charset=utf-16' });
    case '/csp':
      return page(res, PAGE, { 'content-security-policy': "default-src 'self'; script-src 'self' https://cdn.example.com" });
    case '/csp-nonce':
      return page(res, PAGE, {
        'content-security-policy': "script-src 'nonce-r4nd0m' 'strict-dynamic'; object-src 'none'",
        'content-security-policy-report-only': "script-src 'self'",
      });
    case '/csp-meta':
      return page(res, `<html><head><meta http-equiv="Content-Security-Policy" content="script-src 'self' 'nonce-m3ta'"></head><body></body></html>`);
    case '/api.json':
      res.writeHead(200, { 'content-type': 'application/json', 'content-security-policy': "default-src 'none'", etag: '"j1"' });
      res.end('{"html":"<body></body>"}');
      return;
    case '/app.js':
      return page(res, zlib.gzipSync('console.log("</body>")'), { 'content-type': 'text/javascript', 'content-encoding': 'gzip' });
    case '/redirect':
      res.writeHead(302, { location: `${upstreamOrigin}/login?next=%2Fa` });
      res.end();
      return;
    case '/redirect-out':
      res.writeHead(302, { location: `https://accounts.example.org/oauth?redirect_uri=${encodeURIComponent(`${upstreamOrigin}/cb`)}` });
      res.end();
      return;
    case '/redirect-relative':
      res.writeHead(303, { location: '/next' });
      res.end();
      return;
    case '/cookies':
      res.writeHead(200, {
        'content-type': 'text/plain',
        'set-cookie': ['sid=abc; Domain=.example.com; Path=/; Secure; HttpOnly; SameSite=None', '__Host-csrf=tok; Path=/; Secure'],
        'access-control-allow-origin': upstreamOrigin,
      });
      res.end('ok');
      return;
    case '/echo':
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(body);
      return;
    case '/head':
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '1234' });
      res.end();
      return;
    case '/notmodified':
      res.writeHead(304, { 'content-type': 'text/html', etag: '"v1"' });
      res.end();
      return;
    default:
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body>missing</body></html>');
  }
}

/** The smallest websocket server that can echo short text frames. */
function echoSocket(req: IncomingMessage, socket: Duplex): void {
  upgrades.push(req.headers);
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 6) {
      const opcode = (pending[0] as number) & 0x0f;
      const length = (pending[1] as number) & 0x7f;
      if (length > 125 || pending.length < 6 + length) return;
      const mask = pending.subarray(2, 6);
      const payload = Buffer.from(pending.subarray(6, 6 + length));
      for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] as number) ^ (mask[i % 4] as number);
      pending = pending.subarray(6 + length);
      if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0x00]));
        return;
      }
      if (opcode === 0x1) socket.write(Buffer.concat([Buffer.from([0x81, payload.length + 6]), Buffer.from('echo: '), payload]));
    }
  });
  socket.on('error', () => socket.destroy());
}

/** A request whose headers arrive exactly as written, which `fetch` does not allow for Host or Cookie. */
function raw(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${proxy.url}${path}`, { method: options.method ?? 'GET', headers: options.headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

before(async () => {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => route(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  upstream.on('upgrade', echoSocket);
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  proxy = await startProxy({ target: upstreamOrigin, host: '127.0.0.1', port: 0, service_url: SERVICE, site: SITE });
});

after(async () => {
  await proxy.close();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

describe('injection', () => {
  test('a plain page gets the tag before </body> and a matching content-length', async () => {
    const res = await raw('/');
    const expected = PAGE.replace('</body>', `${TAG}</body>`);
    assert.equal(res.status, 200);
    assert.equal(res.body.toString('utf8'), expected);
    assert.equal(res.headers['content-length'], String(Buffer.byteLength(expected)));
    assert.equal(res.headers.etag, undefined, 'the etag no longer describes the body');
    assert.equal(res.headers['strict-transport-security'], undefined);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
  });

  for (const path of ['/gzip', '/br', '/deflate', '/deflate-raw']) {
    test(`a ${path.slice(1)} page is opened, tagged and sent uncompressed`, async () => {
      const res = await raw(path, { headers: { 'accept-encoding': 'gzip, deflate, br, zstd' } });
      assert.equal(res.headers['content-encoding'], undefined);
      assert.equal(res.body.toString('utf8'), PAGE.replace('</body>', `${TAG}</body>`));
      assert.equal(res.headers['content-length'], String(res.body.length));
      assert.equal(last().headers['accept-encoding'], 'gzip, br, deflate', 'zstd is never asked for');
    });
  }

  test('a client that accepts no compression is not handed any', async () => {
    await raw('/app.js');
    assert.equal(last().headers['accept-encoding'], 'identity');
    await raw('/app.js', { headers: { 'accept-encoding': 'gzip;q=0, br' } });
    assert.equal(last().headers['accept-encoding'], 'br');
  });

  test('a chunked page without a length is tagged', async () => {
    const res = await raw('/chunked');
    assert.equal(res.body.toString(), `<html><body><p>one</p><p>two</p>${TAG}</body></html>`);
    assert.equal(res.headers['content-length'], String(res.body.length));
  });

  test('a page without a body tag gets the tag at the end', async () => {
    assert.equal((await raw('/fragment')).body.toString(), `<p>no body tag</p>${TAG}`);
  });

  test('a page that already carries the tag is left as it is', async () => {
    assert.equal((await raw('/tagged')).body.toString(), `<html><body>${TAG}</body></html>`);
  });

  test('an error page is tagged too', async () => {
    const res = await raw('/nope');
    assert.equal(res.status, 404);
    assert.ok(res.body.toString().includes(TAG));
  });

  test('pages the proxy cannot read pass through untouched', async () => {
    const zstd = await raw('/zstd');
    assert.equal(zstd.headers['content-encoding'], 'zstd');
    assert.deepEqual([...zstd.body], [0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]);
    const broken = await raw('/broken-gzip');
    assert.equal(broken.headers['content-encoding'], 'gzip');
    assert.equal(broken.body.toString(), 'not gzip at all');
    const utf16 = await raw('/utf16');
    assert.equal(utf16.body.toString('utf16le'), '\ufeff<html><body>x</body></html>');
  });

  test('responses that are not HTML are not touched', async () => {
    const json = await raw('/api.json');
    assert.equal(json.body.toString(), '{"html":"<body></body>"}');
    assert.equal(json.headers.etag, '"j1"');
    const js = await raw('/app.js', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(js.headers['content-encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(js.body).toString(), 'console.log("</body>")');
  });

  test('HEAD and 304 answers keep their headers and have no body', async () => {
    const head = await raw('/head', { method: 'HEAD' });
    assert.equal(head.headers['content-length'], '1234');
    assert.equal(head.body.length, 0);
    const cached = await raw('/notmodified', { headers: { 'if-none-match': '"v1"' } });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.etag, '"v1"');
    assert.equal(last().headers['if-none-match'], '"v1"');
  });
});

describe('content security policy', () => {
  test('the service is added, nothing is dropped', async () => {
    const res = await raw('/csp');
    assert.equal(
      res.headers['content-security-policy'],
      `default-src 'self'; script-src 'self' https://cdn.example.com ${SERVICE}; connect-src 'self' ${SERVICE}; img-src 'self' ${SERVICE}`,
    );
    assert.ok(res.body.toString().includes(TAG));
  });

  test('a nonce policy is extended and the nonce is copied onto the tag', async () => {
    const res = await raw('/csp-nonce');
    assert.equal(res.headers['content-security-policy'], `script-src 'nonce-r4nd0m' 'strict-dynamic' ${SERVICE}; object-src 'none'`);
    assert.equal(res.headers['content-security-policy-report-only'], `script-src 'self' ${SERVICE}`);
    assert.ok(res.body.toString().includes(`<script src="${SERVICE}/pinshift.js" data-site="${SITE}" data-pinshift-proxy nonce="r4nd0m" async></script></body>`));
  });

  test('a policy in a meta tag is extended and its nonce used', async () => {
    const body = (await raw('/csp-meta')).body.toString();
    assert.ok(body.includes(`content="script-src 'self' 'nonce-m3ta' ${SERVICE}"`));
    assert.ok(body.includes('nonce="m3ta" async></script></body>'));
  });

  test('a policy on a response that is not a page is extended too', async () => {
    assert.equal((await raw('/api.json')).headers['content-security-policy'], `default-src 'none'; script-src ${SERVICE}; connect-src ${SERVICE}; img-src ${SERVICE}`);
  });
});

describe('redirects and cookies', () => {
  test('a redirect to the site comes back to the proxy', async () => {
    const res = await raw('/redirect');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, `${proxy.url}/login?next=%2Fa`);
  });

  test('the address the browser used wins over the listen address', async () => {
    const res = await raw('/redirect', { headers: { host: 'review.example.ts.net', 'x-forwarded-proto': 'https' } });
    assert.equal(res.headers.location, 'https://review.example.ts.net/login?next=%2Fa');
    assert.equal(last().headers['x-forwarded-proto'], undefined);
  });

  test('a redirect elsewhere and a relative one are left alone', async () => {
    assert.equal((await raw('/redirect-out')).headers.location, `https://accounts.example.org/oauth?redirect_uri=${encodeURIComponent(`${upstreamOrigin}/cb`)}`);
    assert.equal((await raw('/redirect-relative')).headers.location, '/next');
  });

  test('cookies are made storable on a plain http proxy', async () => {
    const res = await raw('/cookies');
    assert.deepEqual(res.headers['set-cookie'], ['sid=abc; Path=/; HttpOnly; SameSite=Lax', '__ps_Host-csrf=tok; Path=/']);
    assert.equal(res.headers['access-control-allow-origin'], proxy.url);
  });

  test('behind https the cookies keep Secure and their names', async () => {
    const res = await raw('/cookies', { headers: { host: 'review.example.ts.net', 'x-forwarded-proto': 'https' } });
    assert.deepEqual(res.headers['set-cookie'], ['sid=abc; Path=/; Secure; HttpOnly; SameSite=None', '__Host-csrf=tok; Path=/; Secure']);
    assert.equal(res.headers['access-control-allow-origin'], 'https://review.example.ts.net');
  });

  test('the site sees its own host, origin and cookie names, and the request body', async () => {
    const res = await raw('/echo?x=1', {
      method: 'POST',
      headers: { cookie: 'sid=abc; __ps_Host-csrf=tok', origin: proxy.url, referer: `${proxy.url}/form?a=1`, 'content-type': 'text/plain', 'x-custom': 'kept' },
      body: 'hello upstream',
    });
    assert.equal(res.body.toString(), 'hello upstream');
    const got = last();
    assert.equal(got.method, 'POST');
    assert.equal(got.url, '/echo?x=1');
    assert.equal(got.headers.host, new URL(upstreamOrigin).host);
    assert.equal(got.headers.origin, upstreamOrigin);
    assert.equal(got.headers.referer, `${upstreamOrigin}/form?a=1`);
    assert.equal(got.headers.cookie, 'sid=abc; __Host-csrf=tok');
    assert.equal(got.headers['x-custom'], 'kept');
    assert.equal(got.body, 'hello upstream');
  });
});

describe('websocket', () => {
  test('an upgrade is passed through and frames flow both ways', async () => {
    const ws = new WebSocket(`${proxy.url.replace('http', 'ws')}/live`);
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no echo within 3 s')), 3000);
      ws.addEventListener('open', () => {
        ws.send('one');
        ws.send('two');
      });
      ws.addEventListener('message', (event) => {
        messages.push(String(event.data));
        if (messages.length === 2) {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('websocket error'));
      });
    });
    assert.deepEqual(messages, ['echo: one', 'echo: two']);
    const closed = new Promise<void>((resolve) => ws.addEventListener('close', () => resolve()));
    ws.close();
    await closed;
    const headers = upgrades[upgrades.length - 1] as IncomingHttpHeaders;
    assert.equal(headers.host, new URL(upstreamOrigin).host);
    assert.equal(String(headers.upgrade).toLowerCase(), 'websocket');
  });
});

describe('failures', () => {
  test('a site that is down gives a 502 that says so', async () => {
    const dead = http.createServer();
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    const down = await startProxy({ target: `http://127.0.0.1:${port}`, host: '127.0.0.1', port: 0, service_url: SERVICE, site: SITE });
    try {
      const res = await fetch(`${down.url}/`);
      assert.equal(res.status, 502);
      assert.equal(await res.text(), `pinshift proxy: http://127.0.0.1:${port} could not be reached.\n`);
    } finally {
      await down.close();
    }
  });

  test('a target or service address that is not http is refused', async () => {
    await assert.rejects(startProxy({ target: 'ftp://x', host: '127.0.0.1', port: 0, service_url: SERVICE, site: SITE }), /must start with http/);
    await assert.rejects(startProxy({ target: upstreamOrigin, host: '127.0.0.1', port: 0, service_url: 'nope', site: SITE }), /not a URL/);
  });
});
