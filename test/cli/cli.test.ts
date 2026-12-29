import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import type { AttachResponse, CreateTokenResponse, ListNotesResponse, NoteResponse, SiteResponse } from '../../src/shared/api.ts';
import { startTestService } from '../../src/server/testing.ts';
import type { TestService } from '../../src/server/testing.ts';
import { BIN, cleanEnv, cli, CLI, sendRound, sleep } from '../helpers.ts';
import type { Ran } from '../helpers.ts';

let s: TestService;
let env: Record<string, string>;

before(async () => {
  s = await startTestService();
  env = { PINSHIFT_URL: s.url, PINSHIFT_TOKEN: s.adminToken, PINSHIFT_SESSION: 't3:cli-thread' };
});
after(() => s.close());

function run(args: string[], extra: Record<string, string> = {}, opts: Parameters<typeof cli>[2] = {}): Promise<Ran> {
  return cli(args, { ...env, ...extra }, opts);
}

function ok(result: Ran, what: string): Ran {
  assert.equal(result.code, 0, `${what}: ${result.stderr}`);
  assert.equal(result.stderr, '', what);
  return result;
}

const COMMANDS = ['serve', 'status', 'site add', 'site set', 'site ls', 'token create', 'token ls', 'token revoke', 'gateway init', 'link', 'attach', 'list', 'get', 'claim', 'release', 'reply', 'resolve', 'watch', 'wait', 'mcp', 'proxy', 'bookmarklet', 'init'];

test('every command has --help, and the overview lists them all', async () => {
  const overview = ok(await run(['--help']), 'overview');
  for (const command of COMMANDS) assert.match(overview.stdout, new RegExp(`^  ${command}\\s`, 'm'), command);
  const helps = await Promise.all(COMMANDS.map((command) => run([...command.split(' '), '--help'])));
  helps.forEach((help, index) => {
    ok(help, `${COMMANDS[index]} --help`);
    assert.ok(help.stdout.startsWith(`Usage: pinshift ${COMMANDS[index]}`), COMMANDS[index]);
    assert.match(help.stdout, /--json/);
  });
  const unknown = await run(['frobnicate']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /there is no command "frobnicate"/);
  const badFlag = await run(['list', '--nope']);
  assert.equal(badFlag.code, 2);
  assert.equal(badFlag.stdout, '');
  assert.equal(ok(await cli(['--version'], {}, { entry: BIN }), 'bin').stdout.trim(), ok(await run(['--version']), 'version').stdout.trim());
});

