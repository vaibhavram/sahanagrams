// Pausing, and fixing words while paused: accept one the word list turned down, then undo it,
// after which that word doesn't count for the rest of the game.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, click, text, waitText, findNonWord, poolRects, apiGame, flipOnce, sleep } from './browser.js';

test('pause keeps the tiles still; a turned-down word can be accepted, then undone, and then stops counting', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana'], { bag: 'half' });
    for (let i = 0; i < 8; i++) await flipOnce(env, code, tokens);
    const host = await env.open(code, tokens.Vaibhav);
    const guest = await env.open(code, tokens.Sahana);
    await sleep(400);

    // pausing turns the tiles face down without moving or resizing them
    const before = await poolRects(host);
    assert.equal(before.length, 8);
    await host.click('[aria-label=Pause]');
    await host.waitForSelector('.pool.down');
    assert.deepEqual(await poolRects(host), before);
    assert.ok(await guest.$eval('#word-input', (i) => i.disabled));
    await host.keyboard.press(' '); // Space resumes
    await host.waitForSelector('.pool:not(.down)');
    assert.deepEqual(await poolRects(host), before);
    // a space typed mid-word is dropped, not a pause; with the box empty, Space pauses
    await guest.waitForFunction(() => !document.querySelector('#word-input').disabled);
    await guest.focus('#word-input');
    await guest.keyboard.type('RA IN');
    await sleep(300);
    assert.equal(await guest.$('.pool.down'), null, 'not paused');
    assert.equal(await guest.$eval('#word-input', (i) => i.value), 'RAIN');
    await guest.$eval('#word-input', (i) => { i.select(); });
    await guest.keyboard.press('Backspace');
    await guest.keyboard.press(' ');
    await host.waitForSelector('.pool.down');
    await host.keyboard.press(' ');
    await host.waitForSelector('.pool:not(.down)');

    // a made-up word from the middle's letters is turned down, and logged
    const nonWord = findNonWord(await env.state(code, tokens.Sahana));
    assert.ok(nonWord);
    await guest.focus('#word-input');
    await guest.keyboard.type(nonWord);
    await guest.keyboard.press('Enter');
    await waitText(guest, '.toast', /pause and accept it/); // a popup over the face-down tiles
    await waitText(host, '.log li.rejected', new RegExp('Sahana tried ' + nonWord + ': not in the word list'));
    assert.equal(await host.$('.log .accept'), null); // only while paused

    await host.click('[aria-label=Pause]');
    await click(host, 'Accept');
    await waitText(guest, '.player .word', nonWord.split('').join(''));
    await waitText(host, '.log li', /accepted by Vaibhav/);
    assert.match((await text(host, '.log .feed li.sys')).at(-1), new RegExp('Sahana grabbed ' + nonWord));

    await click(host, 'Undo');
    await waitText(host, '.log li.undone', /undone by Vaibhav/);
    await guest.waitForFunction(() => !document.querySelector('.player .word'));

    // undone, the word no longer counts in this game: saying it again is turned down, and says why
    await host.keyboard.press(' ');
    await host.waitForSelector('.pool:not(.down)');
    await guest.waitForFunction(() => !document.querySelector('#word-input').disabled);
    await guest.focus('#word-input');
    await guest.$eval('#word-input', (i) => i.select()); // replace what's still in the word bar
    await guest.keyboard.type(nonWord);
    await guest.keyboard.press('Enter');
    await waitText(guest, '.toast', /was undone earlier in this game/);
    await waitText(host, '.log li.rejected', new RegExp('Sahana tried ' + nonWord + ': undone earlier in this game'));
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
