// Takes the pictures in docs/img from the real overlay on the demo page, and the plugin icon.
// Run: node scripts/build-overlay.mjs && node scripts/screenshots.mjs
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';

import { startTestService } from '../src/server/testing.ts';

const out = fileURLToPath(new URL('../docs/img/', import.meta.url));
const template = readFileSync(new URL('../e2e/site/index.html', import.meta.url), 'utf8');
let tag = '';
const site = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(template.replace('<!--PINSHIFT-->', tag)));
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const siteUrl = `http://127.0.0.1:${site.address().port}`;
const service = await startTestService({ origins: [siteUrl] });
tag = `<script src="${service.url}/pinshift.js" data-site="${service.site.id}" data-shadow="open" async></script>`;
const session = { provider: 'claude', id: 'demo', label: 'billing-ui' };
await service.api('POST', '/api/attach', { token: service.agentToken, body: { site: service.site.id, session } });

// Chromium, because headless WebKit paints too few frames for outlines to settle before a picture.
const browser = await chromium.launch();
// Drops the hint toasts and lets the entry motion finish.
const quiet = async (page) => {
  await page.evaluate(() => document.querySelector('#pinshift-host')?.shadowRoot?.querySelectorAll('.toast').forEach((t) => t.remove()));
  await page.waitForTimeout(350);
};
const center = async (page, selector) => {
  const box = await page.locator(selector).boundingBox();
  return [box.x + box.width / 2, box.y + box.height / 2];
};

{
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })).newPage();
  await page.goto(`${siteUrl}/billing#pinshift=${service.reviewerToken}`);
  await page.locator('.puck-btn').click();
  await page.keyboard.press('c');
  await quiet(page);
  await page.mouse.click(...(await center(page, '#manage')));
  await page.locator('.slip textarea').fill('The button floats on the right and looks detached. Make it full width like the other cards.');
  await quiet(page);
  await page.screenshot({ path: `${out}comment.png` });
  await page.getByRole('button', { name: 'Add note' }).click();
  await page.locator('.pin.draft').waitFor();
  await page.locator('[aria-label="New note"]').waitFor({ state: 'detached' });

  await page.keyboard.press('t');
  await page.mouse.click(60, (await center(page, 'h1'))[1]);
  await page.locator('#ps-font-size').fill('40');
  await page.locator('#ps-margin-top').fill('36');
  await page.locator('#ps-color').fill('#C8106E');
  await page.locator('.slip').first().evaluate((el) => (el.scrollTop = 0));
  await quiet(page);
  await page.screenshot({ path: `${out}tweak.png` });
  await page.getByRole('button', { name: /Add 3 changes/ }).click();
  await page.getByRole('button', { name: 'Add note' }).click();
  await page.locator('.pin.draft').nth(1).waitFor();
  await page.locator('[aria-label="New note"]').waitFor({ state: 'detached' });

  await page.keyboard.press('s');
  await page.locator('.slip textarea').fill('Three cards, a banner and a table before any action. Too much for one screen: what can move below the fold?');
  await quiet(page);
  await page.screenshot({ path: `${out}screen.png` });
  await page.getByRole('button', { name: 'Add note' }).click();
  await page.locator('.pin.draft').nth(2).waitFor();
  await page.locator('[aria-label="New note"]').waitFor({ state: 'detached' });

  await page.keyboard.press('n');
  await quiet(page);
  await page.screenshot({ path: `${out}notes.png` });
  await page.locator('.deliver .btn.pink').click();
  await page.locator('.pin.open').nth(1).waitFor();

  const notes = (await service.api('GET', `/api/notes?site=${service.site.id}&status=open`, { token: service.adminToken })).json.notes;
  const tweak = notes.find((n) => n.style_edits.length);
  await service.api('POST', `/api/notes/${tweak.id}/resolve`, { token: service.agentToken, body: { summary: 'Raised the heading to 40px with 36px above it, in billing.css.', commit: 'b7c2d10', session } });
  await page.keyboard.press('n');
  await page.locator('.pin.fixed:not(.static)').click();
  await page.locator('.verdict').waitFor();
  await quiet(page);
  await page.screenshot({ path: `${out}thread.png` });
  await page.context().close();
}

{
  const page = await (await browser.newContext({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })).newPage();
  await page.goto(`${siteUrl}/billing#pinshift=${service.reviewerToken}`);
  await page.locator('.puck-btn').tap();
  await page.locator('.sheet').waitFor();
  await quiet(page);
  await page.screenshot({ path: `${out}phone.png` });
  await page.context().close();
}

{
  // The plugin icon: the handle as it sits on a page.
  const page = await (await browser.newContext({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 })).newPage();
  await page.setContent(`<body style="margin:0;background:#15161A"><svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <rect width="512" height="512" fill="#15161A"/>
    <circle cx="256" cy="256" r="176" fill="#C8106E"/>
    <circle cx="256" cy="256" r="176" fill="none" stroke="#FBFAF8" stroke-width="14"/>
    <circle cx="256" cy="214" r="62" fill="none" stroke="#FBFAF8" stroke-width="26"/>
    <path d="M256 276V372" stroke="#FBFAF8" stroke-width="26" stroke-linecap="round"/>
  </svg></body>`);
  await page.screenshot({ path: fileURLToPath(new URL('../.claude-plugin/icon.png', import.meta.url)) });
  await page.context().close();
}

await browser.close();
await service.close();
site.close();
