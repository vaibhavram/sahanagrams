// In-game chat (Vaibhav, 2026-12-05): the box under the word bar is the chat, the only feed since the play by play
// went: moves, reactions and messages, newest at the bottom, at a fixed height, with a box to send one. While
// paused, move lines have Undo / Accept. Messages that used to sit under the word bar pop up over the face-down tiles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, apiGame, flipOnce, sleep, findMove } from './browser.js';

test('chat: moves, reactions and messages at a fixed height, typing that never touches the game, undo from the chat', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Kim'], { autoFlip: 0 });
    for (let i = 0; i < 10; i++) await flipOnce(env, code, tokens);
    const page = await env.open(code, tokens.Vaibhav, { width: 1280, height: 720 });
    await page.evaluate(() => { window.confirm = () => true; });
    // the chat straight away, no tabs; empty, it's already its full height
    await page.waitForSelector('.log .feed');
    assert.equal(await page.$('.log-tabs'), null);
    const heights = () => page.evaluate(() => [document.querySelector('.log').offsetHeight, document.querySelector('.left').offsetHeight]);
    const [h0, leftH] = await heights();
    assert.ok(h0 >= leftH * 0.25, `chat box ${h0}px of ${leftH}px`);

    await env.post('chat', { code, token: tokens.Kim, text: 'good luck!' });
    await page.waitForSelector('.log .feed .cm');
    assert.equal(await page.$eval('.log .feed .cm .who', (e) => e.textContent), 'Kim');
    assert.equal(await page.$eval('.log .feed .cm .bub', (e) => e.textContent), 'good luck!');

    // typing a message: spaces don't pause, letters don't go to the word bar; Enter sends
    await page.click('#chat-input');
    await page.keyboard.type('hi there all');
    await sleep(200);
    assert.equal((await env.state(code, tokens.Vaibhav)).game.paused, null, 'not paused');
    assert.equal(await page.$eval('#word-input', (e) => e.value), '');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.log .feed .cm.me');
    assert.equal(await page.$eval('.log .feed .cm.me .bub', (e) => e.textContent), 'hi there all');
    assert.equal(await page.$eval('#chat-input', (e) => e.value), '');
    assert.deepEqual((await env.state(code, tokens.Kim)).game.chat.map((m) => m.text), ['good luck!', 'hi there all']);
    // Esc: back to the word bar
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'word-input');

    // a word turned down: a popup over the face-down tiles, nothing under the word bar, gone after 3 seconds
    const barTop = await page.$eval('.bar', (e) => e.getBoundingClientRect().top);
    await page.keyboard.type('qzx');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.toast');
    const t = await page.$eval('.toast', (e) => { const r = e.getBoundingClientRect(), b = document.querySelector('.bag').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, bagTop: b.top }; });
    assert.ok(t.bottom < barTop && t.top <= t.bagTop + 20, 'over the tiles ' + JSON.stringify(t));
    assert.equal(await page.$eval('.bar', (e) => e.getBoundingClientRect().top), barTop, 'the word bar stays put');
    const shown = Date.now();
    // the attempt is in the chat too, for everyone, whatever was wrong with it
    await page.waitForFunction(() => [...document.querySelectorAll('.log .feed li.sys')].some((l) => /^You tried QZX: /.test(l.textContent.trim())));
    // gone after 3 seconds; the popup is see-through
    assert.ok(await page.$eval('.toast', (e) => { const m = /rgba\(.*,\s*([\d.]+)\)/.exec(getComputedStyle(e).backgroundColor); return m && +m[1] < 0.9; }), 'see-through');
    await page.waitForFunction(() => !document.querySelector('.toast'), { timeout: 5000 });
    assert.ok(Date.now() - shown < 3600, 'gone after about 3 s');

    // a move and a reaction show up in the feed, below the messages; a word made gets no message
    const m = findMove(await env.state(code, tokens.Kim), { poolOnly: true });
    await page.$eval('#word-input', (e) => e.select());
    await page.keyboard.type(m.word.toLowerCase());
    await page.keyboard.press('Enter');
    await page.waitForSelector('.word.latest');
    assert.equal(await page.$('.toast'), null);
    const wid = (await env.state(code, tokens.Kim)).game.log.find((e) => e.t === 'claim').wid;
    await env.post('react', { code, token: tokens.Kim, wid, emoji: 'clap' });
    await page.waitForSelector('.log .feed .crx');
    const lines = await page.$$eval('.log .feed li', (ls) => ls.map((l) => l.querySelector('.txt, .bub') ? (l.querySelector('.txt') || l).textContent.trim() : l.textContent.trim()));
    assert.match(lines.at(-2), new RegExp('You grabbed ' + m.word));
    assert.equal(lines.at(-1), 'Kim reacted 👏 to ' + m.word);
    // the newest is in view (the feed follows the bottom), and the box hasn't grown
    assert.ok(await page.$eval('.log .feed', (e) => e.scrollTop + e.clientHeight >= e.scrollHeight - 8));
    assert.equal((await heights())[0], h0, 'fixed height');

    // paused: the host undoes the word from its line in the chat
    assert.equal(await page.$('.log .feed .undo'), null); // only while paused
    await page.click('[aria-label=Pause]');
    await page.waitForSelector('.log .feed li.sys .undo');
    await page.click('.log .feed li.sys .undo');
    await page.waitForSelector('.log .feed li.sys.undone');
    assert.match(await page.$eval('.log .feed li.sys.undone', (e) => e.textContent), /undone by Vaibhav/);
    assert.ok(!(await env.state(code, tokens.Kim)).game.log.find((e) => e.t === 'claim' && !e.undone));
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
