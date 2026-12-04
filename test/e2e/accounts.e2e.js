// The sign-in screen (Google, or join as a guest), picking a username, the home screen with open
// public games, starting a public game, and the host removing a guest who joined from the list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, click, text, waitText, sleep } from './browser.js';
import { fakeGoogle, googleEnv } from '../helpers.js';

const shot = async (page, name) => { if (process.env.MEASURE) await page.screenshot({ path: process.env.MEASURE + '/accounts-' + name + '.png' }); };

test('sign in, pick a username, start a public game; a guest finds it, joins, and can be removed', async () => {
  const fake = await fakeGoogle();
  const env = await setup(googleEnv(fake));
  try {
    // signed out: the sign-in screen
    const host = await env.person();
    await host.goto(env.base + '/');
    await host.waitForSelector('.btn.google');
    assert.equal(await host.$('.open-games'), null, 'no open games before signing in or choosing guest');
    await shot(host, 'signin');
    fake.nextSub = 'e2e-host';
    await Promise.all([host.waitForNavigation(), click(host, 'Sign in with Google')]);
    await host.waitForSelector('#username-input');
    await host.type('#username-input', 'x', { delay: 0 });
    await host.$eval('#username-input', (e) => { e.select(); });
    await host.type('#username-input', 'bad name');
    await click(host, 'Save username');
    await waitText(host, '.err', 'letters, numbers or underscores');
    await host.$eval('#username-input', (e) => { e.select(); });
    await host.type('#username-input', 'Vaibhav');
    await click(host, 'Save username');
    await waitText(host, '#home-h', 'Hi, Vaibhav');
    await host.waitForSelector('.open-games');
    await shot(host, 'home');
    // a public game
    await click(host, 'Start a new game');
    await host.waitForSelector('#create-h');
    await host.evaluate(() => [...document.querySelectorAll('.opt')].find((l) => /^Public/.test(l.textContent.trim())).click());
    await click(host, 'Create game');
    await host.waitForSelector('.lobby-code');
    await waitText(host, '.settings-list li', '^Public');

    // a guest: Continue as guest → the home screen, with the game listed
    const g = await env.person();
    await g.goto(env.base + '/');
    await g.waitForSelector('.btn.google');
    await click(g, 'Continue as guest');
    await g.waitForSelector('.open-games');
    const code = await host.$eval('.code-tiles', (e) => e.getAttribute('aria-label'));
    await g.waitForSelector(`.og-code[aria-label="Game ${code}"]`, { timeout: 8000 }); // listed by its code
    // a person's game comes first; the house games (bots waiting, made while the host was on the home screen) after it, tagged
    assert.equal(await g.$eval('.og .og-code', (e) => e.getAttribute('aria-label')), 'Game ' + code);
    assert.deepEqual(await g.$eval('.og', (e) => [...e.querySelectorAll('.og-actions button')].map((b) => b.textContent.trim())), ['Join', 'Spectate']);
    assert.ok((await g.$$('.og-roster .bot-ico')).length >= 2, 'house games’ bots are marked');
    // each player with their rating: the host is new (no rated games yet), bots have one
    const roster = await g.$eval('.og .og-roster', (e) => [...e.querySelectorAll('.og-p')].map((p) => [p.querySelector('.og-name').textContent, p.querySelector('.og-pr').textContent]));
    assert.equal(roster.length, 1);
    assert.equal(roster[0][1], 'new');
    assert.ok(await g.evaluate(() => [...document.querySelectorAll('.og-p')].some((p) => p.querySelector('.bot-ico') && /^\d+$/.test(p.querySelector('.og-pr').textContent.trim()))));
    await shot(g, 'guest-home');
    // guests can't make public games
    await g.type('#name-input', 'Sahana');
    await click(g, 'Start a new game');
    await g.waitForSelector('#create-h');
    assert.equal(await g.evaluate(() => [...document.querySelectorAll('.opt')].find((l) => /^Public/.test(l.textContent.trim())).querySelector('input').disabled), true);
    await click(g, 'Back');
    await g.waitForSelector('.og-actions .btn');
    await g.click('.og-actions .btn');
    await g.waitForSelector('.lobby-code');
    await waitText(host, '.people li', 'Sahana');
    // remembered: a guest who comes back skips the sign-in screen
    const again = await g.browserContext().newPage();
    await again.goto(env.base + '/');
    await again.waitForSelector('.open-games, .lobby-code');
    assert.equal(await again.$('.signin'), null); // (the home screen's stats card has its own Sign in with Google)
    await again.close();

    // the host removes them; they land on the home screen with a note, and can't rejoin
    await host.click('.people [aria-label="Remove Sahana"]');
    await waitText(g, '.err', 'host removed you', 8000);
    assert.equal(await g.$('.lobby-code'), null);
    await waitText(host, 'h3', 'Players · 1');

    // signing out goes back to the sign-in screen
    await click(host, 'Leave');
    await host.waitForSelector('.signed-in');
    await click(host, 'Sign out');
    await host.waitForSelector('.btn.google');
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); fake.stop(); }
});
