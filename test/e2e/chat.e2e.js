// In-game chat (Vaibhav, 2026-12-05): the box under the word bar has Play by play | Chat tabs. The Chat tab
// shows moves, reactions and messages, newest at the bottom, with a box to send one; Play by play shows a count
// of new messages instead of the messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, apiGame, flipOnce, sleep, findMove } from './browser.js';

test('chat: a count of new messages on the tab, then moves, reactions and messages, and typing that never touches the game', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Kim'], { autoFlip: 0 });
    for (let i = 0; i < 10; i++) await flipOnce(env, code, tokens);
    const page = await env.open(code, tokens.Vaibhav, { width: 1280, height: 720 });
    await page.waitForSelector('.log-tabs');
    // the play by play to start with; Kim says something: a count, not the message
    assert.equal(await page.$('.log .feed'), null);
    await env.post('chat', { code, token: tokens.Kim, text: 'good luck!' });
    await page.waitForSelector('.log-tabs .unread');
    assert.equal(await page.$eval('.log-tabs .unread', (e) => e.textContent), '1');
    assert.ok(!(await page.$eval('.log', (e) => e.textContent)).includes('good luck!'));

    // the Chat tab: the message, and the count gone
    await page.click('.log-tabs button:nth-child(2)');
    await page.waitForSelector('.log .feed .cm');
    assert.equal(await page.$eval('.log .feed .cm .who', (e) => e.textContent), 'Kim');
    assert.equal(await page.$eval('.log .feed .cm .bub', (e) => e.textContent), 'good luck!');
    assert.equal(await page.$('.log-tabs .unread'), null);
    // with one message, the box is still its full height (26% of the column), not a line tall
    const [logH, leftH] = await page.evaluate(() => [document.querySelector('.log').offsetHeight, document.querySelector('.left').offsetHeight]);
    assert.ok(logH >= leftH * 0.25, `chat box ${logH}px of ${leftH}px`);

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

    // a move and a reaction show up in the feed, below the messages
    const m = findMove(await env.state(code, tokens.Kim), { poolOnly: true });
    await env.post('claim', { code, token: tokens.Kim, word: m.word });
    const wid = (await env.state(code, tokens.Kim)).game.log.find((e) => e.t === 'claim').wid;
    await env.post('react', { code, token: tokens.Kim, wid, emoji: 'clap' });
    await page.waitForSelector('.log .feed .crx');
    const lines = await page.$$eval('.log .feed li', (ls) => ls.map((l) => l.textContent.trim()));
    assert.match(lines.at(-2), new RegExp('Kim grabbed ' + m.word));
    assert.equal(lines.at(-1), 'Kim reacted 👏 to ' + m.word);
    // the newest is in view (the feed follows the bottom)
    assert.ok(await page.$eval('.log .feed', (e) => e.scrollTop + e.clientHeight >= e.scrollHeight - 8));

    // remembered in this browser; back to the play by play
    assert.equal(await page.evaluate(() => localStorage.getItem('sg:logtab')), 'chat');
    await page.click('.log-tabs button:nth-child(1)');
    await page.waitForSelector('.log ol:not(.feed)');
    assert.equal(await page.$('.log .feed'), null);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
