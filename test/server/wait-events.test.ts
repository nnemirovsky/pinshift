import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { AttachResponse, ServerEvent, WaitResponse } from '../../src/shared/api.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { draft, sendRound, sleep } from '../helpers.ts';

let s: TestService;
before(async () => {
  s = await startTestService();
});
after(() => s.close());

function wait(query: string, session?: string): Promise<{ status: number; json: WaitResponse }> {
  return s.api<WaitResponse>('GET', `/api/wait${query}`, { token: s.agentToken, ...(session ? { headers: { 'x-pinshift-session': session } } : {}) });
}

/** Opens the event stream and collects what arrives until `done` says enough, or the time is up. */
async function stream(query: string, headers: Record<string, string>, done: (events: ServerEvent[]) => boolean, ms = 3000): Promise<{ events: ServerEvent[]; raw: string; response: Response }> {
  const abort = new AbortController();
  const response = await fetch(`${s.url}/api/events${query}`, { headers: { authorization: `Bearer ${s.reviewerToken}`, ...headers }, signal: abort.signal });
  const events: ServerEvent[] = [];
  let raw = '';
  const timer = setTimeout(() => abort.abort(), ms);
  try {
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      raw += decoder.decode(chunk, { stream: true });
      events.length = 0;
      for (const block of raw.split('\n\n')) {
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (data) events.push(JSON.parse(data) as ServerEvent);
      }
      if (done(events)) break;
    }
  } catch {
    // Aborted: return what arrived.
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  return { events, raw, response };
}

test('wait times out with nothing, and returns at once when something is past the cursor', async () => {
  const empty = await wait('?timeout=0');
  assert.equal(empty.status, 200);
  assert.equal(empty.json.timed_out, true);
  assert.deepEqual(empty.json.notes, []);
  const start = empty.json.cursor;

  const began = Date.now();
  const short = await wait(`?timeout=1&since=${start}`);
  assert.equal(short.json.timed_out, true);
  assert.ok(Date.now() - began >= 900, 'it waited for the timeout');

  await draft(s);
  const drafts = await wait(`?timeout=0&since=${start}`);
  assert.equal(drafts.json.timed_out, true, 'a draft is nothing an agent acts on');

  const sent = await sendRound(s, 2);
  const now = await wait(`?timeout=20&since=${start}`);
  assert.equal(now.json.timed_out, false);
  assert.deepEqual(now.json.notes.map((n) => n.id).sort(), sent.notes.map((n) => n.id).sort());
  assert.deepEqual(now.json.events.map((e) => e.reason), ['sent', 'sent']);
  assert.ok(now.json.cursor > start);
  assert.ok(now.json.notes.every((n) => n.pending.length === 0));

  const later = await wait(`?timeout=0&since=${now.json.cursor}`);
  assert.equal(later.json.timed_out, true, 'nothing new after the cursor it handed out');
  const all = await wait('?timeout=0');
  assert.ok(all.json.notes.length >= 2, 'without a cursor, what is still waiting comes back');

  assert.equal((await wait('?since=abc')).status, 400);
  assert.equal((await wait('?timeout=999&since=' + now.json.cursor + '&site=nope')).status, 404);
});

test('a long poll wakes up when a round is sent, with the whole round in one answer', async () => {
  const cursor = (await wait('?timeout=0')).json.cursor;
  const pending = wait(`?timeout=20&since=${cursor}`);
  await sleep(150);
  const began = Date.now();
  const sent = await sendRound(s, 3);
  const result = await pending;
  assert.ok(Date.now() - began < 5000);
  assert.equal(result.json.timed_out, false);
  assert.equal(result.json.notes.length, 3);
  assert.deepEqual(result.json.notes.map((n) => n.id).sort(), sent.notes.map((n) => n.id).sort());
});

test('wait reports reviewer messages and reopens, and respects whose note it is', async () => {
  const attached = await s.api<AttachResponse>('POST', '/api/attach', { token: s.agentToken, headers: { 'x-pinshift-session': 'claude:sess-1' }, body: { site: 'test' } });
  assert.equal(attached.status, 200);
  assert.equal(attached.json.binding.session.provider, 'claude');
  const cursor = (await wait('?timeout=0')).json.cursor;

  const sent = await sendRound(s, 1);
  const id = (sent.notes[0] as { id: string }).id;
  assert.equal(sent.round?.target?.id, 'sess-1', 'the round went to the attached Claude Code session');

  const mine = await wait(`?timeout=0&since=${cursor}`, 'claude:sess-1');
  assert.deepEqual(mine.json.notes.map((n) => n.id), [id]);
  const theirs = await wait(`?timeout=0&since=${cursor}`, 't3:someone-else');
  assert.equal(theirs.json.timed_out, true, 'a note routed to another session is not yours');
  const byQuery = await wait(`?timeout=0&since=${cursor}&session=claude:sess-1`);
  assert.deepEqual(byQuery.json.notes.map((n) => n.id), [id]);
  const anyone = await wait(`?timeout=0&since=${cursor}`);
  assert.deepEqual(anyone.json.notes.map((n) => n.id), [id], 'without a session everything counts');

  await s.api('POST', `/api/notes/${id}/claim`, { token: s.agentToken, headers: { 'x-pinshift-session': 't3:someone-else' }, body: {} });
  const afterClaim = mine.json.cursor;
  await s.api('POST', `/api/notes/${id}/messages`, { token: s.reviewerToken, body: { body: 'Any news?' } });
  const claimedElsewhere = await wait(`?timeout=0&since=${afterClaim}`, 'claude:sess-1');
  assert.equal(claimedElsewhere.json.timed_out, true, 'a note someone else claimed is theirs now');
  const claimer = await wait(`?timeout=0&since=${afterClaim}`, 't3:someone-else');
  assert.deepEqual(claimer.json.events, [{ note_id: id, reason: 'reviewer_message' }]);

  await s.api('POST', `/api/notes/${id}/resolve`, { token: s.agentToken, headers: { 'x-pinshift-session': 't3:someone-else' }, body: { summary: 'done' } });
  const beforeReopen = (await wait('?timeout=0')).json.cursor;
  await s.api('POST', `/api/notes/${id}/reopen`, { token: s.reviewerToken, body: { comment: 'no' } });
  const reopened = await wait(`?timeout=0&since=${beforeReopen}`, 'claude:sess-1');
  assert.deepEqual(reopened.json.events, [{ note_id: id, reason: 'reopened' }], 'reopened: the claim is gone, so it is back with its target');
  assert.equal(reopened.json.notes[0]?.status, 'open');
});

