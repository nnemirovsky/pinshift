import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { CODECAST_MAX_BODY_CHARS, codecastSiteUrl, createCodecastAdapter } from '../../src/adapters/codecast.ts';
import type { Delivery } from '../../src/shared/config.ts';

const TOKEN = 'fake-cast-token-for-tests';

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let base = '';
let dir = '';
let tokenFile = '';
let seen: Seen[] = [];
/** What the fake backend does with the next requests. */
let answer: (req: http.IncomingMessage, res: http.ServerResponse, body: string, n: number) => void;

const delivery = (over: Partial<Delivery> = {}): Delivery => ({
  target: { provider: 'codecast', id: 'jx7c6zk', label: null },
  title: 'pinshift: 2 notes on staging',
  body: 'Two notes wait for you. Run pinshift_list.',
  files: [],
  client_id: 'pinshift-round-r1',
  ...over,
});

const ok = (res: http.ServerResponse, json: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(json));
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pinshift-codecast-'));
  tokenFile = join(dir, 'cast-token');
  await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      answer(req, res, body, seen.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  answer = (_req, res) => ok(res, { message_id: 'm1', to_short_id: 'jx7c6zk', from_short_id: 'unknown', cross_user: false, target_live: true, arrives: 'now', auto_owned: false });
});

const adapter = (over: Record<string, unknown> = {}) =>
  createCodecastAdapter({ url: base, token_file: tokenFile, ...over }, { retry_delay_ms: 0 });

