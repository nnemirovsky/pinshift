// The overlay behind a site's own sign-in, in real browser engines: a live site whose gateway passes everything on.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, webkit, type Browser, type BrowserType } from 'playwright-core';

import { createGateway, type Gateway } from '../src/gateway/index.ts';
import type { CreateTokenResponse, ListNotesResponse } from '../src/shared/api.ts';
import { startTestService } from '../src/server/testing.ts';

const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'site', 'index.html'), 'utf8');

function toRequest(req: IncomingMessage, base: string): Request {
  const init: RequestInit & { duplex?: 'half' } = { method: req.method ?? 'GET', headers: Object.entries(req.headers).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v] as [string, string]] : [])) };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = Readable.toWeb(req) as unknown as ReadableStream;
    init.duplex = 'half';
  }
  return new Request(base + (req.url ?? '/'), init);
}

async function answer(res: ServerResponse, from: Response): Promise<void> {
  res.writeHead(from.status, Object.fromEntries(from.headers));
  if (!from.body) return void res.end();
  Readable.fromWeb(from.body as never).on('error', () => res.end()).pipe(res);
}

/** A live site with a sign-in: `/signin` sets the cookie, and an ended login is redirected away, as Cloudflare Access does. */
async function rig() {
  let gateway: Gateway | null = null;
  let siteUrl = '';
  const signedIn = (cookie: string | null | undefined): boolean => /(^|; )who=ann/.test(cookie ?? '');
  const site = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (path === '/favicon.ico') return void res.writeHead(404).end();
      // What a server behind another Access application does to the reviewer's cookie when the site passes its answers on as they are.
      if (path === '/api/session') return void res.writeHead(200, { 'set-cookie': 'who=the-origin; Path=/; HttpOnly; SameSite=Lax', 'content-type': 'application/json' }).end('{}');
      if (path === '/signin') return void res.writeHead(302, { 'set-cookie': 'who=ann; Path=/; HttpOnly; SameSite=Lax', location: '/_pinshift/?to=/billing' }).end();
      if (path.startsWith('/_pinshift') && !signedIn(req.headers.cookie)) return void res.writeHead(302, { location: 'https://login.example.invalid/' }).end();
      const request = toRequest(req, siteUrl);
      const own = await gateway!.handle(request);
      if (own) return answer(res, own);
      const tag = await gateway!.tag(request);
      // The strictest policy a site is likely to have. Nothing in it names pinshift.
      const csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'";
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp }).end(template.replace('<!--PINSHIFT-->', (tag ?? '').replace(' async', ' data-shadow="open" async')));
    })().catch(() => res.end());
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const service = await startTestService({ origins: [siteUrl], mode: 'production', access: 'login' });
  const key = (await service.api<CreateTokenResponse>('POST', '/api/tokens', { token: service.adminToken, body: { kind: 'gateway', name: 'e2e' } })).json.secret;
  gateway = createGateway({ token: key, service: service.url, site: service.site.id, login: (request) => (signedIn(request.headers.get('cookie')) ? { name: 'Ann' } : null) });
  return {
    service,
    siteUrl,
    async close() {
      await service.close();
      await new Promise((resolve) => (site.close(resolve), site.closeAllConnections()));
    },
  };
}

