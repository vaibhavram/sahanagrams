// Room on screen: a full 6-player game, played to the end through the API, must leave every word
// visible without scrolling on common laptop sizes, and the phone layout mustn't scroll sideways.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, findMove, apiGame, flipOnce, sleep } from './browser.js';

test('every word, and the end screen, fit on screen at the end of a full 6-player game', async () => {
  const env = await setup();
  try {
    const names = ['Vaibhav', 'Sahana', 'Mira', 'Leo', 'Ana', 'Kim'];
    const { code, tokens } = await apiGame(env, names, { bag: 'full' });
    // play: flip, then the longest word anyone can make (steals included), by a different player each time
    let turn = 0;
    for (let i = 0; i < 400; i++) {
      const s = await env.state(code, tokens.Vaibhav);
      if (s.game.over) break;
      const m = findMove(s);
      if (m && Math.random() < 0.6) {
        const who = names[turn++ % names.length];
        await env.post('claim', { code, token: tokens[who], word: m.word, selected: m.selected });
      } else if (!(await flipOnce(env, code, tokens)) && !m) break;
    }
    const s = await env.state(code, tokens.Vaibhav);
    const onTable = s.players.reduce((n, p) => n + p.words.reduce((k, w) => k + w.text.length, 0), 0);
    assert.ok(onTable > 100, 'a crowded table: ' + onTable + ' tiles in words');

    const page = await env.open(code, tokens.Vaibhav);
    for (const [w, h] of [[1920, 960], [1440, 790], [1366, 650], [1280, 720], [1280, 560]]) {
      await page.setViewport({ width: w, height: h });
      await sleep(300);
      const fit = await page.evaluate(() => { const p = document.querySelector('.players'); return { client: p.clientHeight, scroll: p.scrollHeight, cls: p.className }; });
      assert.ok(fit.scroll <= fit.client + 1, `${w}×${h}: words overflow (${fit.scroll} > ${fit.client}, ${fit.cls})`);
    }
    // the end screen: the result, leaderboard and awards fit without scrolling at 1440×790 and up;
    // on smaller screens (or a worst case like tied 13-letter words), a fade at the bottom shows there's more
    if (!(await env.state(code, tokens.Vaibhav)).game.over) await env.post('end', { code, token: tokens.Vaibhav });
    await page.waitForSelector('.results');
    for (const [w, h, mustFit] of [[1920, 960, true], [1440, 790, true], [1280, 720, false], [1366, 650, false], [1280, 560, false]]) {
      await page.setViewport({ width: w, height: h });
      await sleep(300);
      const r = await page.evaluate(() => { const e = document.querySelector('.results'); return { client: e.clientHeight, scroll: e.scrollHeight, more: e.classList.contains('more') }; });
      if (process.env.MEASURE) console.log('results', w + '×' + h, JSON.stringify(r));
      if (process.env.MEASURE) await page.screenshot({ path: process.env.MEASURE + '/end-' + w + 'x' + h + '.png' });
      if (mustFit) assert.ok(r.scroll <= r.client + 1, `${w}×${h}: end screen overflows (${r.scroll} > ${r.client})`);
      else assert.ok(r.scroll <= r.client + 1 || r.more, `${w}×${h}: end screen overflows with no fade`);
    }
    await page.setViewport({ width: 390, height: 844 });
    await sleep(300);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(wide <= 0, 'phone layout scrolls sideways by ' + wide + 'px');
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
