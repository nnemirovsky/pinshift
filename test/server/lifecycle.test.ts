import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { LIMITS } from '../../src/shared/api.ts';
import type { ApiError, ListNotesResponse, MessageResponse, NoteResponse } from '../../src/shared/api.ts';
import { renderNoteDetail } from '../../src/server/render.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { draft, noteInput, sendRound } from '../helpers.ts';

let s: TestService;
const A = { 'x-pinshift-session': 't3:thread-a' };
const B = { 'x-pinshift-session': 't3:thread-b' };

before(async () => {
  s = await startTestService();
});
after(() => s.close());

function message(json: unknown): string {
  return (json as ApiError).error.message;
}

test('a note goes from draft to accepted, with every step recorded', async () => {
  const made = await draft(s);
  assert.equal(made.status, 'draft');
  assert.equal(made.seq, 1);
  assert.equal(made.author, 'tester');

  const edited = await s.api<NoteResponse>('PATCH', `/api/notes/${made.id}`, { token: s.reviewerToken, body: { comment: 'The label is cut off on the right', kind: 'change' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.note.comment, 'The label is cut off on the right');
  assert.equal(edited.json.note.kind, 'change');
  assert.equal(edited.json.note.anchor?.test_id, 'buy-button', 'fields that were not sent stay');

  const sent = await s.api<{ round: { id: string; note_ids: string[] } | null; notes: Array<{ status: string; round_id: string }> }>('POST', '/api/rounds', {
    token: s.reviewerToken,
    body: { site: s.site.id, note_ids: [made.id] },
  });
  assert.equal(sent.status, 201);
  assert.equal(sent.json.notes[0]?.status, 'open');
  assert.equal(sent.json.notes[0]?.round_id, sent.json.round?.id);

  const claimed = await s.api<NoteResponse>('POST', `/api/notes/${made.id}/claim`, { token: s.agentToken, headers: A, body: {} });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.json.note.status, 'claimed');
  assert.deepEqual(claimed.json.note.claimed_by, { provider: 't3', id: 'thread-a', label: null });

  const again = await s.api<NoteResponse>('POST', `/api/notes/${made.id}/claim`, { token: s.agentToken, headers: A, body: {} });
  assert.equal(again.status, 200, 'the same session may claim twice');

  const other = await s.api('POST', `/api/notes/${made.id}/claim`, { token: s.agentToken, headers: B, body: {} });
  assert.equal(other.status, 409);
  assert.match(message(other.json), /already claimed by t3:thread-a/);

  const viaBody = await s.api('POST', `/api/notes/${made.id}/claim`, { token: s.agentToken, body: { session: { provider: 'codecast', id: 'zzz', label: null } } });
  assert.equal(viaBody.status, 409, 'a session in the body counts like the header');

  const reply = await s.api<MessageResponse>('POST', `/api/notes/${made.id}/reply`, { token: s.agentToken, headers: A, body: { body: 'Which breakpoint?' } });
  assert.equal(reply.status, 201);
  assert.equal(reply.json.note.thread.at(-1)?.author.kind, 'agent');
  assert.equal(reply.json.note.status, 'claimed');

  const wrongResolver = await s.api('POST', `/api/notes/${made.id}/resolve`, { token: s.agentToken, headers: B, body: { summary: 'done' } });
  assert.equal(wrongResolver.status, 409);

  const badCommit = await s.api('POST', `/api/notes/${made.id}/resolve`, { token: s.agentToken, headers: A, body: { summary: 'done', commit: 'not a sha' } });
  assert.equal(badCommit.status, 400);

  const fixed = await s.api<NoteResponse>('POST', `/api/notes/${made.id}/resolve`, { token: s.agentToken, headers: A, body: { summary: 'Widened the button', commit: 'abc1234' } });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.json.note.status, 'fixed');
  assert.equal(fixed.json.note.fix?.commit, 'abc1234');
  assert.equal(fixed.json.note.fix?.by?.id, 'thread-a');

  const accepted = await s.api<NoteResponse>('POST', `/api/notes/${made.id}/accept`, { token: s.reviewerToken });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.note.status, 'accepted');
});