test('notes routed to nobody reach a session only when it names the site', async () => {
  const lone = await startTestService();
  try {
    const sent = await sendRound(lone, 1);
    assert.equal(sent.round?.target, null);
    const headers = { 'x-pinshift-session': 'claude:any' };
    const everywhere = await lone.api<WaitResponse>('GET', '/api/wait?timeout=0', { token: lone.agentToken, headers });
    assert.equal(everywhere.json.timed_out, true);
    const named = await lone.api<WaitResponse>('GET', '/api/wait?timeout=0&site=test', { token: lone.agentToken, headers });
    assert.equal(named.json.notes.length, 1);
  } finally {
    await lone.close();
  }
});

test('the event stream replays from a cursor and then carries on live', async () => {
  const boot = await s.api<{ cursor: number }>('GET', '/api/overlay/bootstrap', { token: s.reviewerToken });
  const cursor = boot.json.cursor;
  const made = await draft(s);
  await s.api('PATCH', `/api/notes/${made.id}`, { token: s.reviewerToken, body: { comment: 'edited' } });

  const replay = await stream(`?since=${cursor}`, {}, (events) => events.length >= 2);
  assert.equal(replay.response.status, 200);
  assert.equal(replay.response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(replay.response.headers.get('cache-control'), 'no-store');
  assert.ok(replay.raw.startsWith(': connected\n\n'), 'a comment line opens the stream');
  assert.deepEqual(replay.events.map((e) => [e.type, e.reason]), [['note.created', 'created'], ['note.updated', 'edited']]);
  const first = replay.events[0] as ServerEvent;
  assert.ok(first.id > cursor);
  assert.match(replay.raw, new RegExp(`id: ${first.id}\\nevent: note\\.created\\ndata: \\{`));
  assert.equal(first.type === 'note.created' ? first.note.comment : '', 'edited', 'an event carries the note as it stands now');

  // Last-Event-ID does the same as `since`.
  const resumed = await stream('', { 'last-event-id': String(first.id) }, (events) => events.length >= 1);
  assert.deepEqual(resumed.events.map((e) => e.id), [(replay.events[1] as ServerEvent).id]);

  // Live: nothing replayed without a cursor, then what happens next.
  const live = stream('', {}, (events) => events.some((e) => e.type === 'round.sent'));
  await sleep(200);
  const sent = await s.api<{ round: { id: string } }>('POST', '/api/rounds', { token: s.reviewerToken, body: { site: s.site.id, note_ids: [made.id] } });
  const got = await live;
  assert.deepEqual(got.events.map((e) => e.type), ['note.updated', 'round.sent']);
  const round = got.events[1] as ServerEvent;
  assert.equal(round.type === 'round.sent' ? round.round.id : '', sent.json.round.id);
  assert.match(round.type === 'round.sent' ? round.round.delivery.detail : '', /Claude Code session/, 'the round event comes after the delivery outcome is recorded');

  // A deleted draft is told by id.
  const gone = await draft(s);
  const before = (await s.api<{ cursor: number }>('GET', '/api/overlay/bootstrap', { token: s.reviewerToken })).json.cursor;
  await s.api('DELETE', `/api/notes/${gone.id}`, { token: s.reviewerToken });
  const deleted = await stream(`?since=${before}`, {}, (events) => events.length >= 1);
  assert.deepEqual(deleted.events, [{ id: deleted.events[0]?.id, type: 'note.deleted', site_id: s.site.id, note_id: gone.id, reason: 'deleted' }]);
});

test('an agent token on the stream never gets a draft', async () => {
  const cursor = (await s.api<{ cursor: number }>('GET', '/api/overlay/bootstrap', { token: s.reviewerToken })).json.cursor;
  const d = await draft(s);
  const sent = await sendRound(s, 1);
  const abort = new AbortController();
  const response = await fetch(`${s.url}/api/events?site=${s.site.id}&since=${cursor}`, { headers: { authorization: `Bearer ${s.agentToken}` }, signal: abort.signal });
  let raw = '';
  const timer = setTimeout(() => abort.abort(), 3000);
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      raw += new TextDecoder().decode(chunk);
      if (raw.includes('round.sent')) break;
    }
  } catch {
    // aborted
  }
  clearTimeout(timer);
  abort.abort();
  assert.ok(!raw.includes(d.id), 'the draft that was never sent stays out');
  assert.ok(raw.includes((sent.notes[0] as { id: string }).id));
});
