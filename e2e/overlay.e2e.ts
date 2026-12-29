// The overlay in real browser engines, against a real service: WebKit (Safari's engine) and Chromium.
// Run with `npm run test:e2e`, which builds the bundle first.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, webkit, type Browser, type BrowserType, type Locator, type Page } from 'playwright-core';

import type { ListNotesResponse, NoteResponse } from '../src/shared/api.ts';
import type { Note } from '../src/shared/types.ts';
import { startTestService, type TestService } from '../src/server/testing.ts';

const here = dirname(fileURLToPath(import.meta.url));
const template = readFileSync(join(here, 'site', 'index.html'), 'utf8');

interface Rig {
  service: TestService;
  site: Server;
  siteUrl: string;
  notes(): Promise<Note[]>;
  close(): Promise<void>;
}

interface RigOptions {
  /** The page to serve in place of the billing demo. `<!--PINSHIFT-->` marks where the tag goes. */
  html?: string;
  repo?: string;
  /** Extra response headers of the page, given the service's address. */
  headers?: (serviceUrl: string) => Record<string, string>;
}

async function rig(mode: 'staging' | 'production', options: RigOptions = {}): Promise<Rig> {
  let tag = '';
  let extra: Record<string, string> = {};
  const site = createServer((req, res) => {
    if (req.url === '/favicon.ico') return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...extra }).end((options.html ?? template).replace('<!--PINSHIFT-->', tag));
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const service = await startTestService({ origins: [siteUrl], mode, repo: options.repo ?? null });
  tag = `<script src="${service.url}/pinshift.js" data-site="${service.site.id}" data-shadow="open" async></script>`;
  extra = options.headers?.(service.url) ?? {};
  return {
    service,
    site,
    siteUrl,
    async notes() {
      const res = await service.api<ListNotesResponse>('GET', `/api/notes?site=${service.site.id}&status=draft,open,claimed,fixed,accepted`, { token: service.adminToken });
      assert.equal(res.status, 200);
      return res.json.notes;
    },
    async close() {
      await service.close();
      await new Promise((resolve) => {
        site.close(resolve);
        // A browser that keeps a connection open must not keep the run from ending.
        site.closeAllConnections();
      });
    },
  };
}

const HOTKEY = 'Control+Shift+Period';
const pageErrors = (page: Page): string[] => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/favicon/.test(m.text()) && errors.push(m.text()));
  return errors;
};