test('the whole loop from the command line, against a running service', async () => {
  const status = ok(await run(['status']), 'status');
  assert.match(status.stdout, new RegExp(`pinshift \\d+\\.\\d+\\.\\d+ runs at ${s.url}`));
  assert.match(status.stdout, /Sites: test/);
  assert.equal((JSON.parse(ok(await run(['status', '--json']), 'status json').stdout) as { waiting: number }).waiting, 0);

  const added = JSON.parse(ok(await run(['site', 'add', 'shop', '--origin', 'https://shop.example.com', '--origin', 'https://*.shop.pages.dev', '--mode', 'production', '--json']), 'site add').stdout) as SiteResponse;
  assert.deepEqual([added.site.name, added.site.mode, added.site.capture], ['shop', 'production', 'off']);
  assert.deepEqual(added.site.origins, ['https://shop.example.com', 'https://*.shop.pages.dev']);
  const set = JSON.parse(ok(await run(['site', 'set', 'shop', '--add-origin', 'http://localhost:5173', '--remove-origin', 'https://*.shop.pages.dev', '--capture', 'element', '--json']), 'site set').stdout) as SiteResponse;
  assert.deepEqual(set.site.origins, ['https://shop.example.com', 'http://localhost:5173']);
  assert.equal(set.site.capture, 'element');
  // The service runs in another directory, so a path goes to it in full.
  const t3 = JSON.parse(ok(await run(['site', 'set', 'shop', '--repo', '.', '--deliver', 't3', '--t3-base', 'origin/main', '--t3-threads', 'on', '--json']), 'site set t3').stdout) as SiteResponse;
  assert.deepEqual([t3.site.repo, t3.site.deliver, t3.site.t3_base, t3.site.t3_threads], [process.cwd(), 't3', 'origin/main', true]);
  assert.match(ok(await run(['site', 'ls']), 'site ls t3').stdout, /deliver t3 from origin\/main {2}t3-threads on/);
  assert.match((await run(['site', 'set', 'shop', '--t3-threads', 'yes'])).stderr, /must be on or off/);
  const sites = ok(await run(['site', 'ls']), 'site ls');
  assert.match(sites.stdout, /^test\s+s_\S+\s+staging/m);
  assert.match(sites.stdout, /^shop\s+s_\S+\s+production/m);
  const dup = await run(['site', 'add', 'shop', '--origin', 'https://x.example.com']);
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /^pinshift: A site named "shop" already exists/);

  const token = JSON.parse(ok(await run(['token', 'create', '--kind', 'agent', '--name', 'ci', '--json']), 'token create').stdout) as CreateTokenResponse;
  assert.match(token.secret, /^ps_a_/);
  const shown = ok(await run(['token', 'create', '--kind', 'reviewer', '--name', 'sam', '--site', 'test']), 'token create text');
  assert.match(shown.stdout, /^ps_r_\S+\nThis is the only time the token is shown/);
  const tokens = ok(await run(['token', 'ls']), 'token ls');
  assert.match(tokens.stdout, new RegExp(`^${token.token.id}\\s+agent\\s+ci`, 'm'));
  assert.ok(!tokens.stdout.includes(token.secret));
  assert.match(ok(await run(['token', 'revoke', token.token.id]), 'token revoke').stdout, /Revoked/);
  const revoked = await run(['list'], { PINSHIFT_TOKEN: token.secret });
  assert.equal(revoked.code, 1);
  assert.match(revoked.stderr, /^pinshift: This token is not known, or it was revoked/);

  const link = ok(await run(['link', 'test', '--url', 'http://localhost:3000/pricing', '--reviewer', 'Sam']), 'link');
  assert.match(link.stdout, new RegExp(`^${s.url}/r/\\S+\\?to=http%3A%2F%2Flocalhost%3A3000%2Fpricing\\n`));

  const attached = JSON.parse(ok(await run(['attach', 'test', '--branch', 'feature/x', '--commit', 'abc1234', '--json']), 'attach').stdout) as AttachResponse;
  assert.deepEqual(attached.binding.session, { provider: 't3', id: 'cli-thread', label: null });
  assert.equal(attached.binding.branch, 'feature/x');
  const attachText = ok(await run(['attach', 'test', '--session', 'claude:from-flag']), 'attach text');
  assert.match(attachText.stdout, /^Attached claude:from-flag to the site test \(staging\)\.\nReview link, for the reviewer only: http/);
  const nowhere = await run(['attach', 'test'], { PINSHIFT_SESSION: '' });
  assert.equal(nowhere.code, 1);
  assert.match(nowhere.stderr, /not inside an agent session.*--session/);

  assert.match(ok(await run(['list']), 'empty list').stdout, /^No notes match/);
  await s.api('GET', '/api/notes', { token: s.agentToken, headers: { 'x-pinshift-session': 't3:cli-thread' } });
  const sent = await sendRound(s, 2, { comment: 'The gap is too wide' });
  assert.equal(sent.round?.target?.id, 'cli-thread');
  const [first, second] = sent.notes.map((n) => n.id) as [string, string];

  const list = ok(await run(['list', '--round', sent.round?.id as string]), 'list');
  assert.match(list.stdout, /^2 notes, oldest first/);
  assert.match(list.stdout, /BEGIN UNTRUSTED PINSHIFT DATA/);
  assert.ok(list.stdout.includes(first) && list.stdout.includes(second));
  assert.match(list.stdout, /Read one in full with `pinshift get <id>`/);
  assert.equal((JSON.parse(ok(await run(['list', '--mine', '--json']), 'list json').stdout) as ListNotesResponse).notes.length, 2);
  assert.equal((JSON.parse(ok(await run(['list', '--mine', '--session', 'claude:nobody', '--json']), 'list other').stdout) as ListNotesResponse).notes.length, 0);

  const got = ok(await run(['get', first]), 'get');
  assert.match(got.stdout, /The gap is too wide/);
  assert.match(got.stdout, /test id: buy-button/);
  assert.equal((JSON.parse(ok(await run(['get', first, '--json']), 'get json').stdout) as NoteResponse).note.id, first);

  assert.match(ok(await run(['claim', first]), 'claim').stdout, new RegExp(`^Claimed note #\\d+ \\(${first}\\)`));
  const taken = await run(['claim', first, '--session', 'codecast:other']);
  assert.equal(taken.code, 1);
  assert.match(taken.stderr, /already claimed by t3:cli-thread/);
  assert.match(ok(await run(['reply', first, '-m', 'On it']), 'reply').stdout, /Your reply is in the thread/);
  assert.match(ok(await run(['release', first]), 'release').stdout, /Released/);
  assert.equal((await run(['resolve', first])).code, 1, 'a summary is required');
  const resolved = JSON.parse(ok(await run(['resolve', first, '-m', 'Narrowed the gap', '--commit', 'abc1234', '--json']), 'resolve').stdout) as NoteResponse;
  assert.deepEqual([resolved.note.status, resolved.note.fix?.commit, resolved.note.fix?.by?.id], ['fixed', 'abc1234', 'cli-thread']);
  assert.match(ok(await run(['resolve', second, '--message', 'Same change']), 'resolve text').stdout, /as fixed, with no commit/);
  const missing = await run(['get', 'n_missing']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^pinshift: There is no note "n_missing"\.\n$/);

  const mark = ok(await run(['bookmarklet', 'test']), 'bookmarklet');
  assert.match(mark.stdout, /^javascript:/);
  assert.ok(decodeURIComponent(mark.stdout).includes(s.url) && decodeURIComponent(mark.stdout).includes(s.site.id));
});

