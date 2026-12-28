import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import type { AttachResponse, BootstrapResponse, CreateTokenResponse, NoteResponse, SendRoundResponse, SiteResponse } from '../../src/shared/api.ts';
import { createGateway } from '../../src/gateway/index.ts';
import type { Gateway } from '../../src/gateway/index.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { PNG, noteInput } from '../helpers.ts';

const SITE = 'https://shop.example.com';
let s: TestService;
let dir: string;
let key: string;
let gateway: Gateway;

const signedIn = (request: Request) => ((request.headers.get('cookie') ?? '').includes('who=ann') ? { name: 'Ann Ögren' } : null);
const make = (over: Partial<Parameters<typeof createGateway>[0]> = {}): Gateway => createGateway({ token: key, service: s.url, login: signedIn, site: (host) => (host === 'shop.example.com' ? s.site.id : null), ...over });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pinshift-gateway-'));
  writeFileSync(join(dir, 'pinshift.js'), '/* overlay */');
  s = await startTestService({ origins: [SITE], mode: 'production', access: 'login', overlayPath: join(dir, 'pinshift.js') });
  key = (await s.api<CreateTokenResponse>('POST', '/api/tokens', { token: s.adminToken, body: { kind: 'gateway', name: 'shop' } })).json.secret;
  assert.match(key, /^ps_g_/);
  gateway = make();
});
after(async () => {
  await s.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  method?: string;
  body?: unknown;
  origin?: string | null;
  cookie?: string | null;
  headers?: Record<string, string>;
  via?: Gateway;
}
async function call(path: string, c: Call = {}): Promise<Response> {
  const method = c.method ?? 'GET';
  const headers = new Headers(c.headers);
  if (c.cookie !== null) headers.set('cookie', c.cookie ?? 'who=ann; session=secret');
  const origin = c.origin === undefined ? (method === 'GET' ? null : SITE) : c.origin;
  if (origin) headers.set('origin', origin);
  let body: string | Uint8Array<ArrayBuffer> | undefined;
  if (c.body instanceof Uint8Array) body = new Uint8Array(c.body);
  else if (c.body !== undefined) {
    body = JSON.stringify(c.body);
    headers.set('content-type', 'application/json');
  }
  const answer = await (c.via ?? gateway).handle(new Request(SITE + path, { method, headers, ...(body !== undefined ? { body } : {}) }));
  assert.ok(answer, 'the gateway answers its own addresses');
  return answer;
}

test('every other address of the site is left alone', async () => {
  for (const path of ['/', '/pricing', '/_pinshiftx', '/a/_pinshift/']) assert.equal(await gateway.handle(new Request(SITE + path, { headers: { cookie: 'who=ann' } })), null, path);
});

test('someone who is not signed in gets no script, no tag and no answer', async () => {
  assert.equal(await gateway.tag(new Request(SITE)), null);
  assert.equal((await call('/_pinshift/page', { cookie: null })).status, 204);
  assert.equal((await call('/_pinshift/', { cookie: null })).status, 403);
  for (const path of ['/_pinshift/pinshift.js', '/_pinshift/api/overlay/bootstrap', `/_pinshift/files/${'0'.repeat(32)}`]) assert.equal((await call(path, { cookie: null })).status, 401, path);
  assert.equal((await call('/_pinshift/api/notes', { cookie: null, method: 'POST', body: noteInput() })).status, 401);
});

test('a signed-in reviewer gets the tag and the script', async () => {
  const tag = await gateway.tag(new Request(`${SITE}/pricing`, { headers: { cookie: 'who=ann' } }));
  assert.equal(tag, `<script src="/_pinshift/pinshift.js" data-site="${s.site.id}" async></script>`);
  assert.equal(await (await call('/_pinshift/page')).text(), tag);
  const script = await call('/_pinshift/pinshift.js');
  assert.equal(script.status, 200);
  assert.equal(await script.text(), '/* overlay */');
  assert.equal(script.headers.get('cache-control'), 'private, no-cache');
  assert.equal(script.headers.get('access-control-allow-origin'), null);
  assert.equal((await call('/_pinshift/pinshift.js', { headers: { 'if-none-match': script.headers.get('etag') ?? '' } })).status, 304);
});

test('opening the address leads back to a page of the same site only', async () => {
  const to = async (query: string) => (await call(`/_pinshift/${query}`)).headers.get('location');
  assert.equal(await to(''), `${SITE}/#pinshift=show`);
  assert.equal((await call('/_pinshift/')).headers.get('clear-site-data'), '"cache"', 'copies without the overlay are dropped');
  assert.equal(await to('?to=%2Fpricing%3Fa%3D1%23plans'), `${SITE}/pricing?a=1#plans&pinshift=show`);
  assert.equal(await to(`?to=${encodeURIComponent(`${SITE}/cart`)}`), `${SITE}/cart#pinshift=show`);
  for (const bad of ['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)', `blob:${SITE}/x`, '/_pinshift/', '/_pinshift']) assert.equal(await to(`?to=${encodeURIComponent(bad)}`), `${SITE}/#pinshift=show`, bad);
});

test('a round goes straight to the session, also on a production site', async () => {
  const attached = await s.api<AttachResponse>('POST', '/api/attach', { token: s.agentToken, body: { site: s.site.id, session: { provider: 't3', id: 'thread-9' } } });
  assert.equal(attached.status, 200);
  const boot = (await (await call(`/_pinshift/api/overlay/bootstrap?site=${s.site.id}`)).json()) as BootstrapResponse;
  assert.equal(boot.reviewer.name, 'Ann Ögren');
  assert.equal(boot.confirm, false);
  assert.equal(boot.confirm_url, null);
  assert.equal(boot.renew_url, `${SITE}/_pinshift/`);

  const { note } = (await (await call('/_pinshift/api/notes', { method: 'POST', body: noteInput() })).json()) as NoteResponse;
  assert.equal(note.author, 'Ann Ögren');
  const shot = await call(`/_pinshift/api/notes/${note.id}/screenshots?role=element&w=10&h=10`, { method: 'POST', body: PNG, headers: { 'content-type': 'image/png' } });
  assert.equal(shot.status, 201);
  const url = ((await shot.json()) as NoteResponse).note.attachments[0]!.url;
  assert.ok(url.startsWith(`${SITE}/_pinshift/files/`));
  assert.match(new URL(url).pathname, /^\/_pinshift\/files\/[0-9a-f]{32}$/);
  const file = await call(new URL(url).pathname);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.match(file.headers.get('cache-control') ?? '', /immutable/);
  const gone = await call(`/_pinshift/files/${'0'.repeat(32)}`);
  assert.equal(gone.status, 404);
  assert.equal(gone.headers.get('cache-control'), 'no-store', 'a failure is not kept');
  assert.match(file.headers.get('content-security-policy') ?? '', /sandbox/);

  const sent = (await (await call('/_pinshift/api/rounds', { method: 'POST', body: { site: s.site.id, note_ids: [note.id] } })).json()) as SendRoundResponse;
  assert.equal(sent.confirm_url, null);
  assert.equal(sent.notes[0]!.status, 'open');
  assert.equal(s.deliveries.at(-1)?.target.id, 'thread-9');
  // The agent reads the picture from the service, where it can reach it.
  const seen = await s.api<NoteResponse>('GET', `/api/notes/${note.id}`, { token: s.agentToken });
  assert.ok(seen.json.note.attachments[0]!.url.startsWith(`${s.url}/files/`));
});

test('only pages of the site can change anything', async () => {
  for (const origin of [null, 'https://evil.example', 'null', 'http://shop.example.com']) assert.equal((await call('/_pinshift/api/notes', { method: 'POST', body: noteInput(), origin })).status, 403, String(origin));
});

test('nothing but the calls of the overlay passes', async () => {
  for (const [method, path] of [
    ['GET', '/api/notes'],
    ['GET', '/api/wait'],
    ['GET', '/api/sites'],
    ['GET', '/api/tokens'],
    ['POST', '/api/tokens'],
    ['POST', '/api/links'],
    ['POST', '/api/attach'],
    ['POST', '/api/notes/n_1/claim'],
    ['POST', '/api/notes/n_1/resolve'],
    ['POST', '/mcp'],
    ['GET', '/health'],
    ['GET', '/r/abc'],
    ['GET', '/renew'],
    ['GET', '/confirm/abc'],
    ['GET', '/files/..%2f..%2fetc'],
    ['GET', '/api/overlay/../sites'],
  ] as const) {
    assert.equal((await call(`/_pinshift${path}`, { method, ...(method === 'POST' ? { body: {} } : {}) })).status, 404, `${method} ${path}`);
  }
});

test('the service sees the key and the name, never a cookie of the site', async () => {
  const seen: Array<{ path: string; headers: Headers }> = [];
  const spy = make({
    service: async (path, init) => {
      seen.push({ path, headers: new Headers(init.headers) });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'a=b', 'access-control-allow-origin': '*' } });
    },
  });
  const answer = await call('/_pinshift/api/overlay/bootstrap?site=x', { via: spy, headers: { authorization: 'Bearer mine', 'x-pinshift-site': 'other', 'x-pinshift-reviewer': 'Boss', 'cf-access-jwt-assertion': 'jwt' } });
  assert.equal(answer.headers.get('set-cookie'), null);
  assert.equal(answer.headers.get('access-control-allow-origin'), null);
  assert.deepEqual([...seen[0]!.headers].map(([k]) => k).sort(), ['authorization', 'x-pinshift-origin', 'x-pinshift-reviewer', 'x-pinshift-site']);
  assert.equal(seen[0]!.headers.get('authorization'), `Bearer ${key}`);
  assert.equal(seen[0]!.headers.get('x-pinshift-site'), s.site.id);
  assert.equal(seen[0]!.headers.get('x-pinshift-reviewer'), 'Ann%20%C3%96gren');
});

