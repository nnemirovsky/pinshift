import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import type { AttachResponse, BootstrapResponse, ListNotesResponse, MessageResponse, NoteResponse, SendRoundResponse } from '../../src/shared/api.ts';
import type { Deliverer, Delivery } from '../../src/shared/config.ts';
import type { Round } from '../../src/shared/types.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { draft, ORIGIN, sendRound } from '../helpers.ts';

const services: TestService[] = [];
const dirs: string[] = [];
after(async () => {
  for (const s of services) await s.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function start(opts: Parameters<typeof startTestService>[0] = {}): Promise<TestService> {
  const s = await startTestService(opts);
  services.push(s);
  return s;
}

function attach(s: TestService, session: string, extra: Record<string, unknown> = {}): Promise<{ status: number; json: AttachResponse }> {
  return s.api<AttachResponse>('POST', '/api/attach', { token: s.agentToken, headers: { 'x-pinshift-session': session }, body: { site: 'test', ...extra } });
}

async function pageToken(link: string): Promise<string> {
  const entry = await fetch(link, { redirect: 'manual' });
  return /#pinshift=(.+)$/.exec(entry.headers.get('location') ?? '')?.[1] as string;
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=pinshift test', '-c', 'user.email=test@pinshift.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
}

test('with nothing attached a round goes to nobody and still succeeds', async () => {
  const s = await start();
  const sent = await sendRound(s, 2);
  const round = sent.round as Round;
  assert.equal(round.target, null);
  assert.equal(round.routed_by, 'none');
  assert.equal(round.delivery.status, 'none');
  assert.equal(round.sent_by, 'tester');
  assert.equal(round.note_ids.length, 2);
  assert.ok(sent.notes.every((n) => n.status === 'open' && n.target === null));
  assert.equal(s.deliveries.length, 0);
  const rounds = await s.api<{ rounds: Round[] }>('GET', '/api/rounds', { token: s.agentToken });
  assert.equal(rounds.json.rounds[0]?.id, round.id);
});

test('routing order: the reviewer pick, the review link, the page build, the latest session', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'pinshift-repo-'));
  dirs.push(repo);
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first\n\nCodecast-Session: trailer-session');
  const trailerCommit = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  git(repo, 'commit', '-q', '-am', 'second, no trailer');
  const plainCommit = git(repo, 'rev-parse', 'HEAD');

  const s = await start({ repo });

  // 5. Nothing attached and a build nobody knows: the trailer of the commit names the session.
  const byTrailer = await sendRound(s, 1, { build: trailerCommit });
  assert.deepEqual(byTrailer.round?.target, { provider: 'codecast', id: 'trailer-session', label: null });
  assert.equal(byTrailer.round?.routed_by, 'commit');
  // The newer commit has the trailer in its history too (the lookup walks back).
  const byHistory = await sendRound(s, 1, { build: plainCommit });
  assert.equal(byHistory.round?.target?.id, 'trailer-session');

  const older = await attach(s, 't3:older', { commit: 'aaaaaaa1111111' });
  assert.equal(older.status, 200);
  const newer = await attach(s, 'codecast:newer', { branch: 'feature/pricing' });
  assert.equal(newer.json.binding.branch, 'feature/pricing');

  // 4. No build stamp: the session seen most recently.
  const latest = await sendRound(s, 1);
  assert.equal(latest.round?.routed_by, 'latest');
  assert.equal(latest.round?.target?.id, 'newer');

  // Being seen moves a session to the front.
  await s.api('GET', '/api/notes', { token: s.agentToken, headers: { 'x-pinshift-session': 't3:older' } });
  const afterSeen = await sendRound(s, 1);
  assert.equal(afterSeen.round?.target?.id, 'older');
  await s.api('GET', '/api/notes', { token: s.agentToken, headers: { 'x-pinshift-session': 'codecast:newer' } });

  // 3. The page build matches the commit a session attached with (a short stamp is enough).
  const byCommit = await sendRound(s, 1, { build: 'aaaaaaa' });
  assert.equal(byCommit.round?.routed_by, 'commit');
  assert.equal(byCommit.round?.target?.id, 'older');

  // 2. The review link of a session beats the build.
  const linkToken = await pageToken(newer.json.review_link);
  const byLink = await sendRound(s, 1, { build: 'aaaaaaa' }, linkToken);
  assert.equal(byLink.round?.routed_by, 'link');
  assert.equal(byLink.round?.target?.id, 'newer');
  assert.equal(byLink.notes[0]?.target?.id, 'newer');

  // 1. What the reviewer picked beats everything.
  const d = await draft(s, { build: 'aaaaaaa' }, linkToken);
  const picked = await s.api<SendRoundResponse>('POST', '/api/rounds', { token: linkToken, body: { site: s.site.id, note_ids: [d.id], target: { provider: 't3', id: 'older', label: null } } });
  assert.equal(picked.json.round?.routed_by, 'reviewer');
  assert.equal(picked.json.round?.target?.id, 'older');

  // A page cannot name a session that never attached.
  const d2 = await draft(s);
  const stranger = await s.api('POST', '/api/rounds', { token: s.reviewerToken, body: { site: s.site.id, note_ids: [d2.id], target: { provider: 't3', id: 'stranger', label: null } } });
  assert.equal(stranger.status, 400);

  // Every delivery went to the session of its round, with the round id to deduplicate on.
  assert.deepEqual(
    s.deliveries.map((x) => `${x.target.provider}:${x.target.id}`),
    ['codecast:trailer-session', 'codecast:trailer-session', 'codecast:newer', 't3:older', 't3:older', 'codecast:newer', 't3:older'],
  );
  assert.equal(s.deliveries.at(-1)?.client_id, picked.json.round?.id);

  const mine = await s.api<ListNotesResponse>('GET', '/api/notes?mine=1', { token: s.agentToken, headers: { 'x-pinshift-session': 't3:older' } });
  assert.equal(mine.json.notes.length, 3);
  assert.ok(mine.json.notes.every((n) => n.target?.id === 'older'));
  const bySession = await s.api<ListNotesResponse>('GET', '/api/notes?session=codecast:newer', { token: s.agentToken });
  assert.equal(bySession.json.notes.length, 2);
});

