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
    assert.equal(checked.autoflip, '10 seconds');
    assert.equal(checked.endafter, '10 seconds');
    assert.ok(!/\bQI\b|\bZA\b/.test(await host.evaluate(() => document.body.textContent)), 'full-list examples are 4+ letters');
    await click(host, 'Create game');
    await host.waitForSelector('.lobby-code');
    const code = host.url().split('/').pop();
    assert.match(code, /^[A-Z]{4}$/);
    assert.ok((await text(host, '.settings-list li')).includes('Ends 10 seconds after the last tile is flipped'));

    const guest = await env.person();
    await guest.goto(env.base + '/' + code);
    await guest.type('#name-input', 'Sahana');
    // the code box is exactly as tall as Join beside it; a smaller Spectate sits under Join
    const box = await guest.evaluate(() => {
      const r = (sel) => document.querySelector(sel).getBoundingClientRect();
      const [i, j, s] = [r('#code-input'), r('.join-actions .btn'), r('.spectate')];
      return { inputTop: i.top, inputH: i.height, joinTop: j.top, joinH: j.height, spectateTop: s.top, spectateH: s.height, joinBottom: j.bottom };
    });
    assert.equal(box.inputH, box.joinH, JSON.stringify(box));
    assert.equal(box.inputTop, box.joinTop, JSON.stringify(box));
    assert.ok(box.spectateTop >= box.joinBottom && box.spectateH < box.joinH, JSON.stringify(box));
    // Enter in the code box joins (the code is already filled in from the link)
    await guest.focus('#code-input');
    await guest.keyboard.press('Enter');
    await waitText(host, 'h3', /Players · 2/);
    await click(host, 'Start game');
    await host.waitForSelector('.game');
    await guest.waitForSelector('.game');

    // Enter with an empty box off your turn quietly does nothing: no message, no flip
    const other = (await host.evaluate(() => !!document.querySelector('.turn.mine'))) ? guest : host;
    await other.focus('#word-input');
    await other.keyboard.press('Enter');
    await sleep(400);
    assert.equal(await other.$('.msg'), null);
    assert.equal((await other.$$('.pool [data-tid]')).length, 0);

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
