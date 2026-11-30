// The main path, through the real UI: create a game, a friend joins from the invite link,
// flip with Enter, claim a word by typing it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, click, text, waitText, findMove, sleep } from './browser.js';

test('create, join from the link, flip and claim through the UI', async () => {
  const env = await setup();
  try {
    const host = await env.person();
    await host.goto(env.base);
    await host.type('#name-input', 'Vaibhav');
    await click(host, 'Start a new game');
    // settings: defaults, including the end-of-game timer at 10 seconds
    const checked = await host.evaluate(() => Object.fromEntries([...document.querySelectorAll('input[type=radio]:checked')].map((i) => [i.name, i.closest('label').textContent.trim()])));
    assert.equal(checked.minlen, '3 letters');
    assert.equal(checked.autoflip, 'Never');
    assert.equal(checked.endafter, '10 seconds');
    assert.ok(!/\bQI\b|\bZA\b/.test(await host.evaluate(() => document.body.textContent)), 'full-list examples are 4+ letters');
    await click(host, 'Create game');
    await host.waitForSelector('.lobby-code');
    const code = host.url().split('/').pop();
    assert.match(code, /^[A-Z]{4}$/);
    assert.ok((await text(host, '.settings-list li')).includes('Ends 10 seconds after the bag empties, unless someone makes a word'));

    const guest = await env.person();
    await guest.goto(env.base + '/' + code);
    await guest.type('#name-input', 'Sahana');
    await click(guest, 'Join');
    await waitText(host, 'h3', /Players · 2/);
    await click(host, 'Start game');
    await host.waitForSelector('.game');
    await guest.waitForSelector('.game');

    // flip with Enter, whoever's turn it is, until a word can be made from the middle
    const token = await guest.evaluate((c) => localStorage.getItem('sg:tok:' + c), code);
    let move = null;
    for (let i = 0; i < 40 && !move; i++) {
      for (const p of [host, guest]) {
        if (await p.evaluate(() => !!document.querySelector('.turn.mine'))) {
          await p.focus('#word-input');
          await p.keyboard.press('Enter');
          await sleep(150);
        }
      }
      move = findMove(await env.state(code, token), { poolOnly: true });
    }
    assert.ok(move, 'found a word to claim');
    await sleep(300);
    await guest.focus('#word-input');
    await guest.keyboard.type(move.word.toLowerCase());
    await guest.keyboard.press('Enter');
    await waitText(guest, '.msg.ok', new RegExp(move.word + '! \\+'));
    // both screens show it, highlighted as the latest word
    for (const p of [host, guest]) {
      await waitText(p, '.word.latest', move.word.split('').join(''));
      assert.match((await text(p, '.log li'))[0], new RegExp('grabbed ' + move.word));
    }
    assert.match((await text(guest, '.turn'))[0], /Your turn/); // the claimer flips next
    await sleep(800); // let the claim animation finish
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
