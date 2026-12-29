// A site that starts a T3 thread for each round, and one that lets reviewers pick any open thread.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import type { BootstrapResponse, ListNotesResponse, SendRoundResponse, SiteResponse, WaitResponse } from '../../src/shared/api.ts';
import type { Deliverer, StartResult } from '../../src/shared/config.ts';
import type { Note, Round } from '../../src/shared/types.ts';
import { Store } from '../../src/server/store.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { draft, sendRound } from '../helpers.ts';

const services: TestService[] = [];
after(async () => {
  for (const s of services) await s.close();
});

const REPO = '/srv/shop';

async function start(patch: Record<string, unknown>, opts: Parameters<typeof startTestService>[0] = {}): Promise<TestService> {
  const s = await startTestService({ repo: REPO, ...opts });
  services.push(s);
  const set = await s.api<SiteResponse>('PATCH', `/api/sites/${s.site.id}`, { token: s.adminToken, body: patch });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  return s;
}

const bootstrap = async (s: TestService, query = '') => (await s.api<BootstrapResponse>('GET', `/api/overlay/bootstrap?site=${s.site.id}${query}`, { token: s.reviewerToken })).json;
const as = (session: string) => ({ 'x-pinshift-session': session });
const attach = (s: TestService, session: string, extra = {}) => s.api('POST', '/api/attach', { token: s.agentToken, headers: as(session), body: { site: 'test', ...extra } });

test('each round starts a thread of its own, and what follows on its notes stays there', async () => {
  const s = await start({ deliver: 't3', t3_base: 'origin/main' });
  // Neither the session seen last nor the one with the page's commit takes the round.
  await attach(s, 'codecast:busy', { commit: 'aaaaaaa1111111' });
  const boot = await bootstrap(s, '&build=aaaaaaa');
  assert.equal(boot.default_target, null);
  assert.equal(boot.new_thread, true);

  const secret = 'zebra-9917';
  const first = await sendRound(s, 2, { build: 'aaaaaaa', comment: `Bigger. ${secret}` });
  const target = { provider: 't3', id: 'new-thread-1', label: 'pinshift: 2 notes on test' };
  assert.equal(first.round?.routed_by, 'site');
  assert.deepEqual(first.round?.target, target);
  assert.equal(first.round?.delivery.status, 'sent');
  assert.ok(first.notes.every((n) => n.status === 'open' && n.target?.id === 'new-thread-1'));
  assert.equal(s.starts.length, 1);
  assert.equal(s.deliveries.length, 0);
  assert.equal(s.starts[0]?.project, REPO);
  assert.equal(s.starts[0]?.base, 'origin/main');
  assert.ok(s.starts[0]?.body.includes(first.round?.id as string));
  assert.ok(!JSON.stringify(s.starts).includes(secret));

  const second = await sendRound(s, 1);
  assert.equal(second.round?.target?.id, 'new-thread-2');
  const stored = await s.api<{ rounds: Round[] }>('GET', '/api/rounds', { token: s.agentToken });
  assert.deepEqual(stored.json.rounds.map((r) => r.target?.id), ['new-thread-2', 'new-thread-1']);

  const id = (first.notes[0] as Note).id;
  await s.api('POST', `/api/notes/${id}/messages`, { token: s.reviewerToken, body: { body: 'And bolder.' } });
  await s.api('POST', `/api/notes/${id}/resolve`, { token: s.agentToken, headers: as('t3:new-thread-1'), body: { summary: 'done' } });
  await s.api('POST', `/api/notes/${id}/reopen`, { token: s.reviewerToken, body: { comment: 'Not yet.' } });
  assert.deepEqual(s.deliveries.map((d) => d.target.id), ['new-thread-1', 'new-thread-1']);
  assert.equal(s.starts.length, 2);
});

