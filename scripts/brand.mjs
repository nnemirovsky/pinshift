// Renders the pictures made from the logo (docs/img/logo.svg): the plugin icon and the image GitHub
// shows when the repository is shared. Run: node scripts/brand.mjs
// The wordmark is set in Bricolage Grotesque, fetched from Google Fonts while rendering. Without a
// network the pictures still come out, in the system font.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';

const INK = '#15161B';
const PAPER = '#FDFDFB';
const PIN = '#C8106E';
const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const mark = (size, fill = PIN) =>
  readFileSync(file('../docs/img/logo.svg'), 'utf8')
    .replace('<svg ', `<svg width="${size}" height="${size}" `)
    .replaceAll(PIN, fill);

const browser = await chromium.launch();
const shoot = async (width, height, body, path) => {
  const page = await (await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })).newPage();
  await page.setContent(
    `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,800&display=block">
     <body style="margin:0;width:${width}px;height:${height}px;background:${INK};color:${PAPER};font-family:'Bricolage Grotesque',system-ui,sans-serif;overflow:hidden">${body}</body>`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: file(path) });
  await page.context().close();
};

await shoot(512, 512, `<div style="height:100%;display:grid;place-items:center">${mark(320)}</div>`, '../.claude-plugin/icon.png');

// 1280 x 640 is what GitHub asks for. It crops the edges in some places, so everything keeps 80px clear.
await shoot(
  1280,
  640,
  `<div style="position:absolute;inset:0;display:flex;align-items:center;gap:72px;padding:0 104px">
     ${mark(260)}
     <div>
       <div style="font-weight:800;font-size:148px;line-height:.9;letter-spacing:-.045em">pinshift</div>
       <div style="margin-top:36px;font-weight:500;font-size:39px;line-height:1.25;letter-spacing:-.015em;color:#C9CAD1;white-space:nowrap">Stop describing UI bugs to your agent.<br><span style="color:${PAPER};font-weight:800">Point at them.</span></div>
     </div>
   </div>`,
  '../docs/img/social.png',
);

await browser.close();