for (const [name, engine] of [['webkit', webkit], ['chromium', chromium]] as Array<[string, BrowserType]>) {
  describe(`overlay in ${name}`, () => {
    let browser: Browser;
    before(async () => {
      browser = await engine.launch();
    });
    after(async () => {
      await browser?.close();
    });

    test('a visitor without a review link gets nothing', async () => {
      const r = await rig('staging');
      const page = await browser.newPage();
      try {
        const calls: string[] = [];
        page.on('request', (q) => q.url().startsWith(r.service.url) && calls.push(new URL(q.url()).pathname));
        await page.goto(r.siteUrl);
        await page.waitForFunction(() => document.readyState === 'complete');
        await page.waitForTimeout(300);
        assert.equal(await page.locator('#pinshift-host').count(), 0);
        assert.deepEqual(calls, ['/pinshift.js']);
        await page.keyboard.press(HOTKEY);
        assert.equal(await page.locator('#pinshift-host').count(), 0);
      } finally {
        await page.close();
        await r.close();
      }
    });

    test('a full round on a staging site: comment, tweak, send, fix, accept, hide', async () => {
      const r = await rig('staging');
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = pageErrors(page);
      try {
        const attach = await r.service.api('POST', '/api/attach', { token: r.service.agentToken, body: { site: r.service.site.id, session: { provider: 't3', id: 'thread-1', label: 'billing' } } });
        assert.equal(attach.status, 200);

        await page.goto(`${r.siteUrl}/billing#pinshift=${r.service.reviewerToken}`);
        const puck = page.locator('.puck-btn');
        await puck.waitFor();
        assert.equal(new URL(page.url()).hash, '', 'the token is taken out of the address');

        // Open the dock, comment on a button. The click must not reach the site.
        await puck.click();
        await page.locator('.dock').waitFor();
        await page.keyboard.press('c');
        const manage = await page.locator('#manage').boundingBox();
        assert.ok(manage);
        await page.mouse.click(manage.x + manage.width / 2, manage.y + manage.height / 2);
        await page.locator('.slip textarea').fill('Make it full width like the other cards.');
        assert.equal(await page.locator('#clicked').textContent(), 'No button clicked yet.');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').first().waitFor();

        let notes = await r.notes();
        assert.equal(notes.length, 1);
        assert.equal(notes[0]!.status, 'draft');
        assert.equal(notes[0]!.anchor?.text, 'Manage plan');
        assert.equal(notes[0]!.anchor?.css, '#manage');
        assert.equal(notes[0]!.page.path, '/billing');
        assert.equal(notes[0]!.page.build, 'a41f9c2');

        // Tweak the heading: the page follows, and nothing is written into its markup.
        await page.keyboard.press('Escape');
        await page.keyboard.press('t');
        const h1 = await page.locator('h1').boundingBox();
        assert.ok(h1);
        await page.mouse.click(h1.x + 20, h1.y + h1.height / 2);
        await page.locator('#ps-font-size').fill('40');
        assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('h1')!).fontSize), '40px');
        assert.equal(await page.evaluate(() => document.querySelector('h1')!.getAttribute('style')), null);
        await page.locator('#ps-text').fill('Plans and billing');
        assert.equal(await page.locator('h1').textContent(), 'Plans and billing');
        await page.getByRole('button', { name: 'Before' }).click();
        assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('h1')!).fontSize), '34px');
        assert.equal(await page.locator('h1').textContent(), 'Billing');
        await page.getByRole('button', { name: 'After' }).click();
        await page.getByRole('button', { name: 'Add 2 changes as note' }).click();
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').nth(1).waitFor();
        // The preview is taken back once the note is saved.
        await page.waitForFunction(() => document.querySelector('h1')!.textContent === 'Billing' && getComputedStyle(document.querySelector('h1')!).fontSize === '34px');

        notes = await r.notes();
        const change = notes.find((n) => n.kind === 'change');
        assert.ok(change, 'the tweak became a change note');
        assert.deepEqual(change.text_edit, { attr: null, from: 'Billing', to: 'Plans and billing' });
        assert.equal(change.style_edits.length, 1);
        assert.equal(change.style_edits[0]!.property, 'font-size');
        assert.equal(change.style_edits[0]!.from, '34px');
        assert.equal(change.style_edits[0]!.to, '40px');
        assert.equal(change.style_edits[0]!.locked, false);

        // Send the round: both drafts go to the attached session.
        await page.keyboard.press('b');
        await page.locator('.dock .send').click();
        await page.locator('.pin.open').first().waitFor();
        notes = await r.notes();
        assert.deepEqual(notes.map((n) => n.status), ['open', 'open']);
        assert.equal(r.service.deliveries.length, 1);
        assert.equal(r.service.deliveries[0]!.target.id, 'thread-1');
        assert.ok(!r.service.deliveries[0]!.body.includes('full width'), 'the wake-up carries no reviewer text');

        // The agent fixes the first note. The pin turns without a reload.
        const first = notes.find((n) => n.kind === 'fix')!;
        const session = { provider: 't3', id: 'thread-1' };
        assert.equal((await r.service.api('POST', `/api/notes/${first.id}/claim`, { token: r.service.agentToken, body: { session } })).status, 200);
        await page.locator('.pin.claimed').waitFor();
        const resolved = await r.service.api<NoteResponse>('POST', `/api/notes/${first.id}/resolve`, { token: r.service.agentToken, body: { summary: 'Button is full width now.', session } });
        assert.equal(resolved.status, 200);
        await page.locator('.pin.fixed').waitFor();
        await page.locator('.pin.fixed').click();
        await page.getByText('Button is full width now.').waitFor();
        await page.getByRole('button', { name: 'Accept' }).click();
        await page.locator('.pin.accepted:not(.static)').waitFor();
        assert.equal((await r.notes()).find((n) => n.id === first.id)!.status, 'accepted');

        // Hide with the shortcut, bring it back with the shortcut, and it survives a reload.
        await page.keyboard.press('Escape');
        await page.keyboard.press(HOTKEY);
        await page.locator('.root').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('.pin').first().isVisible(), false);
        await page.reload();
        await page.waitForTimeout(300);
        assert.equal(await page.locator('.puck-btn').count(), 0, 'hidden stays hidden across a reload');
        await page.keyboard.press(HOTKEY);
        await page.locator('.puck-btn').waitFor();
        await page.locator('.pin.accepted:not(.static)').waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('a live site: the token stays in the tab and a round waits for confirmation', async () => {
      const r = await rig('production');
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = pageErrors(page);
      try {
        await page.goto(`${r.siteUrl}/#pinshift=${r.service.reviewerToken}`);
        await page.locator('.puck-btn').click();
        await page.locator('.livetag').waitFor();
        await page.keyboard.press('c');
        const box = await page.locator('[data-testid="downgrade"]').boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + 10, box.y + 10);
        await page.locator('.livestrip').waitFor();
        assert.equal(await page.locator('.slip .toggle').getAttribute('aria-pressed'), 'false', 'screenshots are off on a live site');
        await page.locator('.slip textarea').fill('Should read Switch to Starter.');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').waitFor();

        const stored = await page.evaluate(() => ({ local: Object.keys(localStorage).filter((k) => k.endsWith(':token')), tab: Object.keys(sessionStorage).filter((k) => k.endsWith(':token')) }));
        assert.equal(stored.local.length, 0);
        assert.equal(stored.tab.length, 1);

        await page.keyboard.press('Escape');
        const [tab] = await Promise.all([context.waitForEvent('page'), page.locator('.dock .send').click()]);
        await tab.waitForURL(/\/confirm\//);
        assert.ok(tab.url().startsWith(r.service.url));
        const notes = await r.notes();
        assert.equal(notes.length, 1);
        assert.equal(notes[0]!.status, 'draft', 'nothing is sent before the reviewer confirms');
        assert.equal(r.service.deliveries.length, 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('the other tools: a blocked style, a move, a region, and a note sent back', async () => {
      const r = await rig('staging');
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = pageErrors(page);
      const center = async (selector: string): Promise<[number, number]> => {
        const box = await page.locator(selector).boundingBox();
        assert.ok(box, selector);
        return [box.x + box.width / 2, box.y + box.height / 2];
      };
      try {
        const session = { provider: 'codecast', id: 'sess-1', label: 'billing-ui' };
        assert.equal((await r.service.api('POST', '/api/attach', { token: r.service.agentToken, body: { site: r.service.site.id, session } })).status, 200);
        await page.goto(`${r.siteUrl}/billing#pinshift=${r.service.reviewerToken}`);
        await page.locator('.puck-btn').click();
        await page.locator('.dock').waitFor();

        // Tweak a heading. Spacing next to a font size is where WebKit needs the stylesheet fallback.
        await page.keyboard.press('t');
        await page.mouse.click(60, (await center('h1'))[1]);
        await page.locator('#ps-font-size').fill('40');
        await page.locator('#ps-margin-top').fill('36');
        assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('h1')!).marginTop), '36px', 'the spacing preview shows');
        assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('h1')!).fontSize), '40px');
        assert.doesNotMatch((await page.locator('#ps-margin-top').getAttribute('class')) ?? '', /locked/, 'a preview that took is not called blocked');
        await page.getByRole('button', { name: /Add 2 changes/ }).click();
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').first().waitFor();
        await page.locator('[aria-label="New note"]').waitFor({ state: 'detached' });

        // A colour the site pins with !important cannot be previewed, and the panel says so.
        await page.keyboard.press('t');
        await page.mouse.click(...(await center('div.locked')));
        await page.locator('#ps-color').fill('red');
        await page.locator('#ps-color.locked').waitFor();
        await page.keyboard.press('Escape');

        // Move: drag an element, nothing in the page's own markup changes.
        await page.keyboard.press('m');
        const [mx, my] = await center('.plan-card:nth-child(3) .price');
        await page.mouse.click(mx, my);
        await page.mouse.move(mx, my);
        await page.mouse.down();
        await page.mouse.move(mx + 30, my - 12, { steps: 4 });
        await page.mouse.up();
        await page.getByRole('button', { name: 'Add as note' }).click();
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').nth(1).waitFor();
        assert.equal(await page.evaluate(() => document.querySelector('.plan-card:nth-child(3) .price')!.getAttribute('style')), null, 'a move leaves no inline style behind');

        // Region: a rectangle with no element of its own.
        await page.keyboard.press('r');
        await page.mouse.move(60, 520);
        await page.mouse.down();
        await page.mouse.move(420, 640, { steps: 5 });
        await page.mouse.up();
        await page.locator('.slip textarea').fill('This whole block feels cramped.');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').nth(2).waitFor();

        // Screen: a note about everything in view. Nothing to pick, and the page stays free to scroll.
        await page.keyboard.press('s');
        await page.locator('[aria-label="New note"]').waitFor();
        assert.match((await page.locator('.slip .anchor').textContent()) ?? '', /this screen/);
        const down = await page.evaluate(() => {
          document.body.style.minHeight = '2400px';
          window.scrollTo(0, 300);
          return Math.round(window.scrollY);
        });
        assert.equal(down, 300);
        await page.locator('.slip textarea').fill('Too much going on above the fold.');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').nth(3).waitFor();
        assert.equal(await page.locator('.dock [aria-pressed="true"]').first().textContent(), 'BrowseB', 'the tool is done after one note');

        let notes = await r.notes();
        const screen = notes.find((n) => !n.anchor && !n.region);
        assert.ok(screen, 'a note with no element and no box');
        assert.deepEqual(screen.page.scroll, { x: 0, y: down }, 'it knows which screen that was');
        assert.equal(screen.page.viewport.w, 1280);
        // Its thread brings that screen back.
        await page.evaluate(() => window.scrollTo(0, 0));
        // The pin stays in the corner of that screen, so it moved down with the page.
        await page.waitForFunction(() => Math.round(window.scrollY) === 0);
        const corner = page.locator('[aria-label^="Note 4,"]');
        await page.waitForFunction((el) => !!el && Math.abs(el.getBoundingClientRect().top - 314) < 3, await corner.elementHandle());
        await page.keyboard.press('n');
        await page.locator('.panel .note', { hasText: 'Too much going on' }).click();
        await page.waitForFunction((y) => Math.round(window.scrollY) === y, down);
        await page.keyboard.press('Escape');
        await page.keyboard.press('n');
        await page.evaluate(() => window.scrollTo(0, 0));
        await r.service.api('DELETE', `/api/notes/${screen.id}`, { token: r.service.reviewerToken });
        await page.locator('.pin.draft').nth(3).waitFor({ state: 'detached' });

        notes = await r.notes();
        assert.equal(notes.length, 3);
        const tweak = notes.find((n) => n.style_edits.length > 0);
        const move = notes.find((n) => n.layout_edit);
        const region = notes.find((n) => n.region);
        assert.ok(tweak && move && region);
        assert.deepEqual(tweak.style_edits.map((e) => [e.property, e.to, e.locked]).sort(), [['font-size', '40px', false], ['margin-top', '36px', false]]);
        assert.equal(move.layout_edit?.type, 'move');
        assert.ok(move.layout_edit?.type === 'move' && Math.abs(move.layout_edit.dx - 30) <= 2 && Math.abs(move.layout_edit.dy + 12) <= 2);
        assert.ok(region.region && region.region.w > 300 && region.region.h > 100);

        // Send all three from the notes panel.
        await page.keyboard.press('b');
        await page.keyboard.press('n');
        await page.locator('.deliver .btn.pink').click();
        await page.locator('.pin.open').nth(2).waitFor();
        assert.equal(r.service.deliveries.length, 1);
        assert.equal(r.service.deliveries[0]!.target.provider, 'codecast');
        assert.equal(r.service.deliveries[0]!.target.id, 'sess-1');

        // The agent reports a fix. The page still shows the old size, so the reviewer sends it back.
        const fixed = await r.service.api('POST', `/api/notes/${tweak.id}/resolve`, { token: r.service.agentToken, body: { summary: 'Raised the heading.', commit: 'b7c2d10', session } });
        assert.equal(fixed.status, 200);
        await page.keyboard.press('n');
        await page.locator('.pin.fixed:not(.static)').click();
        await page.locator('.verdict').waitFor();
        assert.match((await page.locator('.verdict').textContent()) ?? '', /font-size is still 34px/);
        await page.locator('#ps-reply').fill('Still 34px here.');
        await page.getByRole('button', { name: 'Reopen' }).click();
        await page.locator('.pin.open').nth(2).waitFor();
        notes = await r.notes();
        assert.equal(notes.find((n) => n.id === tweak.id)?.reopened, 1);
        assert.equal(r.service.deliveries.length, 2, 'the session is told about the note that came back');
        for (const delivery of r.service.deliveries) {
          assert.doesNotMatch(`${delivery.title}\n${delivery.body}`, /cramped|Still 34px|Raised the heading/, 'a wake-up carries no reviewer text');
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('a strict Content-Security-Policy with Trusted Types does not stop it', async () => {
      const r = await rig('staging', {
        html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Strict</title></head><body><h1>Strict page</h1><button id="go">Go on</button><!--PINSHIFT--></body></html>',
        headers: (service) => ({
          'content-security-policy': `default-src 'none'; script-src ${service}; connect-src ${service}; img-src ${service} data:; require-trusted-types-for 'script'`,
        }),
      });
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = pageErrors(page);
      try {
        await page.goto(`${r.siteUrl}/#pinshift=${r.service.reviewerToken}`);
        const puck = page.locator('.puck-btn');
        await puck.waitFor();
        assert.equal(await puck.evaluate((el) => getComputedStyle(el).borderRadius !== '0px'), true, 'the overlay styles apply without an inline style element');
        await puck.click();
        await page.locator('.dock').waitFor();
        assert.ok((await page.locator('.dock svg path').count()) > 0, 'icons are drawn without innerHTML');
        await page.keyboard.press('c');
        const box = await page.locator('#go').boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.locator('.slip textarea').fill('Rename this.');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').waitFor();
        // The element picture is drawn without inline style attributes, so it survives the policy too.
        let notes = await r.notes();
        for (let i = 0; i < 40 && notes[0]?.attachments.length === 0; i++) {
          await page.waitForTimeout(100);
          notes = await r.notes();
        }
        assert.equal(notes.length, 1);
        assert.equal(notes[0]!.anchor?.text, 'Go on');
        assert.equal(notes[0]!.attachments[0]?.role, 'element');
        assert.ok(notes[0]!.attachments[0]!.bytes > 300);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('a test id with a quote, a backslash and a line break still finds its element', async () => {
      const r = await rig('staging');
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = pageErrors(page);
      // Set before the overlay looks at the page, on every load.
      await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
        const button = document.querySelector('#manage')!;
        button.removeAttribute('id');
        button.setAttribute('data-testid', 'plan.manage\\"now"\nor later');
      }));
      try {
        await page.goto(`${r.siteUrl}/#pinshift=${r.service.reviewerToken}`);
        await page.locator('.puck-btn').click();
        await page.locator('.dock').waitFor();
        await page.keyboard.press('c');
        const box = await page.getByRole('button', { name: 'Manage plan' }).boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.locator('.slip textarea').fill('Odd test id.');
        await page.getByRole('button', { name: 'Add note' }).click();
        await page.locator('.pin.draft').waitFor();
        const anchor = (await r.notes())[0]!.anchor!;
        assert.equal(anchor.css, '[data-testid="plan.manage\\\\\\"now\\"\\a or later"]', 'nothing else is escaped');
        assert.equal(await page.evaluate((css) => document.querySelector(css)?.textContent?.trim(), anchor.css), 'Manage plan');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('Deliver to: a new T3 thread by default, or any open one', async () => {
      const r = await rig('staging', { repo: '/srv/shop' });
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = pageErrors(page);
      try {
        r.service.threads.push({ session: { provider: 't3', id: 'open-1', label: 'Header work' }, waiting: false }, { session: { provider: 't3', id: 'asks', label: 'Asks' }, waiting: true });
        const set = await r.service.api('PATCH', `/api/sites/${r.service.site.id}`, { token: r.service.adminToken, body: { deliver: 't3', t3_base: 'origin/main', t3_threads: true } });
        assert.equal(set.status, 200);
        await page.goto(`${r.siteUrl}/#pinshift=${r.service.reviewerToken}`);
        await page.locator('.puck-btn').click();
        const write = async (text: string) => {
          await page.keyboard.press('c');
          await page.locator('#manage').click({ force: true });
          await page.locator('.slip textarea').fill(text);
          await page.getByRole('button', { name: 'Add note' }).click();
          await page.locator('.pin.draft').first().waitFor();
          await page.keyboard.press('b');
          await page.keyboard.press('n');
        };
        await write('Wider.');
        const menu = page.locator('#ps-deliver');
        await menu.locator('option', { hasText: 'Header work' }).waitFor({ state: 'attached' });
        assert.deepEqual(await menu.locator('option').evaluateAll((all) => (all as HTMLOptionElement[]).map((o) => [o.textContent, o.disabled])), [
          ['Automatic: a new T3 Code thread', false],
          ['T3 Code, Header work', false],
          ['T3 Code, Asks (waits for an answer)', true],
        ]);
        await page.locator('.deliver .btn.pink').click();
        await page.locator('.toast', { hasText: 'Sent 1 to a new T3 Code thread.' }).waitFor();
        assert.equal(r.service.starts.length, 1);

        // A pick is kept across a reload, also while the threads are still being listed.
        await menu.selectOption({ label: 'T3 Code, Header work' });
        await page.reload();
        await page.locator('.dock').waitFor();
        await write('Taller.');
        await menu.locator('option', { hasText: 'Header work' }).waitFor({ state: 'attached' });
        assert.equal(await menu.inputValue(), 't3:open-1');
        await page.locator('.deliver .btn.pink').click();
        await page.locator('.pin.draft').first().waitFor({ state: 'detached' });
        assert.deepEqual(r.service.deliveries.map((d) => d.target.id), ['open-1']);
        assert.equal(r.service.starts.length, 1);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('a phone: tap the puck, pick a tool, tap an element, write on a sheet', async () => {
      const r = await rig('staging');
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: name !== 'firefox', deviceScaleFactor: 2 });
      const page = await context.newPage();
      const errors = pageErrors(page);
      try {
        await page.goto(`${r.siteUrl}/#pinshift=${r.service.reviewerToken}`);
        await page.locator('.puck-btn').tap();
        await page.locator('.sheet').waitFor();
        await page.locator('.tiles button', { hasText: 'Comment' }).tap();
        await page.locator('.sheet').waitFor({ state: 'detached' });
        const box = await page.locator('#manage').boundingBox();
        assert.ok(box);
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await page.locator('.slip.sheetform textarea').fill('Looks detached on a phone.');
        await page.getByRole('button', { name: 'Add note' }).tap();
        await page.locator('.pin.draft').waitFor();
        const notes = await r.notes();
        assert.equal(notes.length, 1);
        assert.equal(notes[0]!.anchor?.text, 'Manage plan');
        assert.equal(await page.locator('#clicked').textContent(), 'No button clicked yet.');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });

    test('a phone: pulling a sheet down closes it and leaves the page alone', async () => {
      const r = await rig('staging');
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: name !== 'firefox', deviceScaleFactor: 2 });
      const page = await context.newPage();
      const errors = pageErrors(page);
      // A real finger where the engine can be driven with one. WebKit gets the same pointer events from a mouse.
      const cdp = name === 'chromium' ? await context.newCDPSession(page) : null;
      const pull = async (from: Locator, by: number, pause = 0) => {
        const box = await from.boundingBox();
        assert.ok(box);
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: number) => cdp!.send('Input.dispatchTouchEvent', { type, touchPoints: at === undefined ? [] : [{ x, y: at }] });
        if (cdp) await touch('touchStart', y);
        else await page.mouse.move(x, y).then(() => page.mouse.down());
        for (let i = 1; i <= 8; i++) {
          if (cdp) await touch('touchMove', y + (by * i) / 8);
          else await page.mouse.move(x, y + (by * i) / 8);
        }
        if (pause) await page.waitForTimeout(pause);
        if (cdp) await touch('touchEnd');
        else await page.mouse.up();
      };
      try {
        await page.goto(`${r.siteUrl}/#pinshift=${r.service.reviewerToken}`);
        await page.evaluate(() => { document.body.style.minHeight = '3000px'; window.scrollTo(0, 300); });
        const sheet = page.locator('.sheet');
        await page.locator('.puck-btn').tap();
        await sheet.waitFor();
        await sheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
        const rest = (await sheet.boundingBox())!.y;

        await pull(sheet.locator('.grabber'), 50, 150);
        await page.waitForTimeout(250);
        assert.equal((await sheet.boundingBox())!.y, rest, 'a short pull springs back');

        // The finger rests before it lets go: Chromium ignores a tap right after a flick, on any page.
        await pull(sheet.locator('.grabber'), 220, 150);
        await page.locator('.puck-btn').waitFor();
        assert.equal(await sheet.count(), 0);

        await page.locator('.puck-btn').tap();
        await sheet.waitFor();
        await pull(sheet.locator('.tiles button', { hasText: 'Comment' }), 220, 150);
        await page.locator('.puck-btn').waitFor();
        await page.locator('.puck-btn').tap();
        await sheet.locator('button[aria-pressed="true"]', { hasText: 'Browse' }).waitFor();

        await sheet.locator('.tiles button', { hasText: 'Notes' }).tap();
        const panel = page.locator('.panel.sheetform');
        await panel.waitFor();
        await pull(panel.locator('.grabber'), 220);
        await panel.waitFor({ state: 'detached' });

        assert.equal(await page.evaluate(() => window.scrollY), 300, 'the page did not move');
        const taken = await sheet.evaluate((el) => getComputedStyle(el).touchAction);
        assert.equal(taken, 'none', 'the browser leaves the touch to the sheet');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await r.close();
      }
    });
  });
}
