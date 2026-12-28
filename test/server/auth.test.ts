import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { ROUTES } from '../../src/shared/api.ts';
import type { ApiError, BootstrapResponse, CreateTokenResponse, ListNotesResponse, ListSitesResponse, SiteResponse } from '../../src/shared/api.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { draft, sendRound } from '../helpers.ts';

let s: TestService;
let other: SiteResponse['site'];
let otherReviewer: string;

before(async () => {
  s = await startTestService();
  other = (await s.api<SiteResponse>('POST', '/api/sites', { token: s.adminToken, body: { name: 'other', origins: ['https://other.example.com'] } })).json.site;
  otherReviewer = (await s.api<CreateTokenResponse>('POST', '/api/tokens', { token: s.adminToken, body: { kind: 'reviewer', name: 'outsider', site: 'other' } })).json.secret;
});
after(() => s.close());

function fill(path: string): string {
  return path.replace(':id', 'n_missing').replace(':code', 'nope');
}

test('every route that needs a token refuses a call without one, and a wrong one', async () => {
  for (const [name, route] of Object.entries(ROUTES)) {
    if (route.who === 'public') continue;
    const none = await s.api<ApiError>(route.method, fill(route.path));
    assert.equal(none.status, 401, `${name} without a token`);
    assert.equal(none.json.error.code, 'unauthorized');
    assert.match(none.json.error.message, /Authorization: Bearer/);
    const wrong = await s.api<ApiError>(route.method, fill(route.path), { token: 'ps_a_not-a-real-token' });
    assert.equal(wrong.status, 401, `${name} with a wrong token`);
  }
});

test('a token only does what its kind may do', async () => {
  for (const [name, route] of Object.entries(ROUTES)) {
    if (route.who === 'agent') {
      const r = await s.api<ApiError>(route.method, fill(route.path), { token: s.reviewerToken, ...(route.method === 'GET' ? {} : { body: {} }) });
      assert.equal(r.status, 403, `${name} with a reviewer token`);
      assert.match(r.json.error.message, /needs an agent token/);
    }
    if (route.who === 'admin') {
      for (const token of [s.reviewerToken, s.agentToken]) {
        const denied: { status: number; json: ApiError } = await s.api<ApiError>(route.method, fill(route.path), { token, ...(route.method === 'GET' ? {} : { body: {} }) });
        assert.equal(denied.status, 403, `${name} without an admin token`);
        assert.match(denied.json.error.message, /needs an admin token/);
      }
    }
  }
  // An agent token passes on reviewer routes, an admin token everywhere.
  assert.equal((await s.api('GET', `/api/overlay/bootstrap?site=${s.site.id}`, { token: s.agentToken })).status, 200);
  assert.equal((await s.api('GET', '/api/tokens', { token: s.adminToken })).status, 200);
  assert.equal((await s.api('GET', '/api/notes', { token: s.adminToken })).status, 200);
});

test('a reviewer token only reaches its own site', async () => {
  const mine = await draft(s);
  const sent = await sendRound(s);
  const sentId = (sent.notes[0] as { id: string }).id;

  const boot = await s.api<BootstrapResponse>('GET', '/api/overlay/bootstrap', { token: otherReviewer });
  assert.equal(boot.status, 200);
  assert.equal(boot.json.site.id, other.id);
  assert.deepEqual(boot.json.notes, []);

  const cross = await s.api<ApiError>('GET', `/api/overlay/bootstrap?site=${s.site.id}`, { token: otherReviewer });
  assert.equal(cross.status, 403);
  assert.match(cross.json.error.message, /belongs to the site "other"/);

  for (const [method, path, body] of [
    ['GET', `/api/notes/${mine.id}`, undefined],
    ['GET', `/api/notes/${sentId}`, undefined],
    ['PATCH', `/api/notes/${mine.id}`, { comment: 'hijacked' }],
    ['DELETE', `/api/notes/${mine.id}`, undefined],
    ['POST', `/api/notes/${sentId}/messages`, { body: 'hello' }],
    ['POST', `/api/notes/${sentId}/accept`, undefined],
    ['POST', `/api/notes/${sentId}/reopen`, { comment: 'x' }],
    ['POST', `/api/notes/${mine.id}/screenshots`, undefined],
  ] as const) {
    const r = await s.api(method, path, { token: otherReviewer, ...(body ? { body } : {}) });
    assert.equal(r.status, 404, `${method} ${path} from another site`);
  }
  const round = await s.api<ApiError>('POST', '/api/rounds', { token: otherReviewer, body: { site: s.site.id, note_ids: [mine.id] } });
  assert.equal(round.status, 403);
  const events = await s.api('GET', `/api/events?site=${s.site.id}`, { token: otherReviewer });
  assert.equal(events.status, 403);
});