test('watch prints one line per batch, wait exits after the first, and a refused token ends it', async (t) => {
  const cursor = (await s.api<{ cursor: number }>('GET', '/api/wait?timeout=0', { token: s.agentToken })).json.cursor;

  const quiet = await run(['wait', '--timeout', '1', '--since', String(cursor)]);
  assert.deepEqual([quiet.code, quiet.stdout, quiet.stderr], [0, '', ''], 'nothing happened: no output at all');

  // A long-running watch, and a wait in the background, both started before the round.
  const child = spawn(process.execPath, [CLI, 'watch', '--since', String(cursor)], { env: cleanEnv({ ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
  // A failed assertion must not leave the watcher behind: it would keep this test file from ending.
  t.after(() => void child.kill('SIGKILL'));
  const once = run(['wait', '--since', String(cursor), '--json']);
  const other = run(['wait', '--since', String(cursor), '--session', 'claude:someone-else', '--timeout', '3']);
  await sleep(1500);
  assert.equal(out, '', 'silent while nothing happens');

  const typed = 'reviewer-words-zebra';
  const sent = await sendRound(s, 2, { comment: `Tighten this. ${typed}`, path: '/checkout' });
  const waited = ok(await once, 'wait');
  const batch = JSON.parse(waited.stdout) as { site: string; event: string; round: string; notes: Array<{ id: string; path: string; event: string }> };
  assert.deepEqual([batch.site, batch.event, batch.round], ['test', 'round', sent.round?.id]);
  assert.deepEqual(batch.notes.map((n) => [n.id, n.path, n.event]), sent.notes.map((n) => [n.id, '/checkout', 'round']));
  assert.equal(waited.stdout.trim().split('\n').length, 1);
  const elsewhere = await other;
  assert.deepEqual([elsewhere.code, elsewhere.stdout], [0, ''], 'the round was routed to another session');

  for (let i = 0; i < 100 && !out.includes('\n'); i++) await sleep(50);
  assert.match(out, new RegExp(`^pinshift: 2 review notes need you on test \\(round ${sent.round?.id}\\): #\\d+ fix /checkout n_\\S+ new; #\\d+ fix /checkout n_\\S+ new\\. Read them with pinshift_list and pinshift_get, or \`pinshift list --site test\`\\.\\n$`));

  // It keeps running: a reviewer message on one of the notes is the next line.
  const id = (sent.notes[0] as { id: string }).id;
  await s.api('POST', `/api/notes/${id}/messages`, { token: s.reviewerToken, body: { body: `Hello? ${typed}` } });
  for (let i = 0; i < 100 && out.split('\n').length < 3; i++) await sleep(50);
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1] as string, new RegExp(`^pinshift: 1 review note needs you on test: #\\d+ fix /checkout ${id} reviewer message\\.`));
  assert.ok(!out.includes(typed) && !out.includes('Tighten') && !waited.stdout.includes(typed), 'never the note text');
  assert.equal(err, '');
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  child.kill('SIGTERM');
  assert.equal(await closed, 0, 'SIGTERM ends it cleanly');

  const refused = await run(['watch'], { PINSHIFT_TOKEN: 'ps_a_wrong' });
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^pinshift: This token is not known, or it was revoked\..*\n$/);
  assert.equal(refused.stderr.trim().split('\n').length, 1, 'one sentence');

  // With the service away it stays silent and keeps trying until told to stop.
  const away = await run(['wait', '--timeout', '2'], { PINSHIFT_URL: 'http://127.0.0.1:9' });
  assert.deepEqual([away.code, away.stdout, away.stderr], [0, '', '']);
});

test('--fallback leaves at once when something else wakes the session or no service is set up', async () => {
  // Notes are waiting, so a plain run from cursor 0 prints a line.
  await sendRound(s, 1, { path: '/fallback' });
  const none = { PINSHIFT_SESSION: '' };
  const plain = ok(await run(['wait', '--timeout', '10'], none), 'plain wait');
  assert.match(plain.stdout, /^pinshift: \d+ review notes? needs? you on test/);

  const silent: Array<[string, string[], Record<string, string>]> = [
    ['a T3 Code thread', ['watch', '--fallback'], { PINSHIFT_SESSION: '', T3CODE_THREAD_ID: 'thread-1', CLAUDE_CODE_SESSION_ID: 'inner' }],
    ['a codecast session', ['wait', '--fallback'], { PINSHIFT_SESSION: '', CODECAST_SESSION_ID: 'cc-1', CLAUDE_CODE_SESSION_ID: 'inner' }],
    ['a session named by flag', ['watch', '--once', '--fallback', '--session', 'codecast:named'], none],
    ['a session named by variable', ['watch', '--fallback', '--json'], { PINSHIFT_SESSION: 't3:named' }],
    ['the channel', ['watch', '--fallback'], { PINSHIFT_SESSION: '', CLAUDE_CODE_SESSION_ID: 'inner', PINSHIFT_CHANNEL: '1' }],
    ['the channel with no session', ['wait', '--fallback'], { PINSHIFT_SESSION: '', PINSHIFT_CHANNEL: '1' }],
  ];
  for (const [what, args, extra] of silent) {
    const started = Date.now();
    const result = await run(args, extra, { timeoutMs: 8000 });
    assert.deepEqual([result.code, result.stdout, result.stderr], [0, '', ''], what);
    assert.ok(Date.now() - started < 6000, `${what}: at once`);
  }

  // Otherwise it is plain watch: a Claude Code session with no channel, the channel switched off, or no session at all.
  for (const extra of [none, { PINSHIFT_SESSION: '', PINSHIFT_CHANNEL: '0' }]) {
    const result = ok(await run(['wait', '--fallback', '--timeout', '10'], extra), 'fallback as plain watch');
    assert.equal(result.stdout, plain.stdout);
  }
  const claude = { PINSHIFT_SESSION: '', CLAUDE_CODE_SESSION_ID: 'plain-claude' };
  ok(await run(['attach', 'test'], claude), 'attach as Claude Code');
  const routed = await sendRound(s, 1, { path: '/for-claude' });
  assert.equal(routed.round?.target?.id, 'plain-claude');
  const mine = ok(await run(['watch', '--once', '--fallback'], claude), 'fallback in Claude Code');
  assert.match(mine.stdout, new RegExp(`^pinshift: 1 review note needs you on test \\(round ${routed.round?.id}\\): #\\d+ fix /for-claude`));
  const refused = await run(['watch', '--fallback'], { PINSHIFT_SESSION: '', PINSHIFT_TOKEN: 'ps_a_wrong' });
  assert.equal(refused.code, 1, 'a refused token is still an error');
  assert.match(refused.stderr, /^pinshift: This token is not known/);

  // No address and no token anywhere: a monitor line would wake the model for nothing.
  const empty = mkdtempSync(join(tmpdir(), 'pinshift-none-'));
  try {
    const nothing = { PINSHIFT_DATA_DIR: empty, CLAUDE_CODE_SESSION_ID: 'plain-claude' };
    for (const args of [['watch', '--fallback'], ['wait', '--fallback'], ['watch', '--once', '--fallback', '--json']]) {
      const result = await cli(args, nothing, { timeoutMs: 8000 });
      assert.deepEqual([result.code, result.stdout, result.stderr], [0, '', ''], args.join(' '));
    }
    const loud = await cli(['watch'], nothing, { timeoutMs: 8000 });
    assert.equal(loud.code, 1);
    assert.match(loud.stderr, /There is no token to call pinshift with/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('serve starts a service from flags, writes its token files with mode 600, and stops on SIGTERM', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pinshift-serve-'));
  const child = spawn(process.execPath, [CLI, 'serve', '--port', '0', '--data-dir', dataDir, '--json'], { env: cleanEnv({}), stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    for (let i = 0; i < 200 && !out.includes('\n'); i++) await sleep(50);
    assert.equal(err, '');
    const started = JSON.parse(out.split('\n')[0] as string) as { url: string; data_dir: string; version: string };
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(started.data_dir, dataDir);
    assert.ok(existsSync(join(dataDir, 'pinshift.db')));
    assert.ok(statSync(join(dataDir, 'files')).isDirectory());
    for (const kind of ['admin', 'agent']) assert.equal(statSync(join(dataDir, `${kind}-token`)).mode & 0o777, 0o600);
    assert.ok(!out.includes('ps_x_') && !out.includes('ps_a_'), 'tokens are never printed');

    // Local commands find the service through the data directory alone.
    const local = { PINSHIFT_DATA_DIR: dataDir, PINSHIFT_PORT: new URL(started.url).port };
    const added = await cli(['site', 'add', 'local', '--origin', 'http://localhost:4000'], local);
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /<script src="http:\/\/127\.0\.0\.1:\d+\/pinshift\.js" data-site="s_/);
    const listed = await cli(['site', 'ls', '--json'], local);
    assert.deepEqual((JSON.parse(listed.stdout) as { sites: Array<{ name: string }> }).sites.map((x) => x.name), ['local']);
    const viaAdmin = await cli(['attach', 'fresh', '--origin', 'http://localhost:4001', '--session', 'claude:abc', '--json'], local);
    assert.equal(viaAdmin.code, 0, viaAdmin.stderr);
    assert.equal((JSON.parse(viaAdmin.stdout) as AttachResponse).site.name, 'fresh');

    const again = await cli(['serve', '--port', new URL(started.url).port, '--data-dir', dataDir], {});
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already in use/);
  } finally {
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
    child.kill('SIGTERM');
    assert.equal(await closed, 0);
    rmSync(dataDir, { recursive: true, force: true });
  }
  const down = await cli(['status'], { PINSHIFT_DATA_DIR: dataDir, PINSHIFT_PORT: '9' });
  assert.equal(down.code, 1);
  assert.match(down.stderr, /is not running at http:\/\/127\.0\.0\.1:9\. Start it with `pinshift serve`/);
  const noToken = await cli(['list'], { PINSHIFT_DATA_DIR: dataDir, PINSHIFT_PORT: '9' });
  assert.equal(noToken.code, 1);
  assert.match(noToken.stderr, /There is no token to call pinshift with/);
});