test('a broken part never looks like an ended sign-in, and never breaks a page', async () => {
  assert.equal((await call('/_pinshift/pinshift.js', { via: make({ service: 'http://127.0.0.1:9' }) })).status, 502);
  assert.equal((await call('/_pinshift/api/overlay/bootstrap', { via: make({ token: 'ps_g_wrong' }) })).status, 502);
  const broken = make({ login: () => Promise.reject(new Error('down')) });
  assert.equal((await call('/_pinshift/', { via: broken })).status, 503);
  assert.equal((await call('/_pinshift/page', { via: broken })).status, 204);
  assert.equal(await broken.tag(new Request(SITE)), null);
  const elsewhere = await gateway.handle(new Request('https://other.example.com/_pinshift/pinshift.js', { headers: { cookie: 'who=ann' } }));
  assert.equal(elsewhere?.status, 401, 'a host that is no site');
});

// ---------- the token itself, against the service ----------

const vouch = (over: Record<string, string> = {}): Record<string, string> => ({ 'x-pinshift-site': s.site.id, 'x-pinshift-origin': SITE, 'x-pinshift-reviewer': 'Ann', ...over });

test('a gateway token can do what a reviewer can, for a site and origin it names', async () => {
  const boot = '/api/overlay/bootstrap';
  assert.equal((await s.api('GET', boot, { token: key, headers: vouch() })).status, 200);
  assert.equal((await s.api('GET', boot, { token: key, headers: vouch({ 'x-pinshift-origin': 'https://evil.example' }) })).status, 403);
  assert.equal((await s.api('GET', boot, { token: key, headers: vouch({ 'x-pinshift-site': 'nope' }) })).status, 404);
  for (const missing of ['x-pinshift-site', 'x-pinshift-origin', 'x-pinshift-reviewer']) assert.equal((await s.api('GET', boot, { token: key, headers: vouch({ [missing]: '' }) })).status, 400, missing);
  assert.equal((await s.api('GET', boot, { token: key, headers: vouch({ 'x-pinshift-reviewer': '%E0%A4%A' }) })).status, 400);
  for (const [method, path] of [['GET', '/api/notes'], ['GET', '/api/sites'], ['POST', '/api/attach'], ['POST', '/api/tokens'], ['POST', '/mcp']] as const) assert.equal((await s.api(method, path, { token: key, headers: vouch(), ...(method === 'POST' ? { body: {} } : {}) })).status, 403, `${method} ${path}`);
});

