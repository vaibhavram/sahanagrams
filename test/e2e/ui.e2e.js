// Fixes from the UI audit (Vaibhav, 2026-12-04): a crowded middle stays readable (tiles shrink and spread
// out instead of piling up), and the lobby is two columns on a laptop so Start game is in view.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, apiGame, flipOnce, sleep } from './browser.js';

// how many pairs of middle tiles cover a good part of each other, and the tiles' size
const crowding = (page) => page.evaluate(() => {
  const els = [...document.querySelectorAll('.pool [data-tid]')];
  const r = els.map((e) => e.getBoundingClientRect());
  let bad = 0;
  for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) {
    const x = Math.min(r[i].right, r[j].right) - Math.max(r[i].left, r[j].left);
    const y = Math.min(r[i].bottom, r[j].bottom) - Math.max(r[i].top, r[j].top);
    if (x > r[i].width * 0.3 && y > r[i].height * 0.3) bad++;
  }
  return { n: r.length, bad, w: els[0].offsetWidth, h: els[0].offsetHeight }; // offset: the size before the tilt
});

test('a crowded middle: tiles shrink and spread out so every letter can be read', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Ana', 'Kim', 'Leo'], { autoFlip: 0 });
    for (let i = 0; i < 10; i++) await flipOnce(env, code, tokens);
    const page = await env.open(code, tokens.Vaibhav, { width: 1280, height: 720 });
    await page.waitForSelector('.pool [data-tid]');
    let c = await crowding(page);
    assert.deepEqual([c.n, c.w, c.h], [10, 48, 52], 'full size while there\'s room');
    // the middle fills up while the page watches, a tile at a time
    for (let i = 0; i < 60; i++) { await flipOnce(env, code, tokens); await sleep(15); }
    await page.waitForFunction(() => document.querySelectorAll('.pool [data-tid]').length === 70);
    await sleep(300);
    c = await crowding(page);
    assert.ok(c.w >= 30 && c.w < 48, 'smaller tiles: ' + JSON.stringify(c));
    assert.ok(c.bad <= 2, 'hardly any covered letters: ' + JSON.stringify(c));
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});

test('the lobby: two columns on a laptop with Start game in view, one column on a phone', async () => {
  const env = await setup();
  try {
    const a = await env.post('create', { name: 'Vaibhav' });
    for (let i = 0; i < 3; i++) await env.post('addBot', { code: a.code, token: a.token });
    await env.post('join', { code: a.code, name: 'Leo' });
    await env.post('join', { code: a.code, name: 'Wanda', watch: true });
    const page = await env.open(a.code, a.token, { width: 1280, height: 720 });
    const layout = () => page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const start = [...document.querySelectorAll('.actions .btn')].find((b) => b.textContent.trim() === 'Start game').getBoundingClientRect();
      return { startBottom: start.bottom, view: innerHeight, codeX: box('.lobby-code').left, settingsX: box('.lobby-settings').left, playersX: box('.lobby-main').left,
        settingsY: box('.lobby-settings').top, codeY: box('.lobby-code').bottom, playersY: box('.lobby-main .people').top };
    });
    let l = await layout();
    assert.ok(l.startBottom <= l.view, 'Start game in view: ' + JSON.stringify(l));
    assert.ok(Math.abs(l.settingsX - l.codeX) < 40 && l.settingsY > l.codeY, 'settings under the code: ' + JSON.stringify(l));
    assert.ok(l.playersX > l.codeX + 250, 'players in the right column');
    // a phone: one column, settings between the players and the buttons
    await page.setViewport({ width: 390, height: 844 });
    await sleep(200);
    l = await layout();
    assert.ok(l.settingsY > l.playersY && l.startBottom > l.settingsY, 'one column: ' + JSON.stringify(l));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scroll');
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
