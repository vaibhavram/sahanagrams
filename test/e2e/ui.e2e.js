// Fixes from the UI audit (Vaibhav, 2026-12-04): a crowded middle stays readable (tiles shrink and spread
// out instead of piling up), and the lobby is two columns on a laptop so Start game is in view.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, apiGame, flipOnce, sleep, findMove } from './browser.js';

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
    assert.ok(c.bad <= 5, 'hardly any covered letters (spots are random; a few of ~2,400 pairs can touch): ' + JSON.stringify(c));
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

// a 6-player game played through the API: short words from the middle until one tile is left in the bag
// (the last flip starts a 10 s end clock, so the test flips it once the page is open, then pauses)
async function sixPlayers(env) {
  const names = ['Vaibhav', 'Ana', 'Kim', 'Leo', 'Priya', 'Theodora_Long'];
  const { code, tokens } = await apiGame(env, names, { autoFlip: 0 });
  for (let i = 0; i < 1000; i++) {
    const s = await env.state(code, tokens.Vaibhav);
    const m = s.game.pool.length >= 3 && findMove(s, { poolOnly: true });
    // the last tiles stay in the middle, so a word can still be made and the game doesn't end itself
    if (m && m.word.length <= 5 && s.game.bagLeft > 10 && (await env.post('claim', { code, token: tokens[names[i % 6]], word: m.word })).status === 200) continue;
    if (s.game.bagLeft <= 1) break;
    if (!(await flipOnce(env, code, tokens))) break;
  }
  assert.equal((await env.state(code, tokens.Vaibhav)).game.bagLeft, 1, 'one tile left in the bag');
  return { code, tokens };
}

test('game screen fits: the header on one row at 1024, End it never under the word bar, word tiles as big as fit, the play by play fades', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await sixPlayers(env);
    const page = await env.open(code, tokens.Vaibhav, { width: 1024, height: 720 });
    await flipOnce(env, code, tokens);
    await env.post('pause', { code, token: tokens.Vaibhav }); // stops the end clock
    await page.waitForSelector('.turn-row .btn.ghost'); // the bag is empty: "Nobody can make a word? End it"
    const look = () => page.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const btns = [...document.querySelectorAll('header .head-right .btn')].map((b) => b.getBoundingClientRect().top);
      const p = document.querySelector('.players');
      return { endBottom: r('.turn-row .btn.ghost').bottom, barTop: r('.bar').top, headRows: new Set(btns.map(Math.round)).size,
        lw: parseFloat(getComputedStyle(p).getPropertyValue('--lw')), fits: p.scrollHeight <= p.clientHeight + 1, logMore: document.querySelector('.log ol').classList.contains('more') };
    });
    for (const [w, h] of [[1024, 720], [1024, 768], [1280, 720], [1440, 790], [1280, 640], [1440, 680]]) {
      await page.setViewport({ width: w, height: h }); await sleep(300);
      const l = await look();
      assert.ok(l.endBottom <= l.barTop + 1, `${w}×${h}: End it is above the word bar ` + JSON.stringify(l));
      assert.equal(l.headRows, 1, `${w}×${h}: header buttons on one row`);
      assert.ok(l.fits && l.lw >= 19 && l.lw <= 36, `${w}×${h}: words fit ` + JSON.stringify(l));
      // one pixel bigger wouldn't fit (unless already the biggest)
      if (l.lw < 36) assert.ok(await page.evaluate((lw) => {
        const p = document.querySelector('.players');
        const set = (x) => { p.style.setProperty('--lw', x + 'px'); p.classList.toggle('big', x > 30); p.classList.toggle('tight', x < 27); p.classList.toggle('slim', x < 23); }; // as fitWords does
        set(lw + 1); const over = p.scrollHeight > p.clientHeight + 1; set(lw); return over;
      }, l.lw), `${w}×${h}: ${l.lw} is the biggest that fits`);
      assert.ok(l.logMore, `${w}×${h}: the play by play fades at the bottom`);
    }
    // scrolled to the end, no fade
    await page.evaluate(() => { const ol = document.querySelector('.log ol'); ol.scrollTop = ol.scrollHeight; });
    await sleep(150);
    assert.equal(await page.evaluate(() => document.querySelector('.log ol').classList.contains('more')), false);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});

test('two players: word tiles grow to fill the room', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Ana'], { autoFlip: 0 });
    for (let i = 0; i < 12; i++) await flipOnce(env, code, tokens);
    const m = findMove(await env.state(code, tokens.Vaibhav), { poolOnly: true });
    await env.post('claim', { code, token: tokens.Vaibhav, word: m.word });
    const page = await env.open(code, tokens.Vaibhav, { width: 1440, height: 900 });
    await page.waitForSelector('.players .word');
    await sleep(300);
    assert.equal(await page.evaluate(() => document.querySelector('.players .word .l').offsetWidth), 36);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});

