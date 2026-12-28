import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { ApiError, AttachResponse, BootstrapResponse, ListNotesResponse, MessageResponse, NoteResponse, SendRoundResponse, SiteResponse, WaitResponse } from '../../src/shared/api.ts';
import type { Round } from '../../src/shared/types.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { draft, noteInput, ORIGIN, sendRound } from '../helpers.ts';

let p: TestService;
let staging: TestService;
let binding: AttachResponse['binding'];
const WORKER = { 'x-pinshift-session': 't3:worker' };

before(async () => {
  p = await startTestService({ mode: 'production' });
  staging = await startTestService();
  binding = (await p.api<AttachResponse>('POST', '/api/attach', { token: p.agentToken, headers: WORKER, body: { site: 'test', branch: 'main' } })).json.binding;
  await p.api('POST', '/api/attach', { token: p.agentToken, headers: { 'x-pinshift-session': 'codecast:second' }, body: { site: 'test' } });
});
after(async () => {
  await p.close();
  await staging.close();
});

function page(s: TestService, path: string, cookie: string | null = s.reviewerCookie, init: RequestInit = {}): Promise<Response> {
  return fetch(s.url + path, { redirect: 'manual', ...init, headers: { ...(cookie ? { cookie } : {}), ...((init.headers as Record<string, string>) ?? {}) } });
}

function field(html: string, name: string): string {
  return new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] as string;
}

function items(html: string): string[] {
  return [...html.matchAll(/name="item" value="([^"]+)"/g)].map((m) => m[1] as string);
}

function submit(s: TestService, id: string, form: Record<string, string | string[]>, opts: { cookie?: string | null; origin?: string | null; referer?: string } = {}): Promise<Response> {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(form)) for (const v of Array.isArray(value) ? value : [value]) body.append(key, v);
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (opts.origin !== null) headers.origin = opts.origin ?? s.url;
  if (opts.referer) headers.referer = opts.referer;
  return page(s, `/confirm/${id}`, opts.cookie === undefined ? s.reviewerCookie : opts.cookie, { method: 'POST', body: body.toString(), headers });
}

