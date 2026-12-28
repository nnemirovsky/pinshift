import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { LIMITS } from '../../src/shared/api.ts';
import type { ApiError, ListNotesResponse, NoteResponse } from '../../src/shared/api.ts';
import type { Attachment, Note } from '../../src/shared/types.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { draft, PNG, sendRound } from '../helpers.ts';

let s: TestService;
let repo: string;
let base: string;
let head: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=pinshift test', '-c', 'user.email=test@pinshift.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
}

before(async () => {
  repo = mkdtempSync(join(tmpdir(), 'pinshift-repo-'));
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  base = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  git('commit', '-q', '-am', 'the fix');
  head = git('rev-parse', 'HEAD');
  s = await startTestService({ repo });
});
after(async () => {
  await s.close();
  rmSync(repo, { recursive: true, force: true });
});

function upload(id: string, bytes: Uint8Array, type = 'image/png', query = '?role=element&w=120&h=36', token = s.reviewerToken): Promise<{ status: number; json: { note: Note; attachment: Attachment } & ApiError }> {
  return s.api('POST', `/api/notes/${id}/screenshots${query}`, { token, body: bytes, headers: { 'content-type': type } });
}

test('a screenshot is checked, stored under an unguessable id, and served as what it is', async () => {
  const note = await draft(s);
  const ok = await upload(note.id, PNG);
  assert.equal(ok.status, 201);
  const a = ok.json.attachment;
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.equal(a.url, `${s.url}/files/${a.id}`);
  assert.deepEqual([a.role, a.mime, a.w, a.h, a.bytes], ['element', 'image/png', 120, 36, PNG.length]);
  assert.equal(ok.json.note.attachments.length, 1);
  assert.ok(existsSync(join(s.dataDir, 'files', a.id)));

  const served = await fetch(a.url, { headers: { origin: 'https://anywhere.example' } });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(served.headers.get('access-control-allow-origin'), '*');
  assert.equal(served.headers.get('access-control-allow-credentials'), null);
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), PNG);

  assert.equal((await fetch(`${s.url}/files/${'0'.repeat(32)}`)).status, 404);
  assert.equal((await fetch(`${s.url}/files/..%2Fpinshift.db`)).status, 404);
  assert.equal((await fetch(`${s.url}/files/admin-token`)).status, 404);

  // JPEG and WebP are told by their bytes, whatever the header claims among the three.
  const jpeg = await upload(note.id, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'image/png', '?role=after');
  assert.equal(jpeg.json.attachment.mime, 'image/jpeg');
  assert.equal(jpeg.json.attachment.role, 'after');
  const webp = await upload(note.id, new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1]), 'image/webp', '?role=viewport');
  assert.equal(webp.json.attachment.mime, 'image/webp');
});

test('what is not an image, too large or too many is refused', async () => {
  const note = await draft(s);
  const html = await upload(note.id, new TextEncoder().encode('<html><script>alert(1)</script></html>'));
  assert.equal(html.status, 400);
  assert.match(html.json.error.message, /not a PNG, JPEG or WebP image/);

  const svg = await upload(note.id, PNG, 'image/svg+xml');
  assert.equal(svg.status, 400);
  assert.match(svg.json.error.message, /Content-Type image\/png, image\/jpeg or image\/webp/);

  assert.equal((await upload(note.id, new Uint8Array(0))).status, 400);
  assert.equal((await upload(note.id, PNG, 'image/png', '?role=banner')).status, 400);

  const big = new Uint8Array(LIMITS.screenshot_bytes + 1);
  big.set(PNG);
  const tooBig = await upload(note.id, big);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json.error.code, 'too_large');

  const atLimit = new Uint8Array(LIMITS.screenshot_bytes);
  atLimit.set(PNG);
  assert.equal((await upload(note.id, atLimit)).status, 201, 'exactly the limit passes');

  for (let i = 1; i < LIMITS.screenshots_per_note; i++) assert.equal((await upload(note.id, PNG)).status, 201);
  const seventh = await upload(note.id, PNG);
  assert.equal(seventh.status, 409);
  assert.match(seventh.json.error.message, /already has 6 screenshots/);

  // Deleting the draft removes its files.
  const files = (await s.api<NoteResponse>('GET', `/api/notes/${note.id}`, { token: s.reviewerToken })).json.note.attachments;
  assert.equal(files.length, 6);
  await s.api('DELETE', `/api/notes/${note.id}`, { token: s.reviewerToken });
  for (const file of files) {
    assert.ok(!existsSync(join(s.dataDir, 'files', file.id)));
    assert.equal((await fetch(file.url)).status, 404);
  }
});

test('deployed says whether the page build contains the fix commit', async () => {
  const session = { 'x-pinshift-session': 't3:fixer' };
  const sent = await sendRound(s, 3);
  const [withFix, noCommit, unknownCommit] = sent.notes.map((n) => n.id) as [string, string, string];
  await s.api('POST', `/api/notes/${withFix}/resolve`, { token: s.agentToken, headers: session, body: { summary: 'fixed', commit: head } });
  await s.api('POST', `/api/notes/${noCommit}/resolve`, { token: s.agentToken, headers: session, body: { summary: 'fixed' } });
  await s.api('POST', `/api/notes/${unknownCommit}/resolve`, { token: s.agentToken, headers: session, body: { summary: 'fixed', commit: 'deadbeefdeadbeef' } });

  const get = async (id: string, build: string): Promise<boolean | null> => (await s.api<NoteResponse>('GET', `/api/notes/${id}?build=${build}`, { token: s.reviewerToken })).json.note.deployed;
  assert.equal(await get(withFix, head), true, 'the build is the fix commit');
  assert.equal(await get(withFix, head.slice(0, 10)), true, 'a short stamp of the same commit');
  assert.equal(await get(withFix, base), false, 'the build is older than the fix');
  assert.equal(await get(withFix, 'deadbeefdeadbeef'), null, 'a build git does not know');
  assert.equal(await get(noCommit, head), null, 'no commit was recorded');
  assert.equal(await get(unknownCommit, head), null);
  assert.equal((await s.api<NoteResponse>('GET', `/api/notes/${withFix}`, { token: s.reviewerToken })).json.note.deployed, null, 'no build, no answer');

  const boot = await s.api<{ notes: Note[] }>('GET', `/api/overlay/bootstrap?build=${base}`, { token: s.reviewerToken });
  assert.equal(boot.json.notes.find((n) => n.id === withFix)?.deployed, false);
  const list = await s.api<ListNotesResponse>('GET', `/api/notes?status=fixed&build=${head}`, { token: s.agentToken });
  assert.equal(list.json.notes.find((n) => n.id === withFix)?.deployed, true);

  // An open note is never "deployed".
  const open = await sendRound(s, 1);
  assert.equal(await get((open.notes[0] as { id: string }).id, head), null);
});