describe('codecast adapter', () => {
  test('posts the send the way cast does: token in the body, no sender session', async () => {
    const result = await adapter().deliver(delivery());
    assert.deepEqual(result, { ok: true, detail: 'Sent to codecast session jx7c6zk, arrives now.' });
    assert.equal(seen.length, 1);
    const request = seen[0]!;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/cli/messages/send');
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers.authorization, undefined);
    assert.deepEqual(JSON.parse(request.body), {
      api_token: TOKEN,
      to: 'jx7c6zk',
      name: 'pinshift',
      body: 'Two notes wait for you. Run pinshift_list.',
      client_id: 'pinshift-round-r1',
    });
  });

  test('signs with the configured name and reports when the message arrives', async () => {
    answer = (_req, res) => ok(res, { to_short_id: 'jx7c6zk', arrives: 'when_online' });
    const result = await adapter({ sender_name: 'UI review' }).deliver(delivery());
    assert.equal(JSON.parse(seen[0]!.body).name, 'UI review');
    assert.equal(result.detail, 'Sent to codecast session jx7c6zk, arrives when its machine comes back online.');
  });

  test('an older backend that only says target_live false still reads as queued', async () => {
    answer = (_req, res) => ok(res, { to_short_id: 'jx7c6zk', target_live: false });
    assert.match((await adapter().deliver(delivery())).detail, /arrives when its machine comes back online/);
  });

  test('a run log target is a failure, because nothing reads it', async () => {
    answer = (_req, res) => ok(res, { to_short_id: 'jx7c6zk', arrives: 'never' });
    const result = await adapter().deliver(delivery());
    assert.equal(result.ok, false);
    assert.match(result.detail, /run log/);
  });

  test('retries once when the connection drops, with the same client_id', async () => {
    answer = (req, res, _body, n) => {
      if (n === 1) req.socket.destroy();
      else ok(res, { to_short_id: 'jx7c6zk', arrives: 'now' });
    };
    const result = await adapter().deliver(delivery());
    assert.equal(result.ok, true);
    assert.equal(seen.length, 2);
    assert.equal(JSON.parse(seen[0]!.body).client_id, JSON.parse(seen[1]!.body).client_id);
  });

  test('gives up after the second network failure', async () => {
    answer = (req) => req.socket.destroy();
    const result = await adapter().deliver(delivery());
    assert.deepEqual(result, { ok: false, detail: 'Codecast could not be reached, twice. The notes are saved; send the round again later.' });
    assert.equal(seen.length, 2);
  });

  test('a timeout says so', async () => {
    answer = () => {};
    const result = await adapter({ timeout_ms: 80 }).deliver(delivery());
    assert.equal(result.ok, false);
    assert.match(result.detail, /did not answer within/);
  });

  test('does not retry an answer from the server', async () => {
    answer = (_req, res) => ok(res, { error: 'boom' }, 500);
    const result = await adapter().deliver(delivery());
    assert.equal(seen.length, 1);
    assert.deepEqual(result, { ok: false, detail: 'Codecast answered with an error (HTTP 500): boom' });
  });

  const failures: Array<[string, number, unknown, RegExp]> = [
    ['401', 401, { error: 'Unauthorized' }, /did not accept the cast token/],
    ['a 500 that says the token is bad', 500, { error: 'Authentication failed: invalid token or session' }, /did not accept the cast token/],
    ['a token bound to another machine', 403, { error: 'This token is bound to a different machine. Run `cast auth` on this machine to mint its own.', code: 'FORBIDDEN' }, /Run `cast auth` here/],
    ['404', 404, { error: 'not found', code: 'NOT_FOUND' }, /has no session jx7c6zk that this token can message/],
    ['an unknown session, answered as 500', 500, { error: 'No session found for "jx7c6zk" (you can only message your own sessions)' }, /has no session jx7c6zk/],
    ['an ended session', 500, { error: 'Session jx7c6zk has ended; the message was not sent' }, /has ended/],
    ['an id several sessions share', 500, { error: 'Not sent. jx7 names 2 sessions you can message: a, b. Use the longer id of the one you mean.' }, /matches several codecast sessions/],
    ['413', 413, { error: 'too big' }, /too large for codecast/],
    ['a hosted session over its limit', 500, { error: 'A message to the assistant can be at most 32,000 characters' }, /too large for codecast/],
    ['429', 429, { error: 'slow down', code: 'RATE_LIMITED' }, /rate limiting/],
    ['an answer that is not JSON', 502, '<html>bad gateway</html>', /HTTP 502/],
  ];
  for (const [name, status, payload, expected] of failures) {
    test(`failure sentence: ${name}`, async () => {
      answer = (_req, res) => {
        if (typeof payload === 'string') {
          res.writeHead(status, { 'content-type': 'text/html' });
          res.end(payload);
        } else ok(res, payload, status);
      };
      const result = await adapter().deliver(delivery());
      assert.equal(result.ok, false);
      assert.match(result.detail, expected);
      assert.ok(!result.detail.includes(TOKEN));
    });
  }

  test('the token never shows in a detail, even when the server quotes it back', async () => {
    answer = (_req, res, body) => ok(res, { error: `ArgumentValidationError: ${body} and again ${TOKEN}` }, 500);
    const result = await adapter().deliver(delivery());
    assert.equal(result.ok, false);
    assert.ok(!result.detail.includes(TOKEN), result.detail);
    assert.ok(result.detail.length < 260);
  });

  test('refuses a token file others can read, without sending', async () => {
    const open = join(dir, 'open-token');
    await writeFile(open, TOKEN, { mode: 0o644 });
    await chmod(open, 0o644);
    const result = await createCodecastAdapter({ url: base, token_file: open }).deliver(delivery());
    assert.equal(result.ok, false);
    assert.match(result.detail, /readable by others\. Run: chmod 600/);
    assert.equal(seen.length, 0);
  });

  test('a missing or empty token file is named, and nothing is sent', async () => {
    const missing = await createCodecastAdapter({ url: base, token_file: join(dir, 'nope') }).deliver(delivery());
    assert.match(missing.detail, /does not exist/);
    const empty = join(dir, 'empty');
    await writeFile(empty, '\n', { mode: 0o600 });
    assert.match((await createCodecastAdapter({ url: base, token_file: empty }).deliver(delivery())).detail, /is empty/);
    assert.equal(seen.length, 0);
  });

  test('refuses an empty or oversized message before reading the token', async () => {
    assert.match((await adapter().deliver(delivery({ body: '  ' }))).detail, /empty/);
    assert.match((await adapter().deliver(delivery({ body: 'x'.repeat(CODECAST_MAX_BODY_CHARS + 1) }))).detail, /too large/);
    assert.equal(seen.length, 0);
  });

  test('will not send the token over plain http to another machine', async () => {
    const result = await createCodecastAdapter({ url: 'http://codecast.example.com', token_file: tokenFile }).deliver(delivery());
    assert.deepEqual(result, { ok: false, detail: 'adapters.codecast.url must be https, because the cast token travels in the request.' });
  });
});

describe('codecastSiteUrl', () => {
  test('turns the functions address into the site address, as cast does', () => {
    assert.deepEqual(codecastSiteUrl('https://marvelous-meerkat-539.convex.cloud'), { ok: true, base: 'https://marvelous-meerkat-539.convex.site' });
  });
  test('keeps a self-hosted address and trims the slash', () => {
    assert.deepEqual(codecastSiteUrl('https://cast.example.net/site/'), { ok: true, base: 'https://cast.example.net/site' });
    assert.deepEqual(codecastSiteUrl('http://localhost:3211'), { ok: true, base: 'http://localhost:3211' });
  });
  test('refuses credentials in the address and things that are not addresses', () => {
    assert.equal(codecastSiteUrl('https://user:pw@cast.example.net').ok, false);
    assert.equal(codecastSiteUrl('cast.example.net').ok, false);
  });
});