test('a session waiting on the site never sees the notes of a round that gets its own thread', async () => {
  let release: (result: StartResult) => void = () => {};
  const slow: Deliverer = { supports: () => true, deliver: async () => ({ ok: true, detail: '' }), t3: { start: () => new Promise((resolve) => (release = resolve)), threads: async () => ({ ok: true, threads: [] }) } };
  const s = await start({ deliver: 't3', t3_base: 'main' }, { deliverer: slow });
  const { cursor } = (await s.api<ListNotesResponse>('GET', '/api/notes', { token: s.agentToken })).json;
  const watching = s.api<WaitResponse>('GET', `/api/wait?site=test&since=${cursor}&timeout=1`, { token: s.agentToken, headers: as('claude:other') });
  const note = await draft(s);
  const body = { site: s.site.id, note_ids: [note.id] };
  const sending = s.api<SendRoundResponse>('POST', '/api/rounds', { token: s.reviewerToken, body });
  await new Promise((resolve) => setTimeout(resolve, 100));
  // A second click while the thread is being started starts nothing.
  assert.equal((await s.api('POST', '/api/rounds', { token: s.reviewerToken, body })).status, 409);
  release({ ok: true, session: { provider: 't3', id: 'fresh', label: null }, detail: '' });
  assert.equal((await sending).json.round?.target?.id, 'fresh');
  assert.deepEqual((await watching).json.notes, []);
});

test('a start that fails is not tried again, and the notes belong to whoever takes them', async () => {
  let calls = 0;
  const failing: Deliverer = {
    supports: () => true,
    deliver: async () => ({ ok: true, detail: '' }),
    t3: { start: async () => (calls++, { ok: false, detail: 'It is not known whether a thread was started.' }), threads: async () => ({ ok: true, threads: [] }) },
  };
  const s = await start({ deliver: 't3', t3_base: 'main' }, { deliverer: failing });
  await attach(s, 'codecast:busy');
  const sent = await sendRound(s, 1);
  assert.equal(calls, 1);
  assert.equal(sent.round?.target, null);
  assert.deepEqual(sent.round?.delivery, { status: 'failed', detail: 'It is not known whether a thread was started.' });
  assert.equal(sent.notes[0]?.status, 'open');

  // The thread was there after all: its agent lists the round and takes the note, so follow-ups reach it.
  const id = (sent.notes[0] as Note).id;
  const claimed = await s.api<{ note: Note }>('POST', `/api/notes/${id}/claim`, { token: s.agentToken, headers: as('t3:late') });
  assert.equal(claimed.json.note.target?.id, 'late');
});

test('reviewers can pick an open T3 thread only where the site offers them', async () => {
  const thread = { provider: 't3' as const, id: 'open-1', label: 'Header work' };
  const s = await start({ t3_threads: true });
  s.threads.push({ session: thread, waiting: false }, { session: { provider: 't3', id: 'asks', label: 'Asks' }, waiting: true });
  assert.equal((await bootstrap(s)).threads, null, 'the first load does not wait for T3');
  // The list from switching the setting on is not kept, so this one is current.
  assert.deepEqual((await bootstrap(s, '&threads=1')).threads?.map((t) => t.session.label), ['Header work', 'Asks']);

  const send = async (id: string) => {
    const note = await draft(s);
    return s.api<SendRoundResponse>('POST', '/api/rounds', { token: s.reviewerToken, body: { site: s.site.id, note_ids: [note.id], target: { provider: 't3', id, label: null } } });
  };
  const picked = await send('open-1');
  assert.equal(picked.json.round?.routed_by, 'reviewer');
  assert.deepEqual(picked.json.round?.target, thread);
  assert.equal(s.deliveries[0]?.target.id, 'open-1');
  assert.equal((await send('asks')).status, 409);
  assert.equal((await send('stranger')).status, 400);

  await s.api('PATCH', `/api/sites/${s.site.id}`, { token: s.adminToken, body: { t3_threads: false } });
  assert.equal((await bootstrap(s, '&threads=1')).threads, null);
  assert.equal((await send('open-1')).status, 400);
});

