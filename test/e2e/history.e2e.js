// Tapping a word while paused, or once the game is over, shows how it was made: from the middle, then each steal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, text, waitText, findMove, findSteal, apiGame, flipOnce, sleep } from './browser.js';

test('tapping a word shows its history: watchers any time, players while paused and after the game', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana'], { bag: 'half' });
    // Vaibhav makes a word from the middle, then Sahana steals it once she can
    let first = null;
    for (let i = 0; i < 30 && !first; i++) { await flipOnce(env, code, tokens); first = findMove(await env.state(code, tokens.Vaibhav), { poolOnly: true }); }
    assert.ok(first, 'a first word');
    assert.equal((await env.post('claim', { code, token: tokens.Vaibhav, word: first.word })).status, 200);
    let s = await env.state(code, tokens.Sahana);
    const made = s.players.find((p) => p.name === 'Vaibhav').words[0];
    let steal = null;
    for (let i = 0; i < 60 && !steal; i++) {
      steal = findSteal(s, made);
      if (!steal) { await flipOnce(env, code, tokens); s = await env.state(code, tokens.Sahana); }
    }
    assert.ok(steal, 'a steal of ' + made.text);
    const r = await env.post('claim', { code, token: tokens.Sahana, word: steal.word, selected: steal.selected });
    assert.equal(r.status, 200, r.error);

    const page = await env.open(code, tokens.Vaibhav);
    const watcher = await env.person();
    await watcher.goto(env.base + '/' + code);
    await watcher.type('#name-input', 'Mira');
    await watcher.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Join').click());
    await watcher.waitForSelector('.watching');

    // a watcher can look during play
    await watcher.waitForSelector('.word.can-history');
    await watcher.click('[data-wid]');
    await watcher.waitForSelector('.modal');
    assert.equal((await text(watcher, '.hist li p'))[1].replace(/ \+ .*/, ''), 'Sahana stole Vaibhav’s ' + first.word);
    await watcher.keyboard.press('Escape');
    await watcher.waitForFunction(() => !document.querySelector('.modal'));

    // a player can't during play: tapping a word does nothing (tap-to-steal was removed)
    await page.click('[data-wid]');
    await sleep(200);
    assert.equal(await page.$('.modal'), null);
    assert.equal(await page.$('.word.on, .stealing'), null);
    await page.click('[aria-label=Pause]');
    await page.waitForSelector('.word.can-history');
    await page.click('[data-wid]');
    await page.waitForSelector('.modal');
    // the word in tiles, its definition from the word list's dictionary, then how it was made
    assert.equal(await page.$eval('#hist-h', (h) => h.getAttribute('aria-label')), steal.word);
    assert.equal((await text(page, '#hist-h .l')).join(''), steal.word);
    await page.waitForSelector('.defn:not(.loading)');
    const want = await env.post('define', { word: steal.word });
    if (want.senses.length) {
      assert.deepEqual(await text(page, '.defn li'), want.senses.map((x) => x.def));
      assert.deepEqual(await text(page, '.defn .pos'), [...new Set(want.senses.map((x) => x.pos))]);
    } else assert.match((await text(page, '.defn'))[0], /No definition/);
    assert.equal((await text(page, '.modal-sub'))[0].toLowerCase(), 'how it was made');
    const steps = await text(page, '.hist li p');
    assert.equal(steps.length, 2, steps.join(' | '));
    assert.equal(steps[0], 'You made ' + first.word + ' from the middle');
    assert.match(steps[1], new RegExp('^Sahana stole your ' + first.word + ' \\+ [A-Z ]+ → ' + steal.word + '$'));
    // the tiles from the middle are marked: all of the first word, and the added letters of the steal
    const marked = await page.evaluate(() => [...document.querySelectorAll('.hist li')].map((li) => li.querySelectorAll('.l.mid').length));
    assert.deepEqual(marked, [first.word.length, steal.word.length - first.word.length]);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.modal'));

    // resuming closes a player's popup
    await page.click('[data-wid]');
    await page.waitForSelector('.modal');
    await page.keyboard.press(' '); // Space resumes, even with the popup open
    await page.waitForSelector('.pool:not(.down)');
    await page.waitForFunction(() => !document.querySelector('.modal'));

    // and after the game ends
    while (await flipOnce(env, code, tokens));
    assert.equal((await env.post('end', { code, token: tokens.Vaibhav })).status, 200);
    await page.waitForSelector('.results');
    await waitText(page, '.results-head', /Tap any word to see how it was made/);
    await page.click('[data-wid]');
    await page.waitForSelector('.modal');
    assert.equal((await text(page, '.hist li p')).length, 2);
    await page.click('.modal .chip-x');
    await page.waitForFunction(() => !document.querySelector('.modal'));
    await watcher.waitForSelector('.word.can-history');
    await watcher.click('[data-wid]');
    await watcher.waitForSelector('.modal');
    await sleep(200);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
