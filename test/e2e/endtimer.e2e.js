// After the last flip, a countdown shows and the game ends when it runs out: a hard cutoff,
// so making a word during the countdown doesn't buy more time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, text, waitText, apiGame, flipOnce, findMove, sleep } from './browser.js';

const secondsLeft = async (page) => Number((await text(page, '.turn'))[0].match(/in (\d+)s/)[1]);

test('the game ends 10 seconds after the last flip, even if words are made meanwhile', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana'], { bag: 'half' });
    const page = await env.open(code, tokens.Vaibhav);
    while (await flipOnce(env, code, tokens));
    await waitText(page, '.turn', /The bag is empty\. Game ends in \d+s$/);
    const first = await secondsLeft(page);
    await sleep(2200);
    // a word made now doesn't restart the countdown
    const m = findMove(await env.state(code, tokens.Sahana));
    assert.ok(m, 'a word to make');
    assert.equal((await env.post('claim', { code, token: tokens.Sahana, word: m.word, selected: m.selected })).status, 200);
    await waitText(page, '.log li', new RegExp(m.word));
    const later = await secondsLeft(page);
    assert.ok(later <= first - 2, `still counting down after a word (${first} → ${later})`);
    await page.waitForSelector('.results', { timeout: 10000 });
    await waitText(page, '.results-head', /Time’s up: 10 seconds after the last tile was flipped/);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