test('reopen puts a fixed or accepted note back to open and keeps the story in the thread', async () => {
  const { notes } = await sendRound(s);
  const id = (notes[0] as { id: string }).id;
  await s.api('POST', `/api/notes/${id}/claim`, { token: s.agentToken, headers: A, body: {} });
  await s.api('POST', `/api/notes/${id}/resolve`, { token: s.agentToken, headers: A, body: { summary: 'First try', commit: 'abc1234' } });

  const noComment = await s.api('POST', `/api/notes/${id}/reopen`, { token: s.reviewerToken, body: {} });
  assert.equal(noComment.status, 400);

  const reopened = await s.api<MessageResponse>('POST', `/api/notes/${id}/reopen`, { token: s.reviewerToken, body: { comment: 'Still cut off on mobile' } });
  assert.equal(reopened.status, 200);
  const note = reopened.json.note;
  assert.equal(note.status, 'open');
  assert.equal(note.reopened, 1);
  assert.equal(note.claimed_by, null);
  assert.equal(note.fix, null);
  assert.equal(reopened.json.message?.body, 'Still cut off on mobile');
  assert.ok(note.thread.some((m) => m.author.kind === 'system' && m.body.includes('First try')), 'the earlier fix summary stays readable');
  assert.equal(note.thread.at(-1)?.body, 'Still cut off on mobile');

  await s.api('POST', `/api/notes/${id}/resolve`, { token: s.agentToken, headers: B, body: { summary: 'Second try' } });
  await s.api('POST', `/api/notes/${id}/accept`, { token: s.reviewerToken });
  const fromAccepted = await s.api<MessageResponse>('POST', `/api/notes/${id}/reopen`, { token: s.reviewerToken, body: { comment: 'It regressed' } });
  assert.equal(fromAccepted.status, 200);
  assert.equal(fromAccepted.json.note.status, 'open');
  assert.equal(fromAccepted.json.note.reopened, 2);
});

test('every transition that is not allowed is refused with a sentence', async () => {
  const d = await draft(s);
  const { notes } = await sendRound(s);
  const open = (notes[0] as { id: string }).id;

  const cases: Array<[string, string, string, Record<string, string>, unknown, RegExp]> = [
    ['accept a draft', 'POST', `/api/notes/${d.id}/accept`, {}, undefined, /Only a fixed note can be accepted/],
    ['reopen a draft', 'POST', `/api/notes/${d.id}/reopen`, {}, { comment: 'x' }, /Only a fixed or accepted note/],
    ['message on a draft', 'POST', `/api/notes/${d.id}/messages`, {}, { body: 'x' }, /still a draft/],
    ['accept an open note', 'POST', `/api/notes/${open}/accept`, {}, undefined, /is open/],
    ['reopen an open note', 'POST', `/api/notes/${open}/reopen`, {}, { comment: 'x' }, /is open/],
    ['edit a sent note', 'PATCH', `/api/notes/${open}`, {}, { comment: 'changed' }, /already sent/],
  ];
  for (const [what, method, path, headers, body, expected] of cases) {
    const r = await s.api(method, path, { token: s.reviewerToken, headers, ...(body !== undefined ? { body } : {}) });
    assert.equal(r.status, 409, what);
    assert.match(message(r.json), expected, what);
  }

  const resend = await s.api('POST', '/api/rounds', { token: s.reviewerToken, body: { site: s.site.id, note_ids: [open] } });
  assert.equal(resend.status, 409, 'a sent note cannot be sent again');

  const release = await s.api('POST', `/api/notes/${open}/release`, { token: s.agentToken, headers: A, body: {} });
  assert.equal(release.status, 409, 'nothing to release on an open note');

  const noSession = await s.api('POST', `/api/notes/${open}/claim`, { token: s.agentToken, body: {} });
  assert.equal(noSession.status, 400, 'a claim needs a session');
  assert.match(message(noSession.json), /Say which session you are/);

  await s.api('POST', `/api/notes/${open}/claim`, { token: s.agentToken, headers: A, body: {} });
  const foreignRelease = await s.api('POST', `/api/notes/${open}/release`, { token: s.agentToken, headers: B, body: {} });
  assert.equal(foreignRelease.status, 409, 'only the claiming session releases');
  const released = await s.api<NoteResponse>('POST', `/api/notes/${open}/release`, { token: s.agentToken, headers: A, body: {} });
  assert.equal(released.json.note.status, 'open');
  assert.equal(released.json.note.claimed_by, null);

  // An open note may be resolved without a claim.
  const fixed = await s.api<NoteResponse>('POST', `/api/notes/${open}/resolve`, { token: s.agentToken, headers: A, body: { summary: 'done' } });
  assert.equal(fixed.json.note.status, 'fixed');
  for (const [what, path, body] of [
    ['claim a fixed note', `/api/notes/${open}/claim`, {}],
    ['resolve a fixed note', `/api/notes/${open}/resolve`, { summary: 'again' }],
  ] as const) {
    const r = await s.api('POST', path, { token: s.agentToken, headers: A, body });
    assert.equal(r.status, 409, what);
  }
  const dropFixed = await s.api('DELETE', `/api/notes/${open}`, { token: s.reviewerToken });
  assert.equal(dropFixed.status, 409, 'a fixed note is accepted or sent back, not withdrawn');
});

