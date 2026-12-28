import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { describeGateway, initGateway } from '../../src/cli/gateway.ts';
import worker from '../../src/gateway/worker.ts';

const AUD = 'c'.repeat(64);
const env = { PINSHIFT_SITES: { 'example.com': 's_1' }, ACCESS_TEAM: 'acme', ACCESS_AUD: AUD, PINSHIFT_TOKEN: 'ps_g_x', PINSHIFT_URL: 'http://127.0.0.1:9' };
const ctx = { passThroughOnException: () => undefined };
const realFetch = globalThis.fetch;
let cookie = '';
let asked: Request[] = [];
let page: () => Response;

beforeEach(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('no pair');
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const text = `${enc({ alg: 'RS256', kid: 'k' })}.${enc({ iss: 'https://acme.cloudflareaccess.com', aud: [AUD], exp: Date.now() / 1000 + 60, email: 'a@example.com' })}`;
  cookie = `CF_Authorization=${text}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(text))).toString('base64url')}`;
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k' };
  asked = [];
  page = () => new Response('<html><body>hi</body></html>', { headers: { 'content-type': 'text/html', etag: '"1"', 'cache-control': 'public, max-age=60', 'content-security-policy': "style-src 'nonce-other'; script-src 'self' 'nonce-abc123='" } });
  globalThis.fetch = (async (input: Request | string) => {
    if (typeof input === 'string') return Response.json({ keys: [jwk] });
    asked.push(input);
    return page();
  }) as typeof fetch;
  // A stand-in for the Workers runtime: what is appended goes to the end of the document.
  (globalThis as Record<string, unknown>).HTMLRewriter = class {
    added = '';
    onDocument(h: { end(e: { append(html: string): void }): void }) {
      h.end({ append: (html) => void (this.added += html) });
      return this;
    }
    transform(res: Response): Response {
      const added = this.added;
      return new Response(res.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, string>({ flush: (c) => c.enqueue(added) })).pipeThrough(new TextEncoderStream()), res);
    }
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const get = (headers: Record<string, string>, path = '/') => worker.fetch(new Request(`https://example.com${path}`, { headers: { accept: 'text/html', ...headers } }), { ...env }, ctx);

test('a visitor gets the page exactly as the site made it', async () => {
  for (const headers of [{}, { cookie: 'a=1' }, { cookie: 'CF_Authorization=forged.forged.forged' }] as Array<Record<string, string>>) {
    const answer = await get({ ...headers, 'if-none-match': '"1"' });
    assert.equal(await answer.text(), '<html><body>hi</body></html>');
    assert.equal(answer.headers.get('cache-control'), 'public, max-age=60');
    assert.equal(asked.at(-1)!.headers.get('if-none-match'), '"1"');
  }
});

test('a reviewer gets the tag, with the nonce of the page, in a copy nobody else can be given', async () => {
  const answer = await get({ cookie, 'if-none-match': '"1"' });
  assert.equal(await answer.text(), '<html><body>hi</body></html><script nonce="abc123=" src="/_pinshift/pinshift.js" data-site="s_1" async></script>');
  assert.equal(answer.headers.get('cache-control'), 'private, no-store');
  assert.equal(answer.headers.get('etag'), null);
  assert.equal(asked.at(-1)!.headers.get('if-none-match'), null);
});

test('anything that is not a page is left alone for a reviewer too', async () => {
  page = () => new Response('{}', { headers: { 'content-type': 'application/json', etag: '"2"' } });
  assert.equal((await get({ cookie })).headers.get('etag'), '"2"');
});

test('a Worker with a setting missing serves the site and says so on its own address', async () => {
  const bare = (path: string) => worker.fetch(new Request(`https://example.com${path}`, { headers: { accept: 'text/html', cookie } }), {}, ctx);
  assert.equal(await (await bare('/')).text(), '<html><body>hi</body></html>');
  assert.equal((await bare('/_pinshift/')).status, 503);
});

test('gateway init writes the Worker and keeps settings that were changed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinshift-gw-'));
  try {
    const input = { dir, hosts: ['Example.com=shop', 'app.example.com=s_2'], team: 'acme', aud: AUD, vpcService: null, front: true, name: 'gw' };
    const made = initGateway(input);
    assert.equal(made.needs_vpc_service, true);
    const written = readFileSync(made.config, 'utf8');
    assert.match(written, /"ACCESS_AUD": "[a-f0-9]{64}" \/\/ .*gitleaks:allow/, 'a scanner is told the audience tag is no key');
    assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), '.wrangler/\n');
    const config = JSON.parse(written.replace(/ \/\/ .*$/m, ''));
    assert.deepEqual(config.vars.PINSHIFT_SITES, { 'example.com': 'shop', 'app.example.com': 's_2' });
    assert.deepEqual(config.routes, ['example.com/*', 'app.example.com/*']);
    assert.equal(config.workers_dev, false);
    assert.match(readFileSync(made.worker, 'utf8'), /export\s*\{[\s\S]*default/);
    writeFileSync(made.config, 'mine');
    assert.equal(initGateway(input).config_written, false);
    assert.equal(readFileSync(made.config, 'utf8'), 'mine');

    // An update after a new pinshift: the directory alone is enough.
    writeFileSync(made.worker, 'old');
    const bare = { dir, hosts: [], team: null, aud: null, vpcService: null, front: false, name: 'gw' };
    const updated = initGateway(bare);
    assert.equal(updated.config_written, false);
    assert.equal(readFileSync(made.config, 'utf8'), 'mine');
    const banner = readFileSync(made.worker, 'utf8').split('\n')[0]!;
    assert.ok(banner.startsWith('// The pinshift gateway. Written by `pinshift gateway init`'), 'sites that keep a copy check this start');
    assert.ok(banner.endsWith(` pinshift ${updated.version}`), 'the file says which release wrote it');
    const told = describeGateway(updated);
    assert.match(told, /Kept .*wrangler\.jsonc/);
    assert.doesNotMatch(told, /token create|secret put/, 'an update asks for no token');
    assert.throws(() => initGateway({ ...bare, dir: join(dir, 'new') }), /--host, --team and --aud/, 'a new directory needs its settings');
    for (const bad of [{ hosts: ['example.com'] }, { hosts: ['https://example.com=shop'] }, { aud: 'x' }, { team: 'acme.cloudflareaccess.com' }]) assert.throws(() => initGateway({ ...input, ...bad }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