// Removing someone (Vaibhav, 2026-12-04, option B): hover their chip or card, click the × badge on its corner
test('the host removes people and bots by hovering them and clicking the corner ×', async () => {
  const env = await setup();
  try {
    const a = await env.post('create', { name: 'Vaibhav', settings: { autoFlip: 0 } });
    const kim = await env.post('join', { code: a.code, name: 'Kim' });
    await env.post('join', { code: a.code, name: 'Leo' });
    await env.post('addBot', { code: a.code, token: a.token });
    await env.post('addBot', { code: a.code, token: a.token });
    const page = await env.open(a.code, a.token, { width: 1280, height: 720 });
    await page.waitForSelector('.lobby-main .people li.removable');
    // say yes to the confirm in the page itself: a real dialog can stall puppeteer when several browsers run at once
    const asked = () => page.evaluate(() => { window.asked = []; window.confirm = (q) => { window.asked.push(q); return true; }; });
    await asked();
    const badge = (sel, name) => page.evaluate((sel, name) => {
      const box = [...document.querySelectorAll(sel)].find((e) => e.textContent.includes(name));
      const x = box.querySelector(':scope > .corner-x');
      if (!x) return null;
      const r = x.getBoundingClientRect(), b = box.getBoundingClientRect();
      return { shown: getComputedStyle(x).opacity === '1', corner: Math.abs(r.right - b.right) < 14 && Math.abs(r.top - b.top) < 14 };
    }, sel, name);
    const hover = async (sel, name) => (await page.evaluateHandle((sel, name) => [...document.querySelectorAll(sel)].find((e) => e.textContent.includes(name)), sel, name)).hover();
    // the lobby: hidden until hovered, on the chip's corner; none on the host's own chip
    await page.mouse.move(2, 2);
    assert.deepEqual(await badge('.lobby-main .people li', 'Kim'), { shown: false, corner: true });
    assert.equal(await badge('.lobby-main .people li', 'Vaibhav'), null);
    await hover('.lobby-main .people li', 'Kim'); await sleep(250);
    assert.equal((await badge('.lobby-main .people li', 'Kim')).shown, true);
    await page.click('.lobby-main [aria-label="Remove Kim"]');
    await page.waitForFunction(() => ![...document.querySelectorAll('.lobby-main .people li')].some((l) => l.textContent.includes('Kim')), { timeout: 8000 });
    assert.deepEqual(await page.evaluate(() => window.asked.length), 1, 'asked first');
    assert.equal((await env.post('check', { code: a.code, token: kim.token })).status, 403);
    // a bot goes straight away in the lobby
    await hover('.lobby-main .people li', 'Bot 2'); await sleep(200);
    await page.click('.lobby-main [aria-label="Remove Bot 2"]');
    await page.waitForFunction(() => ![...document.querySelectorAll('.lobby-main .people li')].some((l) => l.textContent.includes('Bot 2')), { timeout: 8000 });
    assert.deepEqual(await page.evaluate(() => window.asked.length), 1, 'not asked for a bot in the lobby');

    // the game: the same badge on the card's corner, for bots too
    await env.post('start', { code: a.code, token: a.token });
    await env.post('pause', { code: a.code, token: a.token });
    await page.waitForSelector('.player.removable', { timeout: 8000 });
    await asked();
    await page.mouse.move(2, 2); await sleep(200);
    assert.deepEqual(await badge('.player', 'Bot 1'), { shown: false, corner: true });
    assert.ok(await page.evaluate(() => { // not cut off by the scrolling column
      const x = document.querySelector('.player .corner-x').getBoundingClientRect(), col = document.querySelector('.players').getBoundingClientRect();
      return x.top >= col.top && x.right <= col.right;
    }), 'the badge fits in the column');
    await hover('.player', 'Bot 1'); await sleep(250);
    assert.equal((await badge('.player', 'Bot 1')).shown, true);
    await page.click('.player [aria-label="Remove Bot 1"]');
    await page.waitForFunction(() => [...document.querySelectorAll('.player')].find((c) => c.textContent.includes('Bot 1')).textContent.includes('Left'), { timeout: 8000 });
    assert.deepEqual(await page.evaluate(() => window.asked), ['Remove Bot 1 from this game?'], 'asked mid-game');
    assert.equal(await badge('.player', 'Bot 1'), null, 'no badge once they’ve left');
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
