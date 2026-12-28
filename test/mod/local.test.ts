// The mod's local half, run under Node against a fake pinshift service. codecast's side (`on`, `$`)
// is a small stand-in written here: the half only needs publish, every and the call events.

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { notes, sites, TOKEN } from './fixtures.ts';

type Hook = ($: unknown, e: Record<string, unknown>) => unknown;
interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: string;
}

const AUTHOR = { id: 'u1', is_author: true };
const seen: Seen[] = [];
const published: Array<{ key: string; value: any }> = [];
const calls = new Map<string, Hook>();
const timers: number[] = [];
const logged: string[] = [];
let start: Hook | undefined;
let service: http.Server;
let dir = '';
let mode: 'ok' | 'redirect' | 'html' = 'ok';
const realError = console.error;

const $ = {
  publish: (key: string, value: unknown) => published.push({ key, value: structuredClone(value) }),
  every: (ms: number) => {
    timers.push(ms);
    return () => undefined;
  },
  after: () => () => undefined,
  device: 'testbox',
  manifest: {},
};

function call(method: string, args: Record<string, unknown>, caller: unknown = AUTHOR): Promise<any> {
  const hook = calls.get(method);
  assert.ok(hook, `no local.call hook for ${method}`);
  return Promise.resolve().then(() => hook($, { method, args, caller }));
}
const last = (key: string) => published.filter((p) => p.key === key).at(-1)?.value;
const posts = () => seen.filter((s) => s.method === 'POST');

before(async () => {
  service = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (mode === 'redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:1/steal' });
        return res.end();
      }
      if (mode === 'html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<html>sign in</html>');
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: 'unauthorized', message: 'Unknown token.' } });
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/api/sites') return send(200, { sites });
      if (url.pathname === '/api/notes') return send(200, { notes: notes.filter((n) => n.site_id === url.searchParams.get('site')), cursor: 1 });
      if (url.pathname === '/api/attach') return send(200, { review_link: 'https://pinshift.example/r/code123', binding: {}, site: {}, script_tag: '' });
      const match = /^\/api\/notes\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);
      if (match && match[2] === 'resolve' && match[1] === 'n_cccccccccc') return send(409, { error: { code: 'conflict', message: `The note is already fixed. (${TOKEN})` } });
      if (match) return send(200, { note: notes.find((n) => n.id === match[1]) });
      send(404, { error: { code: 'not_found', message: 'No such route.' } });
    });
  });
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
  dir = mkdtempSync(join(tmpdir(), 'pinshift-mod-local-'));
  writeFileSync(join(dir, 'token'), `${TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ url: `http://127.0.0.1:${(service.address() as AddressInfo).port}`, token_file: join(dir, 'token') }));
  process.env.PINSHIFT_MOD_CONFIG = join(dir, 'config.json');
  delete process.env.PINSHIFT_URL;
  delete process.env.PINSHIFT_TOKEN_FILE;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));

  // Not a static import: the module's types come from codecast, which this repository does not carry.
  const file = join(dirname(fileURLToPath(import.meta.url)), '../../mod/codecast/local.ts');
  const mod = (await import(pathToFileURL(file).href)) as { register: (on: (event: string, a: unknown, b?: unknown) => void) => void };
  mod.register((event, a, b) => {
    if (event === 'local.start') start = a as Hook;
    else if (event === 'local.call') calls.set((a as { method: string }).method, b as Hook);
  });
});

