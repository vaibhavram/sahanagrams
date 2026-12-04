// Helpers for the browser tests: a real server, a real (headless) Chrome, and players who
// each get their own browser profile, so they're separate people to the game.
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import * as R from '../../lib/rules.js';
import { ROOT, startServer, api, stateOf, sleep } from '../helpers.js';

export { sleep };

// Chrome or Chromium already on this machine (puppeteer-core doesn't download one).
// Set CHROME_PATH to use a different one.
export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No Chrome found for the browser tests. Install Chrome or set CHROME_PATH.');
  return found;
}

let dictCache = null;
export const dict = () => dictCache || (dictCache = R.loadDict(path.join(ROOT, 'data', 'words.json')));

// Starts a server and a browser. Call stop() when done. env: extra server environment.
export async function setup(serverEnv = {}) {
  serverEnv = { FILL_MS: '600000', GRACE_MS: '1', ...serverEnv }; // no bots filling a lone public lobby mid-test unless a test asks
  let server = await startServer(serverEnv);
  const port = new URL(server.base).port, stateDir = server.dir;
  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
  const pages = [];
  const env = {
    base: server.base,
    post: api(server.base),
    state: stateOf(server.base),
    // a new person with their own browser profile; page.errors collects anything that went wrong
    async person({ width = 1440, height = 790 } = {}) {
      const ctx = await browser.createBrowserContext();
      const page = await ctx.newPage();
      await page.setViewport({ width, height });
      page.errors = [];
      page.on('pageerror', (e) => page.errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error' && !/EventSource|ERR_|Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
      page.on('dialog', (d) => d.accept()); // confirm prompts: always yes
      pages.push(page);
      return page;
    },
    // opens the game in a browser as someone who joined through the API
    async open(code, token, size) {
      const page = await env.person(size);
      await page.goto(server.base + '/');
      await page.evaluate((k, t) => localStorage.setItem(k, t), 'sg:tok:' + code, token);
      await page.goto(server.base + '/' + code);
      await page.waitForSelector('.game, .lobby-code');
      return page;
    },
    errors: () => pages.flatMap((p) => p.errors),
    // a deploy: stop the server (SIGTERM), then start it again on the same port and saved state
    stopServer() { server.stop(); },
    async startServer(extraEnv = {}) { server = await startServer({ ...serverEnv, PORT: port, STATE_DIR: stateDir, ...extraEnv }); },
    async stop() { await browser.close(); server.stop(); },
  };
  return env;
}

// Clicks the button (or label) whose text is exactly `text`.
export async function click(page, text) {
  await page.waitForFunction((t) => [...document.querySelectorAll('button, label')].some((x) => x.textContent.trim() === t), { timeout: 5000 }, text);
  await page.evaluate((t) => [...document.querySelectorAll('button, label')].find((x) => x.textContent.trim() === t).click(), text);
}

export const text = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent.trim()), sel);

// Waits until the page's text matches (string or RegExp source).
export async function waitText(page, sel, re, timeout = 8000) {
  await page.waitForFunction((s, src) => [...document.querySelectorAll(s)].some((e) => new RegExp(src).test(e.textContent)), { timeout }, sel, re instanceof RegExp ? re.source : re);
}

// A word someone could claim right now, from a player's view of the game. poolOnly: no steals.
export function findMove(s, { poolOnly = false } = {}) {
  const settings = R.cleanSettings(s.settings);
  const players = poolOnly ? [] : s.players;
  const [m] = R.scan(dict(), settings, { pool: s.game.pool }, players, { limit: 1 });
  return m ? { word: m.word, selected: m.chosen.map((c) => c.w.id) } : null;
}

// A word that steals the given table word (plus tiles from the middle), or null.
export function findSteal(s, w) {
  const moves = R.scan(dict(), R.cleanSettings(s.settings), { pool: s.game.pool }, [{ id: 'x', words: [w] }], { limit: 400 });
  const m = moves.find((x) => x.chosen.length);
  return m ? { word: m.word, selected: [w.id] } : null;
}

// A made-up word from the middle's letters that isn't in the word list (for reject/accept tests).
export function findNonWord(s) {
  const letters = s.game.pool.map((t) => t.ch);
  for (let n = 4; n >= 3; n--) {
    for (let i = 0; i + n <= letters.length; i++) {
      const w = letters.slice(i, i + n).join('');
      if (!R.isWord(dict(), R.cleanSettings(s.settings), w)) return w;
    }
  }
  return null;
}

// Where each tile in the middle is on screen.
export const poolRects = (page) => page.evaluate(() => [...document.querySelectorAll('.pool [data-tid]')].map((e) => {
  const r = e.getBoundingClientRect();
  return [e.dataset.tid, Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)].join(' ');
}));

// Creates a game in the API: a host and the named guests, already started. Returns tokens by name.
export async function apiGame(env, names, settings = {}) {
  const [host, ...guests] = names;
  const a = await env.post('create', { name: host, settings });
  const tokens = { [host]: a.token };
  for (const n of guests) tokens[n] = (await env.post('join', { name: n, code: a.code })).token;
  await env.post('start', { code: a.code, token: a.token });
  return { code: a.code, tokens };
}

// Flips one tile, by whoever's turn it is.
export async function flipOnce(env, code, tokens) {
  for (const t of Object.values(tokens)) if ((await env.post('flip', { code, token: t })).status === 200) return true;
  return false;
}