test('delete removes a draft and drops a sent note', async () => {
  const d = await draft(s);
  const removed = await s.api<{ note: null }>('DELETE', `/api/notes/${d.id}`, { token: s.reviewerToken });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.note, null);
  assert.equal((await s.api('GET', `/api/notes/${d.id}`, { token: s.reviewerToken })).status, 404);

  const { notes } = await sendRound(s);
  const id = (notes[0] as { id: string }).id;
  const dropped = await s.api<NoteResponse>('DELETE', `/api/notes/${id}`, { token: s.reviewerToken });
  assert.equal(dropped.json.note.status, 'dropped');

  for (const [path, body] of [
    [`/api/notes/${id}/claim`, {}],
    [`/api/notes/${id}/resolve`, { summary: 'x' }],
    [`/api/notes/${id}/reply`, { body: 'x' }],
  ] as const) {
    assert.equal((await s.api('POST', path, { token: s.agentToken, headers: A, body })).status, 409, path);
  }
  assert.equal((await s.api('POST', `/api/notes/${id}/messages`, { token: s.reviewerToken, body: { body: 'x' } })).status, 409);
  const waiting = await s.api<ListNotesResponse>('GET', '/api/notes', { token: s.agentToken });
  assert.ok(!waiting.json.notes.some((n) => n.id === id), 'a dropped note is not waiting for anyone');
});

test('agents never see drafts or pending items', async () => {
  const d = await draft(s);
  assert.equal((await s.api('GET', `/api/notes/${d.id}`, { token: s.agentToken })).status, 404);
  const all = await s.api<ListNotesResponse>('GET', '/api/notes?status=all', { token: s.agentToken });
  assert.equal(all.status, 200);
  assert.ok(all.json.notes.length > 0);
  assert.ok(!all.json.notes.some((n) => n.status === 'draft'));
  assert.ok(all.json.notes.every((n) => n.pending.length === 0));
  const asked = await s.api<ListNotesResponse>('GET', '/api/notes?status=draft', { token: s.agentToken });
  assert.deepEqual(asked.json.notes, []);
  assert.equal((await s.api('POST', `/api/notes/${d.id}/claim`, { token: s.agentToken, headers: A, body: {} })).status, 404);
  const mine = await s.api<NoteResponse>('GET', `/api/notes/${d.id}`, { token: s.reviewerToken });
  assert.equal(mine.json.note.status, 'draft', 'the reviewer still sees their draft');
});

