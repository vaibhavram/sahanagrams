// Watching: join to watch, join mid-game (and watch), ask to play next, restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, click, text, waitText, apiGame, flipOnce, sleep } from './browser.js';

test('watchers see the game without the word bar, and can play from the next game', async () => {
  const env = await setup();
  try {
    const a = await env.post('create', { name: 'Vaibhav' });
    const sahana = (await env.post('join', { name: 'Sahana', code: a.code })).token;
    const host = await env.open(a.code, a.token);

    // a friend opens the link and picks "or just watch"
    const watcher = await env.person();
    await watcher.goto(env.base + '/' + a.code);
    await watcher.type('#name-input', 'Mira');
    await click(watcher, 'or just watch');
    await waitText(host, 'h3', /Watching · 1/);
    await waitText(watcher, '.seat-switch', /You’re watching/);

    await click(host, 'Start game');
    await host.waitForSelector('.game');
    for (let i = 0; i < 5; i++) await flipOnce(env, a.code, { Vaibhav: a.token, Sahana: sahana });
    // someone joining mid-game watches, even though they pressed Join
    const late = await env.person();
    await late.goto(env.base + '/' + a.code);
    await late.type('#name-input', 'Leo');
    await click(late, 'Join');
    await late.waitForSelector('.watching');
    assert.equal(await late.$('#word-input'), null);
    assert.equal(await late.$('[aria-label=Pause]'), null);
    await waitText(host, '.watch-count', /2/);

    await click(late, 'Play next game');
    await waitText(late, '.watching', /You’ll play next game/);
    await host.click('[aria-label="Restart game"]');
    await late.waitForSelector('#word-input');
    const players = await text(late, '.player h3');
    assert.ok(players.includes('Leo (you)'), players.join());
    await watcher.waitForSelector('.watching'); // Mira didn't ask, so she still watches
    await sleep(300);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