test('a review link sets a first-party cookie and redirects to the page with a page token', async () => {
  const entry = await fetch(staging.reviewLink, { redirect: 'manual' });
  assert.equal(entry.status, 302);
  const location = entry.headers.get('location') as string;
  assert.ok(location.startsWith(`${ORIGIN}/#pinshift=ps_r_`), 'without `to` it opens the first origin');
  assert.equal(entry.headers.get('cache-control'), 'no-store');
  assert.equal(entry.headers.get('referrer-policy'), 'no-referrer');
  const cookie = entry.headers.get('set-cookie') as string;
  // The test service is plain http, so the name has no __Host- prefix and there is no Secure.
  assert.match(cookie, /^pinshift_reviewer=[A-Za-z0-9_-]{20,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
  assert.ok(!cookie.includes('Secure'));

  const token = location.split('#pinshift=')[1] as string;
  const boot = await staging.api<BootstrapResponse>('GET', '/api/overlay/bootstrap', { token });
  assert.equal(boot.status, 200);
  assert.equal(boot.json.reviewer.name, 'tester');
  assert.equal(boot.json.renew_url, `${staging.url}/renew?site=${staging.site.id}`);
  assert.equal(boot.json.confirm_url, null);

  const to = await fetch(`${staging.reviewLink}?to=${encodeURIComponent(`${ORIGIN}/pricing?plan=pro#top`)}`, { redirect: 'manual', headers: { cookie: cookie.split(';')[0] as string } });
  assert.ok(to.headers.get('location')?.startsWith(`${ORIGIN}/pricing?plan=pro#pinshift=`));
  assert.equal(to.headers.get('set-cookie'), null, 'a browser that already has the cookie keeps it');

  // The cookie is for the service's own pages only: it is no API credential.
  const viaCookie = await fetch(`${staging.url}/api/overlay/bootstrap`, { headers: { cookie: cookie.split(';')[0] as string } });
  assert.equal(viaCookie.status, 401);
});

test('a review link never redirects off the site', async () => {
  for (const to of ['https://evil.example/', 'http://localhost:3000.evil.example/', 'javascript:alert(1)', '//evil.example', 'http://localhost:3001/', 'not a url']) {
    const r = await fetch(`${staging.reviewLink}?to=${encodeURIComponent(to)}`, { redirect: 'manual' });
    assert.equal(r.status, 400, to);
    assert.equal(r.headers.get('location'), null, to);
    assert.equal(r.headers.get('set-cookie'), null, to);
    assert.match(r.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(await r.text(), /This link cannot open that page/);
  }
  const unknown = await fetch(`${staging.url}/r/not-a-code`, { redirect: 'manual' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get('location'), null);
});

test('page tokens live 30 days on staging and 8 hours on production', async () => {
  const hours = async (s: TestService): Promise<number> => {
    const boot = await s.api<BootstrapResponse>('GET', '/api/overlay/bootstrap', { token: s.reviewerToken });
    return (Date.parse(boot.json.token_expires_at as string) - Date.now()) / 3_600_000;
  };
  const onStaging = await hours(staging);
  assert.ok(onStaging > 30 * 24 - 1 && onStaging <= 30 * 24, `staging: ${onStaging}`);
  const onProduction = await hours(p);
  assert.ok(onProduction > 7.9 && onProduction <= 8, `production: ${onProduction}`);

  const site = (await p.api<{ sites: SiteResponse['site'][] }>('GET', '/api/sites', { token: p.agentToken })).json.sites[0];
  assert.equal(site?.mode, 'production');
  assert.equal(site?.capture, 'off', 'production defaults to no screenshots');
  assert.equal(staging.site.capture, 'element');
});

test('renew hands out a new page token for a good cookie, and a 401 page otherwise', async () => {
  const ok = await page(staging, `/renew?site=${staging.site.id}&to=${encodeURIComponent(`${ORIGIN}/about`)}`);
  assert.equal(ok.status, 302);
  const location = ok.headers.get('location') as string;
  assert.ok(location.startsWith(`${ORIGIN}/about#pinshift=ps_r_`));
  const fresh = location.split('#pinshift=')[1] as string;
  assert.notEqual(fresh, staging.reviewerToken);
  assert.equal((await staging.api('GET', '/api/overlay/bootstrap', { token: fresh })).status, 200);
  assert.equal((await staging.api('GET', '/api/overlay/bootstrap', { token: staging.reviewerToken })).status, 200, 'the old one works until it expires');

  for (const cookie of [null, 'pinshift_reviewer=forged', p.reviewerCookie]) {
    const no = await page(staging, `/renew?site=${staging.site.id}`, cookie);
    assert.equal(no.status, 401);
    assert.equal(no.headers.get('location'), null);
    assert.match(await no.text(), /Open the review link again/);
  }
  const off = await page(staging, `/renew?site=${staging.site.id}&to=${encodeURIComponent('https://evil.example/')}`);
  assert.equal(off.status, 400);
});

test('on a production site a send, a message and a reopen wait for confirmation and stay invisible to agents', async () => {
  const a = await draft(p);
  const b = await draft(p, { comment: 'Second note' });
  const cursor = (await p.api<WaitResponse>('GET', '/api/wait?timeout=0', { token: p.agentToken })).json.cursor;

  const sent = await p.api<SendRoundResponse>('POST', '/api/rounds', { token: p.reviewerToken, body: { site: p.site.id, note_ids: [a.id, b.id] } });
  assert.equal(sent.status, 201);
  assert.equal(sent.json.round, null);
  assert.match(sent.json.confirm_url as string, new RegExp(`^${p.url}/confirm/c_[0-9a-f]{24}$`));
  for (const note of sent.json.notes) {
    assert.equal(note.status, 'draft');
    assert.deepEqual(note.pending.map((x) => [x.kind, x.body]), [['send', null]]);
  }
  // Sending the same drafts again adds nothing.
  const resent = await p.api<SendRoundResponse>('POST', '/api/rounds', { token: p.reviewerToken, body: { site: p.site.id, note_ids: [a.id] } });
  assert.equal(resent.json.confirm_url, sent.json.confirm_url);
  assert.equal(resent.json.notes[0]?.pending.length, 1);

  const boot = await p.api<BootstrapResponse>('GET', '/api/overlay/bootstrap', { token: p.reviewerToken });
  assert.equal(boot.json.confirm_url, sent.json.confirm_url);

  // Nothing reached an agent.
  assert.equal(p.deliveries.length, 0);
  assert.deepEqual((await p.api<{ rounds: Round[] }>('GET', '/api/rounds', { token: p.agentToken })).json.rounds, []);
  assert.deepEqual((await p.api<ListNotesResponse>('GET', '/api/notes?status=all', { token: p.agentToken })).json.notes, []);
  assert.equal((await p.api('GET', `/api/notes/${a.id}`, { token: p.agentToken })).status, 404);
  assert.equal((await p.api<WaitResponse>('GET', `/api/wait?timeout=0&since=${cursor}`, { token: p.agentToken })).json.timed_out, true);

  // A message and a reopen on a note an agent already has behave the same way. An agent or admin acts directly.
  const direct = await sendRound(p, 1, {}, p.adminToken);
  assert.ok(direct.round, 'a token that is not a page token is not held back');
  const id = (direct.notes[0] as { id: string }).id;
  const before = p.deliveries.length;
  const said = await p.api<MessageResponse>('POST', `/api/notes/${id}/messages`, { token: p.reviewerToken, body: { body: 'Hold this back' } });
  assert.equal(said.status, 201);
  assert.equal(said.json.message, null);
  assert.equal(said.json.confirm_url, sent.json.confirm_url, 'one open confirmation collects everything');
  assert.deepEqual(said.json.note.pending.map((x) => [x.kind, x.body]), [['message', 'Hold this back']]);
  assert.equal(said.json.note.thread.length, 0);

  await p.api('POST', `/api/notes/${id}/resolve`, { token: p.agentToken, headers: WORKER, body: { summary: 'done' } });
  const reopen = await p.api<MessageResponse>('POST', `/api/notes/${id}/reopen`, { token: p.reviewerToken, body: { comment: 'Not right yet' } });
  assert.equal(reopen.json.message, null);
  assert.equal(reopen.json.note.status, 'fixed', 'the note is unchanged until confirmed');
  assert.deepEqual(reopen.json.note.pending.map((x) => x.kind), ['message', 'reopen']);
  assert.equal(p.deliveries.length, before);

  const agentView = await p.api<NoteResponse>('GET', `/api/notes/${id}`, { token: p.agentToken });
  assert.deepEqual(agentView.json.note.pending, []);
  assert.equal(agentView.json.note.thread.length, 0);
  assert.ok(!JSON.stringify(agentView.json).includes('Hold this back'));

  // Accepting, and drafting, need no confirmation.
  const accepted = await p.api<NoteResponse>('POST', `/api/notes/${id}/accept`, { token: p.reviewerToken });
  assert.equal(accepted.json.note.status, 'accepted');
  assert.equal((await p.api('PATCH', `/api/notes/${b.id}`, { token: p.reviewerToken, body: { comment: 'Second note, edited' } })).status, 200);

  // A plain reviewer token has no browser session to confirm with.
  const plain = (await p.api<{ secret: string }>('POST', '/api/tokens', { token: p.adminToken, body: { kind: 'reviewer', name: 'plain', site: 'test' } })).json.secret;
  const c = await draft(p, {}, plain);
  const refused = await p.api<ApiError>('POST', '/api/rounds', { token: plain, body: { site: p.site.id, note_ids: [c.id] } });
  assert.equal(refused.status, 403);
  assert.match(refused.json.error.message, /Open the review link/);
  await p.api('DELETE', `/api/notes/${c.id}`, { token: plain });
});

test('the confirmation page lists exactly what goes out, refuses framing, and escapes everything', async () => {
  const evil = await draft(p, {
    comment: '<script>alert("xss")</script> & "quotes"',
    path: '/checkout',
    text_edit: { attr: null, from: '<b>Pay</b>', to: '<img src=x onerror=alert(1)>' },
    style_edits: [{ target: 'button', property: 'font-size', from: '14px', to: '18px"><script>1</script>', computed: null, locked: false, rule: null }],
    layout_edit: { type: 'move', dx: 4, dy: -8 },
  });
  const sent = await p.api<SendRoundResponse>('POST', '/api/rounds', { token: p.reviewerToken, body: { site: p.site.id, note_ids: [evil.id] } });
  const url = sent.json.confirm_url as string;
  const id = url.split('/confirm/')[1] as string;

  const shown = await page(p, `/confirm/${id}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'");
  assert.equal(shown.headers.get('x-frame-options'), 'DENY');
  assert.equal(shown.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(shown.headers.get('cache-control'), 'no-store');
  assert.match(shown.headers.get('content-type') ?? '', /^text\/html; charset=utf-8/);
  const html = await shown.text();
  assert.ok(!/<script/i.test(html), 'the page carries no script at all');
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &quot;quotes&quot;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('18px&quot;&gt;&lt;script&gt;1&lt;/script&gt;'));
  assert.ok(html.includes('- font-size: 14px'));
  assert.ok(html.includes('move by 4 px, -8 px'));
  assert.ok(html.includes(`Note #${evil.seq}`));
  assert.ok(html.includes('/checkout'));
  // The earlier test left two sends, a message and a reopen in the same confirmation.
  assert.ok(html.includes('Hold this back'));
  assert.ok(html.includes('Not right yet'));
  assert.ok(html.includes('Second note, edited'));
  assert.equal(items(html).length, 5);
  // The sessions of the site, the routed default preselected, and the way out.
  assert.ok(html.includes(`value="${binding.id}"`));
  assert.ok(html.includes('t3:worker'));
  assert.ok(html.includes('codecast:second'));
  assert.ok(html.includes('No session, leave in the inbox'));
  assert.equal([...html.matchAll(/type="radio"[^>]* checked/g)].length, 1);
  assert.ok(html.includes(`value="${binding.id}" checked`), 'the session seen last (it resolved a note a moment ago) is the routed default');
  assert.ok(html.includes('A message or a note sent back goes to the session that already has that note'));

  // Only the browser that made the items sees them.
  assert.equal((await page(p, `/confirm/${id}`, null)).status, 401);
  assert.equal((await page(p, `/confirm/${id}`, 'pinshift_reviewer=forged')).status, 401);
  const stranger = await fetch(p.reviewLink, { redirect: 'manual' });
  const strangerCookie = (stranger.headers.get('set-cookie') as string).split(';')[0] as string;
  assert.equal((await page(p, `/confirm/${id}`, strangerCookie)).status, 404);
  assert.equal((await page(p, '/confirm/c_000000000000000000000000')).status, 404);
  const bearerOnly = await fetch(`${p.url}/confirm/${id}`, { headers: { authorization: `Bearer ${p.reviewerToken}` } });
  assert.equal(bearerOnly.status, 401, 'the page token the reviewed page holds cannot open it');
});

test('confirming needs the cookie, the CSRF token, the right origin and an unchanged list, then sends it all', async () => {
  const boot = await p.api<BootstrapResponse>('GET', '/api/overlay/bootstrap', { token: p.reviewerToken });
  const id = (boot.json.confirm_url as string).split('/confirm/')[1] as string;
  const html = await (await page(p, `/confirm/${id}`)).text();
  const csrf = field(html, 'csrf');
  const state = field(html, 'state');
  const all = items(html);
  const good = { csrf, state, item: all, target: binding.id };
  const count = async (): Promise<number> => (await p.api<{ rounds: Round[] }>('GET', '/api/rounds', { token: p.agentToken })).json.rounds.length;
  const roundsBefore = await count();
  const deliveriesBefore = p.deliveries.length;

  const refusals: Array<[string, Promise<Response>, number, RegExp]> = [
    ['no cookie', submit(p, id, good, { cookie: null }), 401, /Open the review link again/],
    ['another origin', submit(p, id, good, { origin: ORIGIN }), 403, /did not come from the confirmation page/],
    ['no origin and no referer', submit(p, id, good, { origin: null }), 403, /did not come from the confirmation page/],
    ['a foreign referer', submit(p, id, good, { origin: null, referer: 'https://evil.example/x' }), 403, /did not come from/],
    ['no CSRF token', submit(p, id, { ...good, csrf: '' }), 403, /form is not valid/],
    ['a wrong CSRF token', submit(p, id, { ...good, csrf: csrf.replace(/^./, csrf[0] === 'a' ? 'b' : 'a') }), 403, /form is not valid/],
    ['a session that is not on the site', submit(p, id, { ...good, target: 'b_nope' }), 400, /not available/],
  ];
  for (const [what, pending, status, text] of refusals) {
    const r = await pending;
    assert.equal(r.status, status, what);
    assert.match(await r.text(), text, what);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
  }
  const json = await page(p, `/confirm/${id}`, p.reviewerCookie, { method: 'POST', body: JSON.stringify(good), headers: { 'content-type': 'application/json', origin: p.url } });
  assert.equal(json.status, 400, 'only a form post counts');
  assert.equal(await count(), roundsBefore, 'nothing was sent by any refused request');

  // The list changes after the page was rendered: the old form is refused.
  const late = await draft(p, { comment: 'Added after the page was open' });
  await p.api('POST', '/api/rounds', { token: p.reviewerToken, body: { site: p.site.id, note_ids: [late.id] } });
  const stale = await submit(p, id, good);
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /This changed since you opened it, reload/);
  assert.equal(await count(), roundsBefore);

  // Reload, untick the late note, and send. A same-origin Referer stands in for a missing Origin.
  const reloaded = await (await page(p, `/confirm/${id}`)).text();
  const fresh = items(reloaded);
  assert.equal(fresh.length, all.length + 1);
  const lateItem = fresh.find((x) => !all.includes(x)) as string;
  const done = await submit(p, id, { csrf: field(reloaded, 'csrf'), state: field(reloaded, 'state'), item: fresh.filter((x) => x !== lateItem), target: binding.id }, { origin: null, referer: `${p.url}/confirm/${id}` });
  assert.equal(done.status, 200);
  const result = await done.text();
  assert.match(result, /<h1>Sent<\/h1>/);
  assert.match(result, /3 notes, one message, one note sent back/);
  assert.match(result, /One unticked item was discarded/);
  assert.match(result, /You can close this tab/);
  assert.equal(done.headers.get('x-frame-options'), 'DENY');

  // One round, to the chosen session, marked as the reviewer's choice.
  const rounds = (await p.api<{ rounds: Round[] }>('GET', '/api/rounds', { token: p.agentToken })).json.rounds;
  assert.equal(rounds.length, roundsBefore + 1);
  const round = rounds[0] as Round;
  assert.equal(round.routed_by, 'reviewer');
  assert.deepEqual(round.target, { provider: 't3', id: 'worker', label: null });
  assert.equal(round.note_ids.length, 3);
  assert.equal(round.delivery.status, 'sent');
  assert.equal(round.sent_by, 'tester');

  const woke = p.deliveries.slice(deliveriesBefore);
  assert.equal(woke.length, 3, 'the round, the message and the reopen each wake the session');
  assert.equal(woke[0]?.client_id, round.id);
  // New notes go where the reviewer chose. The message and the reopen go to the session that note was routed to before.
  assert.deepEqual(woke.map((d) => d.target.id), ['worker', 'second', 'second']);
  assert.ok(!JSON.stringify(woke).includes('alert'), 'no note text in any wake-up');
  assert.ok(!JSON.stringify(woke).includes('Hold this back'));

  const agent = await p.api<ListNotesResponse>('GET', '/api/notes?status=all', { token: p.agentToken });
  const sentNotes = agent.json.notes.filter((n) => n.round_id === round.id);
  assert.equal(sentNotes.length, 3);
  assert.ok(sentNotes.every((n) => n.status === 'open' && n.target?.id === 'worker'));
  const reopened = agent.json.notes.find((n) => n.reopened === 1);
  assert.equal(reopened?.status, 'open');
  assert.ok(reopened?.thread.some((m) => m.body === 'Hold this back' && m.author.kind === 'reviewer'));
  assert.equal(reopened?.thread.at(-1)?.body, 'Not right yet');

  // The unticked note is a draft again with nothing pending, and nothing is left to confirm.
  const lateNow = await p.api<NoteResponse>('GET', `/api/notes/${late.id}`, { token: p.reviewerToken });
  assert.equal(lateNow.json.note.status, 'draft');
  assert.deepEqual(lateNow.json.note.pending, []);
  assert.equal((await p.api<BootstrapResponse>('GET', '/api/overlay/bootstrap', { token: p.reviewerToken })).json.confirm_url, null);
  const twice = await submit(p, id, { csrf: field(reloaded, 'csrf'), state: field(reloaded, 'state'), item: fresh, target: binding.id });
  assert.equal(twice.status, 409);
  assert.equal(await count(), roundsBefore + 1);
  assert.match(await (await page(p, `/confirm/${id}`)).text(), /already sent/);
});

test('confirming with no session leaves the notes in the inbox', async () => {
  const d = await draft(p, { comment: 'For whoever looks' });
  const sent = await p.api<SendRoundResponse>('POST', '/api/rounds', { token: p.reviewerToken, body: { site: p.site.id, note_ids: [d.id] } });
  const id = (sent.json.confirm_url as string).split('/confirm/')[1] as string;
  const html = await (await page(p, `/confirm/${id}`)).text();
  const before = p.deliveries.length;
  const done = await submit(p, id, { csrf: field(html, 'csrf'), state: field(html, 'state'), item: items(html), target: 'none' });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /They wait in the inbox/);
  const round = (await p.api<{ rounds: Round[] }>('GET', '/api/rounds', { token: p.agentToken })).json.rounds[0] as Round;
  assert.equal(round.target, null);
  assert.equal(round.routed_by, 'none');
  assert.equal(p.deliveries.length, before);
});

test('a staging site behaves as before: no confirmation anywhere', async () => {
  const sent = await sendRound(staging, 1);
  assert.ok(sent.round);
  assert.equal(sent.confirm_url, null);
  const id = (sent.notes[0] as { id: string }).id;
  const said = await staging.api<MessageResponse>('POST', `/api/notes/${id}/messages`, { token: staging.reviewerToken, body: { body: 'hello' } });
  assert.equal(said.json.confirm_url, null);
  assert.equal(said.json.message?.body, 'hello');
  assert.deepEqual(said.json.note.pending, []);

  // Turning a site into production flips its capture default, and back is possible.
  const flipped = await staging.api<SiteResponse>('PATCH', `/api/sites/${staging.site.id}`, { token: staging.adminToken, body: { mode: 'production' } });
  assert.deepEqual([flipped.json.site.mode, flipped.json.site.capture], ['production', 'off']);
  const held = await staging.api<SendRoundResponse>('POST', '/api/rounds', { token: staging.reviewerToken, body: { site: staging.site.id, note_ids: [(await draft(staging, noteInput())).id] } });
  assert.equal(held.json.round, null);
  const back = await staging.api<SiteResponse>('PATCH', `/api/sites/${staging.site.id}`, { token: staging.adminToken, body: { mode: 'staging', capture: 'element' } });
  assert.deepEqual([back.json.site.mode, back.json.site.capture], ['staging', 'element']);
  assert.equal((await staging.api('PATCH', `/api/sites/${staging.site.id}`, { token: staging.adminToken, body: { mode: 'live' } })).status, 400);
});
