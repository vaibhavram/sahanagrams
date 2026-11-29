// Renders og.html to public/og.jpg (1200×630 link preview) and public/apple-touch-icon.png (180×180).
// Needs puppeteer-core and Google Chrome: npx -y -p puppeteer-core node scripts/og/render.mjs (or run where puppeteer-core is installed).
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, '..', '..', 'public');
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new' });
const p = await browser.newPage();
await p.setViewport({ width: 1200, height: 900, deviceScaleFactor: 1 });
await p.goto('file://' + path.join(here, 'og.html'), { waitUntil: 'networkidle0' });
await p.evaluate(() => document.fonts.ready);
await (await p.$('#og')).screenshot({ path: path.join(pub, 'og.jpg'), type: 'jpeg', quality: 86 }); // JPEG: about a third of the PNG's size
await (await p.$('#icon')).screenshot({ path: path.join(pub, 'apple-touch-icon.png') });
await browser.close();