test('a gateway token tied to one site cannot name another', async () => {
  const other = (await s.api<SiteResponse>('POST', '/api/sites', { token: s.adminToken, body: { name: 'blog', origins: ['https://blog.example.com'] } })).json;
  assert.equal(other.site.access, 'login', 'sign-in is the default for a site on the web');
  assert.match(other.script_tag, /src="\/_pinshift\/pinshift\.js"/);
  const own = (await s.api<CreateTokenResponse>('POST', '/api/tokens', { token: s.adminToken, body: { kind: 'gateway', name: 'blog', site: 'blog' } })).json.secret;
  assert.equal((await s.api('GET', '/api/overlay/bootstrap', { token: own, headers: vouch() })).status, 403);
  assert.equal((await s.api('GET', '/api/overlay/bootstrap', { token: own, headers: vouch({ 'x-pinshift-site': 'blog', 'x-pinshift-origin': 'https://blog.example.com' }) })).status, 200);
});

test('a site with a sign-in hands out its own address, not a secret', async () => {
  const attached = (await s.api<AttachResponse>('POST', '/api/attach', { token: s.agentToken, body: { site: 'blog', url: 'https://blog.example.com/a?b=1', session: { provider: 't3', id: 'x' } } })).json;
  assert.equal(attached.review_link, 'https://blog.example.com/_pinshift/?to=%2Fa%3Fb%3D1');
  const local = (await s.api<SiteResponse>('POST', '/api/sites', { token: s.adminToken, body: { name: 'dev', origins: ['http://localhost:5173', 'http://127.0.0.1:5173'] } })).json;
  assert.equal(local.site.access, 'link', 'a site on this machine has no sign-in to stand behind');
});

