import assert from 'node:assert/strict';
import { before, mock, test } from 'node:test';

import { accessLogin } from '../../src/gateway/index.ts';

const TEAM = 'acme';
const AUD = 'a'.repeat(64);
const ISS = 'https://acme.cloudflareaccess.com';
const ALG = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
type Pair = Awaited<ReturnType<typeof make>>;
const make = async (kid: string) => {
  const pair = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('no pair');
  return { kid, privateKey: pair.privateKey, jwk: { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid } };
};
let ours: Pair;
let next: Pair;

before(async () => {
  [ours, next] = await Promise.all([make('k1'), make('k2')]);
});

const b64 = (data: string | ArrayBuffer): string => Buffer.from(data as string).toString('base64url');
async function sign(claims: Record<string, unknown> = {}, opts: { key?: Pair; kid?: string; alg?: string } = {}): Promise<string> {
  const key = opts.key ?? ours;
  const now = Math.floor(Date.now() / 1000);
  const text = `${b64(JSON.stringify({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? key.kid }))}.${b64(JSON.stringify({ iss: ISS, aud: [AUD], exp: now + 600, nbf: now, email: 'rev@example.com', ...claims }))}`;
  return `${text}.${b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(text)))}`;
}
const withCookie = (cookie: string): Request => new Request('https://example.com/', { headers: { cookie } });

function access(served: () => Pair[] = () => [ours]) {
  const seen: string[] = [];
  const login = accessLogin({
    team: TEAM,
    aud: AUD,
    fetch: async (url) => {
      seen.push(url);
      return Response.json({ keys: served().map((k) => k.jwk) });
    },
  });
  return { login, seen };
}

test('a signed token is accepted from the cookie and from the header, with one key lookup', async () => {
  const { login, seen } = access();
  const token = await sign();
  assert.deepEqual(await login(withCookie(`a=1; CF_Authorization=${token}; b=2`)), { name: 'rev@example.com' });
  assert.deepEqual(await login(new Request('https://example.com/', { headers: { 'cf-access-jwt-assertion': token } })), { name: 'rev@example.com' });
  assert.deepEqual(seen, [`${ISS}/cdn-cgi/access/certs`]);
});

test('a token for another application, team or time is refused', async () => {
  const { login } = access();
  const past = Math.floor(Date.now() / 1000) - 10;
  for (const [what, claims] of Object.entries({
    audience: { aud: ['b'.repeat(64)] },
    'no audience': { aud: undefined },
    issuer: { iss: 'https://evil.cloudflareaccess.com' },
    expired: { exp: past },
    'no expiry': { exp: undefined },
    'not yet valid': { nbf: past + 3600 },
    'a service token has no email': { email: undefined, common_name: 'bot' },
  })) {
    assert.equal(await login(withCookie(`CF_Authorization=${await sign(claims)}`)), null, what);
  }
});

test('a forged token is refused', async () => {
  const { login } = access();
  const good = await sign();
  const [head, , signature] = good.split('.') as [string, string, string];
  const other = (await sign({ email: 'boss@example.com' })).split('.')[1];
  assert.equal(await login(withCookie(`CF_Authorization=${head}.${other}.${signature}`)), null, 'changed claims');
  assert.equal(await login(withCookie(`CF_Authorization=${await sign({}, { key: next, kid: 'k1' })}`)), null, 'signed by another key');
  assert.equal(await login(withCookie(`CF_Authorization=${await sign({}, { alg: 'none' })}`)), null, 'another algorithm');
  for (const junk of ['', 'x', 'a.b.c', '..', '%%%.%%%.%%%']) assert.equal(await login(withCookie(`CF_Authorization=${junk}`)), null, junk);
  assert.equal(await login(new Request('https://example.com/')), null, 'no cookie');
});

test('another application on the same host does not hide the right cookie', async () => {
  const { login } = access();
  assert.deepEqual(await login(withCookie(`CF_Authorization=${await sign({ aud: ['b'.repeat(64)] })}; CF_Authorization=${await sign()}`)), { name: 'rev@example.com' });
});

test('an unknown key is looked up once, not on every request', async () => {
  const { login, seen } = access();
  await login(withCookie(`CF_Authorization=${await sign()}`));
  const rotated = await sign({}, { key: next });
  assert.equal(await login(withCookie(`CF_Authorization=${rotated}`)), null);
  assert.equal(await login(withCookie(`CF_Authorization=${rotated}`)), null);
  assert.equal(seen.length, 1);
});

test('a login that cannot be checked is an error, not a yes', async () => {
  const login = accessLogin({ team: TEAM, aud: AUD, fetch: async () => new Response('down', { status: 500 }) });
  await assert.rejects(login(withCookie(`CF_Authorization=${await sign()}`)));
  assert.throws(() => accessLogin({ team: 'acme.example.com/', aud: AUD }));
  assert.throws(() => accessLogin({ team: TEAM, aud: '' }));
});

test('known keys stay good while Access does not answer, for a day at most', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    let up = true;
    let asked = 0;
    const login = accessLogin({
      team: TEAM,
      aud: AUD,
      fetch: async () => {
        asked++;
        if (!up) throw new Error('timed out');
        return Response.json({ keys: [ours.jwk] });
      },
    });
    const request = withCookie(`CF_Authorization=${await sign({ exp: Date.now() / 1000 + 90 * 3600 })}`);
    assert.ok(await login(request));
    up = false;
    mock.timers.tick(2 * 3600_000);
    assert.ok(await login(request));
    assert.ok(await login(request));
    assert.equal(asked, 2, 'the failed refresh is not repeated on every page');
    mock.timers.tick(23 * 3600_000);
    await assert.rejects(login(request));
    up = true;
    assert.ok(await login(request));
  } finally {
    mock.timers.reset();
  }
});
