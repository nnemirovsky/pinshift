import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import type { ApiError, CreateTokenResponse } from '../../src/shared/api.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { ORIGIN } from '../helpers.ts';

let s: TestService;
let dir: string;
let overlay: string;
const PREVIEW = 'https://pr-12.example.pages.dev';

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pinshift-overlay-'));
  overlay = join(dir, 'pinshift.js');
  s = await startTestService({ origins: [ORIGIN, 'https://*.example.pages.dev'], overlayPath: overlay });
  await s.api('POST', '/api/sites', { token: s.adminToken, body: { name: 'other', origins: ['https://other.example.com'] } });
});
after(async () => {
  await s.close();
  rmSync(dir, { recursive: true, force: true });
});

function preflight(path: string, origin: string, method = 'POST'): Promise<Response> {
  return fetch(s.url + path, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': 'authorization, content-type' } });
}

test('preflight is answered for an origin registered on any site, and for no other', async () => {
  for (const origin of [ORIGIN, PREVIEW, 'https://other.example.com']) {
    const ok = await preflight('/api/notes', origin);
    assert.equal(ok.status, 204, origin);
    assert.equal(ok.headers.get('access-control-allow-origin'), origin);
    assert.match(ok.headers.get('access-control-allow-headers') ?? '', /authorization/);
    assert.match(ok.headers.get('access-control-allow-headers') ?? '', /x-pinshift-session/);
    assert.match(ok.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.equal(ok.headers.get('access-control-allow-credentials'), null, 'cookies are never part of it');
    assert.equal(ok.headers.get('vary'), 'Origin');
  }
  for (const origin of ['https://evil.example', 'https://example.pages.dev', 'https://a.b.example.pages.dev.evil.example', 'null']) {
    const no = await preflight('/api/notes', origin);
    assert.equal(no.status, 403, origin);
    assert.equal(no.headers.get('access-control-allow-origin'), null);
  }
  // The pages and the MCP endpoint are not for cross-origin scripts at all.
  for (const path of ['/mcp', '/confirm/c_x', '/renew', '/r/code']) {
    const no = await preflight(path, ORIGIN);
    assert.equal(no.status, 403, path);
    assert.equal(no.headers.get('access-control-allow-origin'), null);
  }
});

test('a reviewer call is allowed from the origins of its own site only', async () => {
  for (const origin of [ORIGIN, PREVIEW]) {
    const ok = await fetch(`${s.url}/api/overlay/bootstrap`, { headers: { authorization: `Bearer ${s.reviewerToken}`, origin } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), origin);
    assert.equal(ok.headers.get('access-control-allow-credentials'), null);
  }
  // Registered, but on another site.
  const foreign = await fetch(`${s.url}/api/overlay/bootstrap`, { headers: { authorization: `Bearer ${s.reviewerToken}`, origin: 'https://other.example.com' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  assert.match(((await foreign.json()) as ApiError).error.message, /not one of the origins of the site/);

  const evil = await fetch(`${s.url}/api/notes`, { method: 'POST', headers: { authorization: `Bearer ${s.reviewerToken}`, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
});

test('an agent token is never readable from a page, and a refusal is readable from a registered one', async () => {
  const agent = await fetch(`${s.url}/api/notes`, { headers: { authorization: `Bearer ${s.agentToken}`, origin: ORIGIN } });
  assert.equal(agent.headers.get('access-control-allow-origin'), null);

  const expired = await fetch(`${s.url}/api/overlay/bootstrap`, { headers: { authorization: 'Bearer ps_r_gone', origin: ORIGIN } });
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get('access-control-allow-origin'), ORIGIN, 'the overlay can read why it was refused');
  const elsewhere = await fetch(`${s.url}/api/overlay/bootstrap`, { headers: { authorization: 'Bearer ps_r_gone', origin: 'https://evil.example' } });
  assert.equal(elsewhere.headers.get('access-control-allow-origin'), null);
});

test('a wildcard origin covers one label and nothing else', async () => {
  const bad = await s.api<ApiError>('POST', '/api/sites', { token: s.adminToken, body: { name: 'wild', origins: ['https://*.dev'] } });
  assert.equal(bad.status, 400);
  const worse = await s.api<ApiError>('POST', '/api/sites', { token: s.adminToken, body: { name: 'wild', origins: ['*'] } });
  assert.equal(worse.status, 400);
  const path = await s.api<ApiError>('POST', '/api/sites', { token: s.adminToken, body: { name: 'wild', origins: ['https://example.com/path'] } });
  assert.equal(path.status, 400);
  const token = (await s.api<CreateTokenResponse>('POST', '/api/tokens', { token: s.adminToken, body: { kind: 'reviewer', name: 'r', site: 'test' } })).json.secret;
  const deep = await fetch(`${s.url}/api/overlay/bootstrap`, { headers: { authorization: `Bearer ${token}`, origin: 'https://a.b.example.pages.dev' } });
  assert.equal(deep.status, 403);
});

test('/pinshift.js says clearly when it is not built, then serves the bundle with an ETag', async () => {
  const missing = await fetch(`${s.url}/pinshift.js`);
  assert.equal(missing.status, 503);
  assert.match(((await missing.json()) as ApiError).error.message, /not built yet\. Run `npm run build`/);
  assert.equal(missing.headers.get('access-control-allow-origin'), '*');
  assert.equal(((await (await fetch(`${s.url}/health`)).json()) as { overlay: boolean }).overlay, false);

  writeFileSync(overlay, 'console.log("overlay v1");\n');
  const first = await fetch(`${s.url}/pinshift.js`, { headers: { origin: 'https://anything.example' } });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), 'console.log("overlay v1");\n');
  assert.equal(first.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.equal(first.headers.get('access-control-allow-origin'), '*');
  assert.equal(first.headers.get('access-control-allow-credentials'), null);
  assert.equal(first.headers.get('set-cookie'), null);
  const etag = first.headers.get('etag') as string;
  assert.match(etag, /^"[0-9a-f]{32}"$/);

  const cached = await fetch(`${s.url}/pinshift.js`, { headers: { 'if-none-match': etag } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '');

  writeFileSync(overlay, 'console.log("overlay v2, longer");\n');
  const second = await fetch(`${s.url}/pinshift.js`, { headers: { 'if-none-match': etag } });
  assert.equal(second.status, 200);
  assert.notEqual(second.headers.get('etag'), etag);
  assert.equal(((await (await fetch(`${s.url}/health`)).json()) as { overlay: boolean }).overlay, true);

  const pre = await fetch(`${s.url}/pinshift.js`, { method: 'OPTIONS', headers: { origin: 'https://anything.example', 'access-control-request-method': 'GET' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
});
