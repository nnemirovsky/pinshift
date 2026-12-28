import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createDeliverer } from '../../src/adapters/index.ts';
import { safeText } from '../../src/adapters/util.ts';
import type { Delivery, PinshiftConfig } from '../../src/shared/config.ts';

const config = (adapters: PinshiftConfig['adapters']): PinshiftConfig => ({
  listen: { host: '127.0.0.1', port: 7467 },
  public_url: 'https://pinshift.example.ts.net',
  data_dir: '/tmp/pinshift-test',
  adapters,
});

const delivery = (provider: Delivery['target']['provider']): Delivery => ({
  target: { provider, id: 'abc', label: null },
  title: 't',
  body: 'b',
  files: [],
  client_id: 'c1',
});

describe('createDeliverer', () => {
  test('supports only what is configured, and never `claude` or `other`', () => {
    const none = createDeliverer(config({}));
    assert.equal(none.supports('codecast'), false);
    assert.equal(none.supports('t3'), false);
    assert.equal(none.supports('other'), false);

    const both = createDeliverer(config({ codecast: { url: 'https://x.convex.site', token_file: '/nope' }, t3: {} }));
    assert.equal(both.supports('codecast'), true);
    assert.equal(both.supports('t3'), true);
    assert.equal(both.supports('other'), false);
    assert.equal(both.supports('claude'), false);
    assert.equal(none.supports('claude'), false);
  });

  test('a codecast entry without an address or token file is not an adapter', () => {
    const half = createDeliverer(config({ codecast: { url: '', token_file: '/x' } }));
    assert.equal(half.supports('codecast'), false);
  });

  test('a codecast entry with neither uses the cast command', () => {
    assert.equal(createDeliverer(config({ codecast: {} })).supports('codecast'), true);
  });

  test('says plainly when nothing can carry the message', async () => {
    const none = createDeliverer(config({}));
    assert.deepEqual(await none.deliver(delivery('t3')), {
      ok: false,
      detail: 'No t3 adapter is configured, so nothing was sent. The notes wait until the agent lists them.',
    });
    assert.match((await none.deliver(delivery('other'))).detail, /no wake-up adapter/);
  });

  test('a Claude Code session is never pushed to, whatever is configured', async () => {
    const both = createDeliverer(config({ codecast: { url: 'https://x.convex.site', token_file: '/nope' }, t3: {} }));
    assert.deepEqual(await both.deliver(delivery('claude')), {
      ok: false,
      detail: 'A Claude Code session picks its notes up through its channel or `pinshift watch`, so nothing was pushed.',
    });
  });

  test('routes by provider', async () => {
    const calls: string[] = [];
    const fakeFetch = (async () => {
      calls.push('codecast');
      return new Response(JSON.stringify({ to_short_id: 'abc', arrives: 'now' }), { status: 200 });
    }) as typeof fetch;
    // The token file does not exist, so codecast answers with that sentence and t3 with its own.
    const both = createDeliverer(config({ codecast: { url: 'https://x.convex.site', token_file: '/definitely/not/here' }, t3: { bin: '/definitely/not/t3' } }), {
      codecast: { fetch: fakeFetch },
    });
    assert.match((await both.deliver(delivery('codecast'))).detail, /token file/);
    assert.match((await both.deliver(delivery('t3'))).detail, /t3 command was not found/);
    assert.deepEqual(calls, []);
  });
});

describe('safeText', () => {
  test('replaces a secret in every form a server might quote it in', () => {
    const secret = 'ab"c d/e';
    const text = `raw ${secret} json ${JSON.stringify(secret)} url ${encodeURIComponent(secret)}`;
    const out = safeText(text, [secret], 500);
    assert.ok(!out.includes(secret));
    assert.ok(!out.includes(encodeURIComponent(secret)));
    assert.equal(out, 'raw [token] json "[token]" url [token]');
  });
  test('removes control and bidi characters and keeps one line', () => {
    assert.equal(safeText('a\u001b[31mb\n\u202ec\u200bd', []), 'a [31mb c d');
  });
  test('cuts long text', () => {
    assert.equal(safeText('x'.repeat(50), [], 10).length, 10);
  });
});
