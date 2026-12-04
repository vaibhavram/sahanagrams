// Bots in the game: each one's level shows next to its name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, text, sleep } from './browser.js';

test('each bot’s level shows next to its name in the player cards', async () => {
  const env = await setup();
  try {
    const a = await env.post('create', { name: 'Vaibhav' });
    for (let i = 0; i < 3; i++) await env.post('addBot', { code: a.code, token: a.token });
    const s = await env.state(a.code, a.token);
    const bots = s.players.filter((p) => p.bot);
    await env.post('botStrength', { code: a.code, token: a.token, id: bots[0].id, strength: 'easy' });
    await env.post('botStrength', { code: a.code, token: a.token, id: bots[2].id, strength: 'hard' });
    await env.post('start', { code: a.code, token: a.token });
    const page = await env.open(a.code, a.token);
    await page.waitForSelector('.player .bot-level');
    // in each bot's card, after its name; none on people
    const tags = await page.evaluate(() => [...document.querySelectorAll('.player-head > div')].map((d) => [d.querySelector('h3').textContent, d.querySelector('.bot-level')?.textContent || null]));
    assert.deepEqual(tags, [['Vaibhav (you)', null], ['Bot 1', 'Easy'], ['Bot 2', 'Normal'], ['Bot 3', 'Hard']]);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    assert.deepEqual(await text(page, '.player .bot-level'), ['Easy', 'Normal', 'Hard']);
    // the robot icon after every bot's name, none after people's (Vaibhav, 2026-12-04)
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.player-head > div')].map((d) => !!d.querySelector('.bot-ico'))), [false, true, true, true]);
    await sleep(200);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
