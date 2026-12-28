import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createT3Adapter } from '../../src/adapters/t3.ts';
import type { Delivery } from '../../src/shared/config.ts';

// A stand-in for the t3 command: it records its arguments and its stdin, and fails the way `mode` says.
const FAKE_T3 = `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$@" > "$dir/args"
mode=$(cat "$dir/mode" 2>/dev/null)
if [ "$mode" = "hang" ]; then exec sleep 5; fi
cat > "$dir/stdin"
case "$mode" in
  notfound) echo "Error: thread not found" >&2; exit 1 ;;
  down) echo "Error: connect ECONNREFUSED 127.0.0.1:3773" >&2; exit 1 ;;
  odd) echo "first line" >&2; echo "the turn was rejected by policy" >&2; exit 3 ;;
esac
echo '{"ok":true}'
`;

let dir = '';
let bin = '';
const BODY = 'Two notes wait for you.\n<untrusted>make "it" $(pop)</untrusted>';

const delivery = (over: Partial<Delivery> = {}): Delivery => ({
  target: { provider: 't3', id: 'mcp:launch:d9392e26561f', label: null },
  title: 'pinshift: 2 notes on staging',
  body: BODY,
  files: [{ path: '/tmp/shot.png', mime: 'image/png', name: 'shot.png' }],
  client_id: 'pinshift-round-r1',
  ...over,
});

const mode = (value: string) => writeFile(join(dir, 'mode'), value);
const args = async () => (await readFile(join(dir, 'args'), 'utf8')).trimEnd().split('\n');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pinshift-t3-'));
  bin = join(dir, 't3');
  await writeFile(bin, FAKE_T3);
  await chmod(bin, 0o755);
});
after(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => {
  await mode('ok');
  await rm(join(dir, 'args'), { force: true });
  await rm(join(dir, 'stdin'), { force: true });
});

describe('t3 adapter', () => {
  test('runs `t3 thread send --json <thread> -` with the message on stdin', async () => {
    const result = await createT3Adapter({ bin }).deliver(delivery());
    assert.deepEqual(result, { ok: true, detail: 'Sent to T3 thread mcp:launch:d9392e26561f.' });
    assert.deepEqual(await args(), ['thread', 'send', '--json', 'mcp:launch:d9392e26561f', '-']);
    assert.equal(await readFile(join(dir, 'stdin'), 'utf8'), BODY);
  });

  test('the message is never a process argument', async () => {
    await createT3Adapter({ bin }).deliver(delivery());
    assert.ok(!(await args()).some((arg) => arg.includes('untrusted') || arg.includes('notes')));
  });

  test('passes the base directory when one is set', async () => {
    await createT3Adapter({ bin, base_dir: '/srv/t3' }).deliver(delivery());
    assert.deepEqual(await args(), ['thread', 'send', '--base-dir', '/srv/t3', '--json', 'mcp:launch:d9392e26561f', '-']);
  });

  test('a missing command names the setting to fix', async () => {
    const result = await createT3Adapter({ bin: join(dir, 'no-such-t3') }).deliver(delivery());
    assert.equal(result.ok, false);
    assert.match(result.detail, /t3 command was not found .* Set adapters\.t3\.bin/);
  });

  test('an unknown thread says to attach again', async () => {
    await mode('notfound');
    const result = await createT3Adapter({ bin }).deliver(delivery());
    assert.deepEqual(result, { ok: false, detail: 'T3 has no thread mcp:launch:d9392e26561f on this machine. Attach the thread again from inside it.' });
  });

  test('a T3 that is not running says to start it', async () => {
    await mode('down');
    assert.deepEqual(await createT3Adapter({ bin }).deliver(delivery()), { ok: false, detail: 'T3 Code is not running on this machine. Start it, then send the round again.' });
  });

  test('any other failure carries the last line t3 printed', async () => {
    await mode('odd');
    assert.deepEqual(await createT3Adapter({ bin }).deliver(delivery()), {
      ok: false,
      detail: 'T3 refused the message for thread mcp:launch:d9392e26561f: the turn was rejected by policy',
    });
  });

  test('a command that hangs is stopped and reported', async () => {
    await mode('hang');
    const started = Date.now();
    const result = await createT3Adapter({ bin, timeout_ms: 300 }).deliver(delivery());
    assert.equal(result.ok, false);
    assert.match(result.detail, /did not take the message within/);
    assert.ok(Date.now() - started < 3000);
  });

  test('refuses a thread id the command could read as a flag, without running it', async () => {
    for (const id of ['--base-dir', '-', 'has space', '']) {
      const result = await createT3Adapter({ bin }).deliver(delivery({ target: { provider: 't3', id, label: null } }));
      assert.equal(result.ok, false);
      assert.match(result.detail, /thread id is not usable/);
    }
    await assert.rejects(readFile(join(dir, 'args')));
  });

  test('refuses an empty message', async () => {
    assert.match((await createT3Adapter({ bin }).deliver(delivery({ body: '\n' }))).detail, /empty/);
  });
});
