// Once the bag is empty, a countdown shows and the game ends by itself with no new word.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, text, waitText, apiGame, flipOnce, sleep } from './browser.js';

test('the game ends by itself 10 seconds after the bag runs out, with a countdown', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana'], { bag: 'half' });
    const page = await env.open(code, tokens.Vaibhav);
    while (await flipOnce(env, code, tokens));
    await waitText(page, '.turn', /Game ends in \d+s unless someone makes a word/);
    const first = Number((await text(page, '.turn'))[0].match(/in (\d+)s/)[1]);
    await sleep(2200);
    const later = Number((await text(page, '.turn'))[0].match(/in (\d+)s/)[1]);
    assert.ok(later < first, `counts down (${first} → ${later})`);
    await page.waitForSelector('.results', { timeout: 12000 });
    await waitText(page, '.results-head', /Time’s up: no new word for 10 seconds/);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
