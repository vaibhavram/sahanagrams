// The stats card on the home screen (signed out, a new account, after a game) and opening a past game from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, click, waitText, findMove } from './browser.js';
import { fakeGoogle, googleEnv, signIn, api, flipAll, stateOf } from '../helpers.js';

const shot = async (page, name) => { if (process.env.MEASURE) await page.screenshot({ path: process.env.MEASURE + '/stats-' + name + '.png', fullPage: true }); };

test('stats card: a pitch when signed out, "No games yet", then the game, which opens its end screen', async () => {
  const fake = await fakeGoogle();
  const env = await setup({ ...googleEnv(fake), CLOCK_MS: '100' });
  try {
    // signed out (as a guest): the pitch
    const guest = await env.person();
    await guest.goto(env.base + '/');
    await click(guest, 'Continue as guest');
    await guest.waitForSelector('.stats-card .sc-pitch');
    assert.equal(await guest.$$eval('.stats-card .btn.google', (b) => b.length), 1);

    // a new account: 1200 and no games
    const ada = await env.person();
    await ada.goto(env.base + '/');
    fake.nextSub = 'e2e-ada';
    await Promise.all([ada.waitForNavigation(), click(ada, 'Sign in with Google')]);
    await ada.waitForSelector('#username-input');
    await ada.type('#username-input', 'Ada');
    await click(ada, 'Save username');
    await waitText(ada, '.stats-card .sc-empty', 'No games yet');
    assert.equal(await ada.$eval('.stats-card .sc-r', (e) => e.textContent), '1200');

    // a game against Bea (through the API, as Ada's own session)
    const cookie = (await ada.cookies()).filter((c) => c.name === 'sg_session').map((c) => c.name + '=' + c.value).join('');
    const asAda = api(env.base, cookie);
    const beaCookie = await signIn(env.base, fake, 'e2e-bea');
    const asBea = api(env.base, beaCookie);
    await asBea('username', { username: 'Bea' });
    const g = await asAda('create', { settings: { bag: 'half' } });
    const b = await asBea('join', { code: g.code });
    await asAda('start', { code: g.code, token: g.token });
    await flipAll(asAda, g.code, [g.token, b.token]);
    const move = findMove(await stateOf(env.base)(g.code, g.token), { poolOnly: true });
    await asAda('claim', { code: g.code, token: g.token, word: move.word });
    await asBea('end', { code: g.code, token: b.token });

    // back on the home screen: the game, a rating above 1200, the longest word
    await ada.goto(env.base + '/');
    await ada.waitForSelector('.stats-card .sc-game');
    assert.ok(Number(await ada.$eval('.stats-card .sc-r', (e) => e.textContent)) > 1200);
    assert.deepEqual(await ada.$$eval('.sc-bar b', (bs) => bs.map((x) => x.textContent)), ['1', '1', '1', String(move.word.length - 2)]); // games, wins, words debuted (the word Ada made), best score
    assert.deepEqual(await ada.$$eval('.sc-bar span', (s) => s.map((x) => x.textContent)), ['games', 'wins', 'words debuted', 'best score']);
    assert.match(await ada.$eval('.sc-game', (e) => e.textContent), /1st.*players.*Today.*▲/s);
    // Debuts, under Open games: the word Ada just made, how long ago (no names), and the words played in all
    await ada.waitForSelector('.debuts .db');
    assert.equal(await ada.$eval('.debuts .db .db-w .mini', (e) => e.getAttribute('aria-label')), move.word);
    assert.equal(await ada.$eval('.debuts .db-when', (e) => e.textContent), 'just now');
    assert.equal(await ada.$eval('.debuts .db-count', (e) => e.textContent), '1 word played');
    await shot(ada, 'home');

    // tap it: that game's end screen, read-only, with Back home
    await ada.click('.sc-game');
    await ada.waitForSelector('.left.done .results');
    assert.match(ada.url(), /\/game\/g[a-z0-9]+$/);
    await waitText(ada, '.past-when', 'Game from Today');
    assert.equal(await ada.$('.react-add'), null, 'no reacting to a past game');
    assert.ok(await ada.$eval('.player h3', (e) => e.textContent.includes('Ada (you)')));
    await shot(ada, 'past');
    await ada.click('.player .word');
    await ada.waitForSelector('.modal');
    await ada.keyboard.press('Escape');
    // a link works for anyone, straight away
    const url = ada.url();
    await guest.goto(url);
    await guest.waitForSelector('.left.done .results');
    assert.ok(!(await guest.$eval('.players', (e) => e.textContent)).includes('(you)'));
    // Back home
    await click(ada, 'Back home');
    await ada.waitForSelector('.stats-card .sc-game');
    assert.equal(new URL(ada.url()).pathname, '/');

    // an invite link: signed in, straight into the lobby; signed out, the join screen with the code filled in
    const inv = await asBea('create', {});
    await ada.goto(env.base + '/' + inv.code);
    await ada.waitForSelector('.lobby-code');
    await waitText(ada, '.people li', 'Ada');
    const stranger = await env.person();
    await stranger.goto(env.base + '/' + inv.code);
    await stranger.waitForSelector('.btn.google');
    assert.equal(await stranger.$eval('#code-input', (e) => e.value), inv.code);
    assert.equal(await stranger.$('.lobby-code'), null);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); fake.stop(); }
});
