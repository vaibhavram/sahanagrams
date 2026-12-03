// A deploy while people are playing: the page says it's updating, the game carries on afterwards,
// and new page code is picked up by reloading only once the game is over.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, apiGame, flipOnce, sleep } from './browser.js';

test('a deploy mid-game: "updating", then the game carries on, and the page reloads only when it’s over', async () => {
  const env = await setup({ APP_VERSION: 'v1' });
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana'], { bag: 'half' });
    await flipOnce(env, code, tokens);
    const page = await env.open(code, tokens.Vaibhav);
    await page.waitForSelector('.pool [data-tid]');
    await page.evaluate(() => { window.__notReloaded = true; });

    // the server stops for a deploy: the page says so, rather than just "Reconnecting…"
    env.stopServer();
    await page.waitForSelector('.offline.updating', { timeout: 3000 });
    assert.match(await page.$eval('.offline', (e) => e.textContent), /Sahanagrams is updating/);
    await sleep(1500);
    await env.startServer({ APP_VERSION: 'v2' });

    // back: the banner goes, the same game carries on, and the page hasn't reloaded mid-game
    await page.waitForFunction(() => !document.querySelector('.offline'), { timeout: 10000 });
    await page.waitForSelector('.pool [data-tid]');
    await sleep(1000);
    assert.equal(await page.evaluate(() => window.__notReloaded), true, 'no reload mid-game');
    assert.equal((await env.post('flip', { code, token: (await env.state(code, tokens.Vaibhav)).game.flipper === (await env.state(code, tokens.Vaibhav)).me ? tokens.Vaibhav : tokens.Sahana })).status, 200, 'the game still plays');

    // once it's over, the page reloads to the new code (and comes back to the results)
    while (await flipOnce(env, code, tokens));
    assert.equal((await env.post('end', { code, token: tokens.Vaibhav })).status, 200);
    await page.waitForFunction(() => !window.__notReloaded, { timeout: 10000 });
    await page.waitForSelector('.results');
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