test('a site that also runs on this machine signs in on the web and goes by link here', async () => {
  const made = (await s.api<SiteResponse>('POST', '/api/sites', { token: s.adminToken, body: { name: 'mixed', origins: ['http://localhost:3000', 'https://mixed.example.com'] } })).json;
  assert.equal(made.site.access, 'login');
  assert.ok(made.script_tag.includes(`src="${s.url}/pinshift.js"`), 'the only tag it needs is the local one');
  const link = async (url?: string) => (await s.api<{ review_link: string }>('POST', '/api/links', { token: s.adminToken, body: { site: 'mixed', ...(url ? { url } : {}) } })).json.review_link;
  assert.equal(await link(), 'https://mixed.example.com/_pinshift/');
  assert.ok((await link('http://localhost:3000/a')).startsWith(`${s.url}/r/`));
});

test('a site on review links takes nothing from a gateway, and switching to a sign-in ends its links', async () => {
  await s.api('POST', '/api/sites', { token: s.adminToken, body: { name: 'bank', origins: ['https://bank.example.com'], mode: 'production', access: 'link' } });
  const named = vouch({ 'x-pinshift-site': 'bank', 'x-pinshift-origin': 'https://bank.example.com' });
  const viaGateway = async () => (await s.api('GET', '/api/overlay/bootstrap', { token: key, headers: named })).status;
  assert.equal(await viaGateway(), 403);

  const { review_link } = (await s.api<{ review_link: string }>('POST', '/api/links', { token: s.adminToken, body: { site: 'bank', url: 'https://bank.example.com/' } })).json;
  const opened = await fetch(review_link, { redirect: 'manual' });
  const page = /#pinshift=(ps_r_[\w-]+)/.exec(opened.headers.get('location') ?? '')?.[1];
  assert.ok(page);
  const asPage = async () => (await s.api('GET', '/api/overlay/bootstrap', { token: page, headers: { origin: 'https://bank.example.com' } })).status;
  assert.equal(await asPage(), 200);

  await s.api('PATCH', '/api/sites/bank', { token: s.adminToken, body: { access: 'login' } });
  assert.equal(await viaGateway(), 200);
  assert.equal(await asPage(), 401);
  assert.notEqual((await fetch(review_link, { redirect: 'manual' })).status, 302);
});

test('revoking the token of a gateway also ends the streams that are open', async () => {
  const made = (await s.api<CreateTokenResponse>('POST', '/api/tokens', { token: s.adminToken, body: { kind: 'gateway', name: 'short', site: s.site.id } })).json;
  const own = make({ token: made.secret });
  const reader = (await call('/_pinshift/api/events', { via: own })).body!.getReader();
  await reader.read();
  await s.api('DELETE', `/api/tokens/${made.token.id}`, { token: s.adminToken });
  await call('/_pinshift/api/notes', { method: 'POST', body: noteInput() });
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += new TextDecoder().decode(value);
  }
  assert.ok(!rest.includes('note.created'), rest);
});
