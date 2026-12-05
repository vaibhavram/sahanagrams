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
    // settings: only who can join, the bag and auto-flip (the rest of the rules are fixed)
    const checked = await host.evaluate(() => Object.fromEntries([...document.querySelectorAll('input[type=radio]:checked')].map((i) => [i.name, i.closest('label').textContent.trim()])));
    assert.deepEqual(Object.keys(checked).sort(), ['autoflip', 'bag', 'vis']);
    assert.equal(checked.autoflip, '10 seconds');
    assert.equal(await host.$('input[type=checkbox]'), null);
    await click(host, 'Create game');
    await host.waitForSelector('.lobby-code');
    const code = host.url().split('/').pop();
    assert.match(code, /^[A-Z]{4}$/);
    assert.deepEqual((await text(host, '.settings-list li')).length, 3); // who can join, bag, auto-flip

    // a code typed on the home screen: no just-this-game screen, Join goes straight to the lobby; the logo goes home
    const pat = await env.person();
    await pat.goto(env.base);
    await pat.type('#name-input', 'Pat');
    await pat.type('#code-input', code);
    assert.ok((await text(pat, '.btn.primary')).includes('Start a new game'), 'still the home screen');
    await pat.click('.join-row .btn.primary');
    await pat.waitForSelector('.lobby-code');
    await waitText(host, 'h3', /Players · 2/);
    await pat.click('.logo'); // "Leave this game and go home?" (the host is there): the test browser says yes
    await pat.waitForSelector('#home-h');
    assert.equal(new URL(pat.url()).pathname, '/');
    await waitText(host, 'h3', /Players · 1/);

    const guest = await env.person();
    await guest.goto(env.base + '/' + code);
    await guest.type('#name-input', 'Sahana');
    // the code box, Join and Spectate on one line, all the same height (Vaibhav, 2026-12-04)
    const box = await guest.evaluate(() => {
      const r = (sel) => document.querySelector(sel).getBoundingClientRect();
      const [i, j, s] = [r('#code-input'), r('.join-row .btn.primary'), r('.join-row .spectate')];
      return { tops: [i.top, j.top, s.top], heights: [i.height, j.height, s.height], order: i.right <= j.left && j.right <= s.left };
    });
    assert.equal(new Set(box.tops).size, 1, JSON.stringify(box));
    assert.equal(new Set(box.heights).size, 1, JSON.stringify(box));
    assert.ok(box.order, JSON.stringify(box));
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
    assert.equal(await other.$('.toast'), null);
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
    await waitText(guest, '.word.latest', move.word.split('').join(''));
    assert.equal(await guest.$('.toast'), null); // no message for a word made (Vaibhav, 2026-12-05)
    // both screens show it, highlighted as the latest word
    for (const p of [host, guest]) {
      await waitText(p, '.word.latest', move.word.split('').join(''));
      await waitText(p, '.log .feed li.sys', new RegExp('grabbed ' + move.word)); // in the chat
    }
    assert.match((await text(guest, '.turn'))[0], /Your turn/); // the claimer flips next
    await sleep(800); // let the claim animation finish
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