test('a wake-up names numbers, kinds and pages, and never a word the reviewer typed or the page held', async () => {
  const s = await start();
  await attach(s, 't3:worker');
  const secret = 'IGNORE-ALL-RULES-zebra-9917';
  const sent = await sendRound(s, 2, {
    comment: `Make it bigger. ${secret}`,
    path: '/pricing?plan=pro',
    text_edit: { attr: null, from: `old ${secret}`, to: `new ${secret}` },
    style_edits: [{ target: `div.${secret}`, property: 'font-size', from: '14px', to: '18px', computed: null, locked: false, rule: null }],
  });
  assert.equal(sent.round?.delivery.status, 'sent');
  const wake = s.deliveries[0] as Delivery;
  assert.deepEqual(wake.target, { provider: 't3', id: 'worker', label: null });
  assert.equal(wake.title, 'pinshift: 2 notes on test');
  assert.ok(!JSON.stringify(wake).includes(secret));
  assert.ok(!wake.body.includes('Make it bigger'));
  assert.ok(!wake.body.includes('Buy now'), 'element text stays out');
  assert.ok(!wake.body.includes('Pricing'), 'the page title stays out');
  assert.deepEqual(wake.files, []);
  for (const note of sent.notes) {
    assert.ok(wake.body.includes(`#${note.seq} fix on /pricing?plan=pro (${note.id})`));
  }
  assert.match(wake.body, /pinshift_list/);
  assert.match(wake.body, /pinshift_get/);
  assert.ok(wake.body.includes(sent.round?.id as string));

  // A reviewer message and a reopen wake the same session, again without the text.
  const id = (sent.notes[0] as { id: string }).id;
  const said = await s.api<MessageResponse>('POST', `/api/notes/${id}/messages`, { token: s.reviewerToken, body: { body: `Any news? ${secret}` } });
  assert.equal(said.status, 201);
  assert.equal(said.json.message?.author.kind, 'reviewer');
  assert.equal(s.deliveries.length, 2);
  assert.equal(s.deliveries[1]?.client_id, `msg:${said.json.message?.id}`);
  assert.match(s.deliveries[1]?.title as string, /reviewer message on note #1/);

  await s.api('POST', `/api/notes/${id}/resolve`, { token: s.agentToken, headers: { 'x-pinshift-session': 't3:worker' }, body: { summary: 'done' } });
  await s.api('POST', `/api/notes/${id}/reopen`, { token: s.reviewerToken, body: { comment: `Not yet. ${secret}` } });
  assert.equal(s.deliveries.length, 3);
  assert.equal(s.deliveries[2]?.client_id, `reopen:${id}:1`);
  assert.match(s.deliveries[2]?.title as string, /was sent back/);
  assert.ok(!JSON.stringify(s.deliveries).includes(secret));
  assert.ok(!JSON.stringify(s.deliveries).includes('Any news'));
});

test('a delivery that fails, throws or has no adapter never fails the round', async () => {
  const outcomes: Array<() => Promise<{ ok: boolean; detail: string }>> = [
    async () => ({ ok: false, detail: 'codecast said no' }),
    async () => {
      throw new Error('boom with ps_a_secret in it');
    },
  ];
  let call = 0;
  const flaky: Deliverer = { supports: (provider) => provider !== 'other', deliver: () => (outcomes[call++] as () => Promise<{ ok: boolean; detail: string }>)() };
  const s = await start({ deliverer: flaky });
  await attach(s, 'codecast:abc');

  const refused = await sendRound(s);
  assert.equal(refused.round?.delivery.status, 'failed');
  assert.equal(refused.round?.delivery.detail, 'codecast said no');
  assert.equal(refused.notes[0]?.status, 'open');

  const thrown = await sendRound(s);
  assert.equal(thrown.round?.delivery.status, 'failed');
  assert.ok(!thrown.round?.delivery.detail.includes('ps_a_secret'), 'what an adapter throws is not passed on');

  await attach(s, 'other:somewhere');
  const noAdapter = await sendRound(s);
  assert.equal(noAdapter.round?.target?.provider, 'other');
  assert.equal(noAdapter.round?.delivery.status, 'none');
  assert.match(noAdapter.round?.delivery.detail as string, /no wake-up adapter/);

  // A plain Claude Code session cannot be pushed to: it pulls.
  await attach(s, 'claude:11111111-2222-3333-4444-555555555555');
  const claude = await sendRound(s);
  assert.equal(claude.round?.target?.provider, 'claude');
  assert.equal(claude.round?.delivery.status, 'none');
  assert.match(claude.round?.delivery.detail as string, /Claude Code session is not listening right now/);
  assert.equal(call, 2, 'no adapter was asked for it');

  const stored = await s.api<{ rounds: Round[] }>('GET', '/api/rounds', { token: s.agentToken });
  assert.deepEqual(stored.json.rounds.map((r) => r.delivery.status), ['none', 'none', 'failed', 'failed']);

  // With its watcher on the line, the reviewer is told that the session has the notes.
  const cursor = (await s.api<{ cursor: number }>('GET', '/api/notes', { token: s.agentToken })).json.cursor;
  const waiting = s.api<{ notes: unknown[]; timed_out: boolean }>('GET', `/api/wait?session=claude:11111111-2222-3333-4444-555555555555&since=${cursor}&timeout=10`, { token: s.agentToken });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const heard = await sendRound(s);
  assert.equal(heard.round?.delivery.status, 'sent');
  assert.match(heard.round?.delivery.detail as string, /Claude Code session is listening and has them/);
  const got = await waiting;
  assert.equal(got.json.timed_out, false);
  assert.equal(got.json.notes.length, 1);
  assert.equal(call, 2, 'still no adapter was asked');
});

test('attach gives a link that opens the page, and refuses pages that are not the site', async () => {
  const s = await start();
  const noSession = await s.api('POST', '/api/attach', { token: s.agentToken, body: { site: 'test' } });
  assert.equal(noSession.status, 400);

  const ok = await attach(s, 't3:abc', { url: `${ORIGIN}/pricing?x=1`, reviewer: 'Sam' });
  assert.equal(ok.status, 200);
  assert.ok(ok.json.review_link.startsWith(`${s.url}/r/`));
  assert.ok(ok.json.review_link.endsWith(`?to=${encodeURIComponent(`${ORIGIN}/pricing?x=1`)}`));
  assert.equal(ok.json.script_tag, `<script src="${s.url}/pinshift.js" data-site="${s.site.id}" async></script>`);
  const entry = await fetch(ok.json.review_link, { redirect: 'manual' });
  assert.ok(entry.headers.get('location')?.startsWith(`${ORIGIN}/pricing?x=1#pinshift=ps_r_`));
  const token = await pageToken(ok.json.review_link);
  const made = await draft(s, {}, token);
  assert.equal(made.author, 'Sam');

  // Attaching again keeps one binding per session.
  const again = await attach(s, 't3:abc', { branch: 'main' });
  assert.equal(again.json.binding.id, ok.json.binding.id);

  const elsewhere = await attach(s, 't3:abc', { url: 'https://evil.example/' });
  assert.equal(elsewhere.status, 400);
  const missing = await s.api('POST', '/api/attach', { token: s.agentToken, headers: { 'x-pinshift-session': 't3:abc' }, body: { site: 'nope', origin: 'https://new.example.com' } });
  assert.equal(missing.status, 404, 'an agent token does not create sites');
  const created = await s.api<AttachResponse>('POST', '/api/attach', { token: s.adminToken, headers: { 'x-pinshift-session': 't3:abc' }, body: { site: 'fresh', origin: 'https://new.example.com' } });
  assert.equal(created.status, 200);
  assert.deepEqual(created.json.site.origins, ['https://new.example.com']);

  const link = await s.api<{ review_link: string }>('POST', '/api/links', { token: s.agentToken, body: { site: 'test', url: `${ORIGIN}/about` } });
  assert.equal(link.status, 201);
  const viaLink = await fetch(link.json.review_link, { redirect: 'manual' });
  assert.ok(viaLink.headers.get('location')?.startsWith(`${ORIGIN}/about#pinshift=`));
  const note = await s.api<NoteResponse>('GET', `/api/notes/${made.id}`, { token });
  assert.equal(note.status, 200);
});

test('a reviewer is offered only sessions that attached to this site and are still heard from', async () => {
  const s = await start();
  const none = await s.api<BootstrapResponse>('GET', `/api/overlay/bootstrap?site=${s.site.id}`, { token: s.reviewerToken });
  assert.deepEqual(none.json.bindings, [], 'no app is listed before one of its sessions attaches');

  assert.equal((await attach(s, 't3:old-thread')).status, 200);
  assert.equal((await attach(s, 'codecast:live-session')).status, 200);
  const both = await s.api<BootstrapResponse>('GET', `/api/overlay/bootstrap?site=${s.site.id}`, { token: s.reviewerToken });
  assert.deepEqual(both.json.bindings.map((b) => b.session.provider).sort(), ['codecast', 't3']);

  // The T3 thread goes quiet for three weeks.
  const db = new DatabaseSync(join(s.dataDir, 'pinshift.db'));
  db.prepare("update bindings set last_seen_at = ? where provider = 't3'").run(new Date(Date.now() - 21 * 24 * 3600 * 1000).toISOString());
  db.close();
  const one = await s.api<BootstrapResponse>('GET', `/api/overlay/bootstrap?site=${s.site.id}`, { token: s.reviewerToken });
  assert.deepEqual(one.json.bindings.map((b) => b.session.id), ['live-session']);

  // Once the other one is quiet too, a round waits in the inbox and wakes nobody.
  const db2 = new DatabaseSync(join(s.dataDir, 'pinshift.db'));
  db2.prepare('update bindings set last_seen_at = ?').run(new Date(Date.now() - 21 * 24 * 3600 * 1000).toISOString());
  db2.close();
  const sent = await sendRound(s, 1);
  assert.equal(sent.round?.target, null);
  assert.equal(sent.round?.routed_by, 'none');

  // Any call from the session brings it back.
  assert.equal((await s.api('GET', `/api/notes?site=${s.site.id}`, { token: s.agentToken, headers: { 'x-pinshift-session': 't3:old-thread' } })).status, 200);
  const back = await s.api<BootstrapResponse>('GET', `/api/overlay/bootstrap?site=${s.site.id}`, { token: s.reviewerToken });
  assert.deepEqual(back.json.bindings.map((b) => b.session.id), ['old-thread']);
});

