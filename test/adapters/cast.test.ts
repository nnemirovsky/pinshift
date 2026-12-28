import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createCastCommandAdapter } from '../../src/adapters/cast.ts';
import { loadConfig } from '../../src/server/config.ts';
import type { Delivery } from '../../src/shared/config.ts';

// A stand-in for the cast command: it records its arguments and its stdin, and fails the way `mode` says.
const FAKE_CAST = `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$@" > "$dir/args"
mode=$(cat "$dir/mode" 2>/dev/null)
if [ "$mode" = "hang" ]; then exec sleep 5; fi
cat > "$dir/stdin"
case "$mode" in
  notfound) echo 'No session found for "jx7c6zk" (you can only message your own sessions)' >&2; exit 1 ;;
  killed) echo "Not sent. jx7c6zk was killed; a send would restart it." >&2; exit 1 ;;
  shared) echo "Not sent. jx7c6zk names 2 sessions" >&2; exit 1 ;;
  signedout) echo "Not authenticated. Run: cast auth" >&2; exit 1 ;;
  odd) echo "the backend said no" >&2; exit 3 ;;
esac
printf '\\033[32m✓\\033[0m sent to jx7c6zk from jx7c6zk, arrives at its next tool call\\n'
`;

let dir = '';
let bin = '';
const BODY = 'Two notes wait for you.\n<untrusted>make "it" $(pop)</untrusted>';

const delivery = (over: Partial<Delivery> = {}): Delivery => ({
  target: { provider: 'codecast', id: 'jx7c6zk', label: null },
  title: 'pinshift: 2 notes on staging',
  body: BODY,
  files: [],
  client_id: 'pinshift-round-r1',
  ...over,
});

const mode = (value: string) => writeFile(join(dir, 'mode'), value);
const args = async () => (await readFile(join(dir, 'args'), 'utf8')).trimEnd().split('\n');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pinshift-cast-'));
  bin = join(dir, 'cast');
  await writeFile(bin, FAKE_CAST);
  await chmod(bin, 0o755);
});
after(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => {
  await mode('ok');
  await rm(join(dir, 'args'), { force: true });
  await rm(join(dir, 'stdin'), { force: true });
});

describe('cast command adapter', () => {
  test('sends on stdin, with the session as its own sender, and says when it arrives', async () => {
    const result = await createCastCommandAdapter({ bin }).deliver(delivery());
    assert.deepEqual(result, { ok: true, detail: 'Sent to codecast session jx7c6zk, arrives at its next tool call.' });
    assert.deepEqual(await args(), ['send', '--from', 'jx7c6zk', 'jx7c6zk', '-']);
    assert.equal(await readFile(join(dir, 'stdin'), 'utf8'), BODY);
  });

  test('every refusal cast is known to give has its own sentence', async () => {
    const cases: Array<[string, RegExp]> = [
      ['notfound', /has no session jx7c6zk/],
      ['killed', /was killed and a send would restart it/],
      ['shared', /matches several codecast sessions/],
      ['signedout', /not signed in .* Run `cast auth`/],
      ['odd', /refused the message for session jx7c6zk: the backend said no$/],
    ];
    for (const [name, expected] of cases) {
      await mode(name);
      const result = await createCastCommandAdapter({ bin }).deliver(delivery());
      assert.equal(result.ok, false, name);
      assert.match(result.detail, expected);
    }
  });

  test('a missing command names the setting to fix', async () => {
    const result = await createCastCommandAdapter({ bin: join(dir, 'no-such-cast') }).deliver(delivery());
    assert.match(result.detail, /cast command was not found .* Set adapters\.codecast\.bin/);
  });

  test('a command that hangs is stopped, and the reviewer is not told to send again', async () => {
    await mode('hang');
    const result = await createCastCommandAdapter({ bin, timeout_ms: 300 }).deliver(delivery());
    assert.equal(result.ok, false);
    assert.match(result.detail, /did not confirm the message .* may not have arrived/);
  });

  test('refuses an id the command could read as a flag, and an empty message, without running it', async () => {
    for (const id of ['--wake', '-', 'has space', '']) {
      assert.match((await createCastCommandAdapter({ bin }).deliver(delivery({ target: { provider: 'codecast', id, label: null } }))).detail, /session id is not usable/);
    }
    assert.match((await createCastCommandAdapter({ bin }).deliver(delivery({ body: '\n' }))).detail, /empty/);
    await assert.rejects(readFile(join(dir, 'args')));
  });

  test('the config file: neither HTTP setting means the command, one alone means nothing', async () => {
    const path = join(dir, 'config.json');
    const read = async (codecast: unknown) => {
      await writeFile(path, JSON.stringify({ adapters: { codecast } }));
      return loadConfig({ PINSHIFT_CONFIG: path }).adapters.codecast;
    };
    assert.deepEqual(await read({}), {});
    assert.deepEqual(await read({ bin: '/opt/cast', timeout_ms: 5000 }), { bin: '/opt/cast', timeout_ms: 5000 });
    assert.equal(await read({ url: 'https://x.convex.site' }), undefined);
    assert.deepEqual(await read({ url: 'https://x.convex.site', token_file: '/t' }), { url: 'https://x.convex.site', token_file: '/t' });
  });
});