test('limits are enforced with a sentence that says what to do', async () => {
  const long = await s.api('POST', '/api/notes', { token: s.reviewerToken, body: noteInput({ comment: 'x'.repeat(LIMITS.comment_chars + 1) }) });
  assert.equal(long.status, 400);
  assert.match(message(long.json), /limit is 8000/);

  const empty = await s.api('POST', '/api/notes', { token: s.reviewerToken, body: noteInput({ comment: '' }) });
  assert.equal(empty.status, 400, 'a note has to ask for something');

  const tooManyStyles = await s.api('POST', '/api/notes', {
    token: s.reviewerToken,
    body: noteInput({ style_edits: Array.from({ length: LIMITS.style_edits + 1 }, () => ({ target: 'a', property: 'color', from: 'red', to: 'blue', computed: null, locked: false, rule: null })) }),
  });
  assert.equal(tooManyStyles.status, 400);

  const huge = await s.api('POST', '/api/notes', { token: s.reviewerToken, body: { ...noteInput(), padding: 'x'.repeat(LIMITS.body_bytes) } });
  assert.equal(huge.status, 413);
  assert.equal((huge.json as ApiError).error.code, 'too_large');

  const notJson = await fetch(`${s.url}/api/notes`, { method: 'POST', headers: { authorization: `Bearer ${s.reviewerToken}`, 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(notJson.status, 400);

  const { notes } = await sendRound(s);
  const id = (notes[0] as { id: string }).id;
  const longReply = await s.api('POST', `/api/notes/${id}/reply`, { token: s.agentToken, headers: A, body: { body: 'y'.repeat(LIMITS.message_chars + 1) } });
  assert.equal(longReply.status, 400);
});

test('a note about the whole screen needs no element, only words and the size of that screen', async () => {
  const base = noteInput();
  const screen = { ...base, anchor: null, region: null, comment: 'This screen feels crowded', page: { ...base.page, scroll: { x: 0, y: 1400 } } };
  const made = await s.api<NoteResponse>('POST', '/api/notes', { token: s.reviewerToken, body: { site: s.site.id, ...screen } });
  assert.equal(made.status, 201);
  assert.equal(made.json.note.anchor, null);
  assert.equal(made.json.note.region, null);
  assert.deepEqual(made.json.note.page.scroll, { x: 0, y: 1400 });

  const text = renderNoteDetail(made.json.note, s.site);
  assert.match(text, /Whole screen: .* 1280x800 at \(0, 1400\) on the page/);
  assert.match(text, /scrolled 1400px down/);
  assert.doesNotMatch(text, /Element:|Region the reviewer drew/);

  const silent = await s.api('POST', '/api/notes', { token: s.reviewerToken, body: { site: s.site.id, ...screen, comment: '  ' } });
  assert.equal(silent.status, 400);
  assert.match(message(silent.json), /whole screen needs a comment/);

  const withEdit = await s.api('POST', '/api/notes', { token: s.reviewerToken, body: { site: s.site.id, ...screen, text_edit: { attr: null, from: 'Buy now', to: 'Buy' } } });
  assert.equal(withEdit.status, 400);
  assert.match(message(withEdit.json), /cannot carry element changes/);

  const noSize = await s.api('POST', '/api/notes', { token: s.reviewerToken, body: { site: s.site.id, ...screen, page: { ...screen.page, viewport: { w: 0, h: 0, dpr: 1 } } } });
  assert.equal(noSize.status, 400);

  // An overlay from before `scroll` existed still works: the top of the page is assumed.
  const { scroll: _scroll, ...oldPage } = base.page;
  const old = await s.api<NoteResponse>('POST', '/api/notes', { token: s.reviewerToken, body: { site: s.site.id, ...base, page: oldPage } });
  assert.equal(old.status, 201);
  assert.deepEqual(old.json.note.page.scroll, { x: 0, y: 0 });
});