test('an agent token tied to a site stays on it', async () => {
  await sendRound(s);
  const scoped = (await s.api<CreateTokenResponse>('POST', '/api/tokens', { token: s.adminToken, body: { kind: 'agent', name: 'scoped', site: 'other' } })).json.secret;
  const notes = await s.api<ListNotesResponse>('GET', '/api/notes?status=all', { token: scoped });
  assert.deepEqual(notes.json.notes, []);
  const sites = await s.api<ListSitesResponse>('GET', '/api/sites', { token: scoped });
  assert.deepEqual(sites.json.sites.map((x) => x.name), ['other']);
  assert.equal((await s.api('GET', `/api/notes?site=${s.site.id}`, { token: scoped })).status, 403);
});

test('tokens are stored as hashes, shown once, and can be revoked', async () => {
  const made = await s.api<CreateTokenResponse>('POST', '/api/tokens', { token: s.adminToken, body: { kind: 'agent', name: 'ci' } });
  assert.equal(made.status, 201);
  assert.match(made.json.secret, /^ps_a_/);
  assert.equal((await s.api('GET', '/api/notes', { token: made.json.secret })).status, 200);

  const listed = await s.api<{ tokens: Array<Record<string, unknown>> }>('GET', '/api/tokens', { token: s.adminToken });
  assert.ok(listed.json.tokens.some((t) => t.id === made.json.token.id));
  assert.ok(!JSON.stringify(listed.json).includes(made.json.secret), 'the list never shows a secret');
  assert.ok(!listed.json.tokens.some((t) => 'hash' in t || 'secret' in t));

  const db = new DatabaseSync(join(s.dataDir, 'pinshift.db'), { readOnly: true });
  const dump = JSON.stringify(db.prepare('select * from tokens').all()) + JSON.stringify(db.prepare('select * from links').all()) + JSON.stringify(db.prepare('select * from reviewer_sessions').all());
  db.close();
  for (const secret of [made.json.secret, s.adminToken, s.agentToken, s.reviewerToken, s.reviewerCookie.split('=')[1] as string, s.reviewLink.split('/r/')[1] as string]) {
    assert.ok(secret.length > 20);
    assert.ok(!dump.includes(secret), 'no secret is stored in the clear');
  }

  for (const kind of ['admin', 'agent']) {
    const path = join(s.dataDir, `${kind}-token`);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, 'utf8').trim(), kind === 'admin' ? s.adminToken : s.agentToken);
  }

  assert.equal((await s.api('DELETE', `/api/tokens/${made.json.token.id}`, { token: s.adminToken })).status, 200);
  assert.equal((await s.api('GET', '/api/notes', { token: made.json.secret })).status, 401);
  assert.equal((await s.api('DELETE', '/api/tokens/t_missing', { token: s.adminToken })).status, 404);
});

test('an expired page token is refused with what to do', async () => {
  const entry = await fetch(s.reviewLink, { redirect: 'manual' });
  const token = /#pinshift=(.+)$/.exec(entry.headers.get('location') ?? '')?.[1] as string;
  assert.equal((await s.api('GET', '/api/overlay/bootstrap', { token })).status, 200);
  const db = new DatabaseSync(join(s.dataDir, 'pinshift.db'));
  db.prepare("update tokens set expires_at = '2020-01-01T00:00:00.000Z' where expires_at = (select max(expires_at) from tokens)").run();
  db.close();
  const r = await s.api<ApiError>('GET', '/api/overlay/bootstrap', { token });
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /expired\. Open the review link again/);
});

test('unknown addresses and wrong methods say so', async () => {
  assert.equal((await s.api('GET', '/api/nothing')).status, 404);
  const wrong = await fetch(`${s.url}/api/rounds`, { method: 'DELETE' });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST, GET');
  const health = await s.api<{ ok: boolean; version: string }>('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.match(health.json.version, /^\d+\.\d+\.\d+/);
});