for (const [name, engine] of [['webkit', webkit], ['chromium', chromium]] as Array<[string, BrowserType]>) {
  describe(`behind a sign-in in ${name}`, () => {
    let browser: Browser;
    before(async () => {
      browser = await engine.launch();
    });
    after(async () => {
      await browser?.close();
    });

    test('a visitor gets no script and no request, a reviewer gets the handle on every page', async () => {
      const r = await rig();
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const calls: string[] = [];
      page.on('request', (q) => calls.push(q.url()));
      try {
        await page.goto(`${r.siteUrl}/billing`);
        await page.waitForTimeout(200);
        assert.equal(await page.locator('script[data-site]').count(), 0);
        assert.equal(calls.filter((u) => u.includes('pinshift')).length, 0);

        await page.goto(`${r.siteUrl}/signin`);
        await page.locator('.puck-btn').waitFor();
        assert.equal(page.url(), `${r.siteUrl}/billing`, 'back on the page, with nothing left in the address');
        await page.goto(`${r.siteUrl}/settings`);
        await page.locator('.puck-btn').waitFor();
        assert.ok(calls.every((u) => u.startsWith(r.siteUrl)), 'the browser only ever talks to the site');
        const kept = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
        assert.doesNotMatch(kept, /ps_|:token/, 'no key or token reaches the page');
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('send goes straight to the agent on a live site, and an answer comes back by itself', async () => {
      const r = await rig();
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => m.type() === 'error' && !/favicon/.test(m.text()) && errors.push(m.text()));
      try {
        await r.service.api('POST', '/api/attach', { token: r.service.agentToken, body: { site: r.service.site.id, session: { provider: 't3', id: 'thread-1' } } });
        await page.goto(`${r.siteUrl}/signin`);
        await page.locator('.puck-btn').click();
        await page.locator('.dock .livetag').waitFor();
        await page.keyboard.press('c');
        const box = await page.locator('#manage').boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.locator('.slip textarea').fill('Make it wider.');
        assert.equal(await page.locator('.livestrip').count(), 0, 'nothing is said about a confirmation');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').first().waitFor();
        await page.getByRole('button', { name: 'Send 1 note' }).click();
        await page.locator('.toast', { hasText: 'Sent 1' }).waitFor();
        assert.equal(context.pages().length, 1, 'no confirmation tab');
        assert.equal(r.service.deliveries.length, 1);
        const { notes } = (await r.service.api<ListNotesResponse>('GET', '/api/notes', { token: r.service.agentToken })).json;
        assert.equal(notes[0]!.status, 'open');
        assert.equal(notes[0]!.author, 'Ann');
        await r.service.api('POST', `/api/notes/${notes[0]!.id}/resolve`, { token: r.service.agentToken, body: { summary: 'Wider now.', session: { provider: 't3', id: 'thread-1' } } });
        await page.locator('.toast', { hasText: 'is fixed' }).waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('a login that ran out asks to sign in again, and leads back to the page', async () => {
      const r = await rig();
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      try {
        await page.goto(`${r.siteUrl}/signin`);
        await page.locator('.puck-btn').waitFor();
        // A page opened later. Right after the sign-in, an ended login means something else.
        await page.goto(`${r.siteUrl}/billing`);
        await page.locator('.puck-btn').click();
        await page.locator('.dock').waitFor();
        await context.clearCookies();
        await page.keyboard.press('c');
        const box = await page.locator('#manage').boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.locator('.slip textarea').fill('Too late.');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.toast', { hasText: 'Your sign-in on this site ended.' }).waitFor();
        let asked = '';
        await page.route('**/_pinshift/?to=*', (route) => ((asked = route.request().url()), route.fulfill({ status: 200, body: 'sign in' })));
        await page.locator('.toast').getByRole('button', { name: 'Sign in' }).click();
        await page.waitForURL('**/_pinshift/?to=*');
        assert.equal(new URL(asked).searchParams.get('to'), `${r.siteUrl}/billing`);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('a login that the site replaces right away is not sent around the sign-in again', async () => {
      const r = await rig();
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      try {
        await page.goto(`${r.siteUrl}/signin`);
        await page.locator('.puck-btn').click();
        await page.locator('.dock').waitFor();
        await page.evaluate(() => fetch('/api/session'));
        await page.keyboard.press('c');
        const box = await page.locator('#manage').boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.locator('.slip textarea').fill('Never gets there.');
        await page.getByRole('button', { name: 'Add note' }).click();
        const said = page.locator('.toast', { hasText: 'may be replacing its cookie' });
        await said.first().waitFor();
        assert.equal(await page.locator('.toast').getByRole('button', { name: 'Sign in' }).count(), 0, 'the button would only lead back here');
        await page.locator('.puck-btn').click();
        await said.nth(1).waitFor();
        assert.equal(page.url(), `${r.siteUrl}/billing`, 'the handle does not lead there either');
      } finally {
        await context.close();
        await r.close();
      }
    });
  });
}