test('the confirmation page offers a new thread and the open ones', async () => {
  const s = await start({ deliver: 't3', t3_base: 'main', t3_threads: true }, { mode: 'production' });
  s.threads.push({ session: { provider: 't3', id: 'open-1', label: 'Header <b>work</b>' }, waiting: false });
  const confirm = async (choose: string) => {
    const note = await draft(s);
    const sent = await s.api<SendRoundResponse>('POST', '/api/rounds', { token: s.reviewerToken, body: { site: s.site.id, note_ids: [note.id] } });
    const url = sent.json.confirm_url as string;
    const html = await (await fetch(url, { headers: { cookie: s.reviewerCookie } })).text();
    assert.match(html, /value="new" checked/);
    assert.match(html, /value="t3:open-1"> <span>Header &lt;b&gt;work/);
    const form = new URLSearchParams({ target: choose });
    for (const [, name, value] of html.matchAll(/name="(csrf|state|item)" value="([^"]+)"/g)) form.append(name as string, value as string);
    return fetch(url, { method: 'POST', headers: { cookie: s.reviewerCookie, origin: s.url, 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  };
  assert.match(await (await confirm('new')).text(), /A new T3 Code thread has them/);
  assert.equal(s.starts.length, 1);
  assert.equal((await confirm('t3:open-1')).status, 200);
  assert.equal(s.deliveries[0]?.target.id, 'open-1');
  assert.equal((await confirm('t3:stranger')).status, 400);
});

test('the setting is checked when it is made', async () => {
  const s = await startTestService({ repo: null });
  services.push(s);
  const set = (body: Record<string, unknown>) => s.api<SiteResponse & { error?: { message: string } }>('PATCH', `/api/sites/${s.site.id}`, { token: s.adminToken, body });
  assert.match((await set({ deliver: 't3' })).json.error?.message ?? '', /has a repo/);
  assert.match((await set({ deliver: 't3', repo: './shop' })).json.error?.message ?? '', /full path/);
  assert.match((await set({ deliver: 't3', repo: REPO })).json.error?.message ?? '', /--t3-base/);
  for (const t3_base of ['--force', 'a b', 'x..y']) assert.equal((await set({ deliver: 't3', repo: REPO, t3_base })).status, 400);
  assert.equal((await set({ deliver: 'nowhere' })).status, 400);
  assert.equal((await set({ t3_threads: 'yes' })).status, 400);
  assert.equal((await set({ deliver: 't3', repo: REPO, t3_base: 'origin/main' })).json.site.deliver, 't3');
  assert.equal((await set({ repo: null })).status, 400, 'the project cannot be taken away under it');
  assert.equal((await set({ name: 'renamed' })).json.site.t3_base, 'origin/main');

  const bare = await startTestService({ repo: REPO, deliverer: { supports: () => false, deliver: async () => ({ ok: false, detail: '' }) } });
  services.push(bare);
  const refused = await bare.api<{ error: { message: string } }>('PATCH', `/api/sites/${bare.site.id}`, { token: bare.adminToken, body: { deliver: 't3', t3_base: 'main' } });
  assert.match(refused.json.error.message, /no T3 adapter/);
});

test('a database from before the setting keeps its sites as they were', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinshift-old-'));
  try {
    const path = join(dir, 'pinshift.db');
    const old = new DatabaseSync(path);
    old.exec(`create table sites (id text primary key, name text not null unique, mode text not null default 'staging', capture text not null default 'element', origins text not null, repo text, access text not null default 'link', created_at text not null);
      insert into sites values ('s_1', 'shop', 'staging', 'element', '["http://localhost:3000"]', null, 'login', '2026-12-01T00:00:00.000Z')`);
    old.close();
    const store = new Store(path, 'http://localhost');
    const site = store.findSite('shop');
    assert.deepEqual([site?.access, site?.deliver, site?.t3_base, site?.t3_threads], ['login', 'session', null, false]);
    store.close();
    new Store(path, 'http://localhost').close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