after(async () => {
  console.error = realError;
  delete process.env.PINSHIFT_MOD_CONFIG;
  service.closeAllConnections();
  await new Promise<void>((resolve) => service.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe('reading pinshift', () => {
  test('on start it reads every site and publishes the list and its state', async () => {
    assert.ok(start);
    await start($, { device: 'testbox' });
    assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), ['GET /api/sites', 'GET /api/notes?site=s_shop', 'GET /api/notes?site=s_docs']);
    assert.ok(seen.every((s) => s.auth === `Bearer ${TOKEN}`));
    assert.deepEqual(last('notes').notes.map((n: { ref: string }) => n.ref), ['pin-shop-13', 'pin-shop-12', 'pin-docs-site-3']);
    assert.equal(last('status').ok, true);
    assert.match(last('status').service, /^127\.0\.0\.1:\d+$/);
    assert.deepEqual(timers, [15000], 'and reads again every 15 seconds');
  });

  test('an unchanged list is not published again', async () => {
    const before = published.length;
    assert.deepEqual(await call('refresh', {}), { ok: true });
    assert.equal(published.length, before);
  });

  test('a whole note is answered to its caller and not published', async () => {
    const detail = await call('note', { ref: 'PIN-shop-12' });
    assert.equal(detail.ref, 'pin-shop-12');
    assert.equal(detail.thread[0].body, 'Still wrong on mobile');
    assert.equal(seen.at(-1)?.url, '/api/notes/n_aaaaaaaaaa');
    assert.ok(!JSON.stringify(published).includes('Still wrong on mobile'));
  });
});

describe('acting on a note', () => {
  test('claim, release, reply and resolve go to the note behind the name', async () => {
    seen.length = 0;
    assert.deepEqual(await call('claim', { ref: 'pin-shop-12', session: 'codecast:sess-1' }), { ok: true });
    await call('release', { ref: 'pin-shop-13' });
    await call('reply', { ref: 'pin-shop-12', body: '  On it  ' });
    await call('resolve', { ref: 'pin-shop-13', summary: 'Added 16px above the total', commit: 'abc1234', session: 'codecast:sess-1' });
    assert.deepEqual(posts().map((s) => [s.url, JSON.parse(s.body)]), [
      ['/api/notes/n_aaaaaaaaaa/claim', { session: { provider: 'codecast', id: 'sess-1', label: null } }],
      ['/api/notes/n_bbbbbbbbbb/release', {}],
      ['/api/notes/n_aaaaaaaaaa/reply', { body: 'On it' }],
      ['/api/notes/n_bbbbbbbbbb/resolve', { summary: 'Added 16px above the total', commit: 'abc1234', session: { provider: 'codecast', id: 'sess-1', label: null } }],
    ]);
  });

  test('a review link is asked for with the session and page, and only an http link comes back', async () => {
    seen.length = 0;
    assert.deepEqual(await call('link', { site: 's_shop', session: 'codecast:sess-1', url: 'https://staging.shop.example/cart' }), { review_link: 'https://pinshift.example/r/code123' });
    assert.deepEqual(JSON.parse(posts()[0]?.body ?? '{}'), { site: 's_shop', session: { provider: 'codecast', id: 'sess-1', label: null }, url: 'https://staging.shop.example/cart' });
    assert.ok(!JSON.stringify(published).includes('code123'), 'the link is never published');
    await assert.rejects(call('link', { site: 's_gone', session: 'codecast:sess-1' }), /no such site/);
    await assert.rejects(call('link', { site: 's_shop', session: 'nonsense' }), /needs the session/);
  });

  test('bad input is refused before anything is sent', async () => {
    seen.length = 0;
    await assert.rejects(call('reply', { ref: 'pin-shop-12', body: '   ' }), /The reply is empty/);
    await assert.rejects(call('reply', { ref: 'pin-shop-12', body: 'x'.repeat(8001) }), /longer than 8000/);
    await assert.rejects(call('resolve', { ref: 'pin-shop-13', summary: '' }), /The summary is empty/);
    await assert.rejects(call('resolve', { ref: 'pin-shop-13', summary: 'x', commit: '$(rm -rf ~)' }), /must be a commit hash/);
    assert.equal(posts().length, 0);
  });

  test('a name pinshift does not know, or a draft, is refused', async () => {
    await assert.rejects(call('claim', { ref: 'pin-shop-999' }), /Pinshift has no note pin-shop-999/);
    await assert.rejects(call('claim', { ref: 'pin-docs-site-4' }), /Pinshift has no note/);
    await assert.rejects(call('claim', {}), /Pinshift has no note/);
  });

  test('what the service refuses comes back as its sentence, without the token', async () => {
    await assert.rejects(call('resolve', { ref: 'pin-docs-site-3', summary: 'x' }), (err: Error) => err.message === 'The note is already fixed. ([token])');
  });
});

describe('who may call', () => {
  test('only the author: a teammate of a shared mod and a call with no caller are refused, with nothing sent', async () => {
    seen.length = 0;
    for (const method of ['refresh', 'note', 'claim', 'release', 'reply', 'resolve', 'link']) {
      const args = { ref: 'pin-shop-12', body: 'x', summary: 'x', site: 's_shop', session: 'codecast:sess-1' };
      await assert.rejects(call(method, args, { id: 'u2', is_author: false }), /Only the person who installed/, method);
      await assert.rejects(call(method, args, null), /Only the person who installed/, method);
    }
    assert.equal(seen.length, 0);
  });
});

describe('when pinshift cannot be read', () => {
  test('a refused token, a redirect and a non-JSON answer each give a sentence, and the state says so', async () => {
    writeFileSync(join(dir, 'token'), `ps_a_${'Qq7'.repeat(12)}\n`, { mode: 0o600 });
    await assert.rejects(call('refresh', {}), /refused the token/);
    assert.equal(last('status').ok, false);
    assert.match(last('status').error, /refused the token/);
    writeFileSync(join(dir, 'token'), `${TOKEN}\n`, { mode: 0o600 });

    mode = 'redirect';
    seen.length = 0;
    await assert.rejects(call('refresh', {}), /could not be reached/);
    assert.equal(seen.length, 1, 'the redirect is not followed, so the token goes nowhere else');
    mode = 'html';
    await assert.rejects(call('refresh', {}), /not JSON/);
    mode = 'ok';
  });

  test('a token file others can read stops everything', async () => {
    chmodSync(join(dir, 'token'), 0o644);
    seen.length = 0;
    await assert.rejects(call('claim', { ref: 'pin-shop-12' }), /readable by other users/);
    assert.equal(seen.length, 0);
    chmodSync(join(dir, 'token'), 0o600);
    await call('refresh', {});
    assert.equal(last('status').ok, true);
  });

  test('a missing config file is reported with what to write', async () => {
    process.env.PINSHIFT_MOD_CONFIG = join(dir, 'missing.json');
    await assert.rejects(call('refresh', {}), /is not set up on this machine/);
    assert.equal(last('status').service, null);
    process.env.PINSHIFT_MOD_CONFIG = join(dir, 'config.json');
    await call('refresh', {});
  });

  test('the token is in nothing that was published, answered or logged', () => {
    const everything = JSON.stringify(published) + logged.join('\n');
    assert.ok(!everything.includes(TOKEN));
    assert.ok(!everything.includes('Qq7Qq7'));
  });
});
