// How to play: the link at the bottom of the home screen and the "?" in the game header open the same
// five cards; Next/Back and the arrow keys step through them, and while they're open in a game,
// Space and typing don't reach the game (it keeps going, unpaused).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, click, text, apiGame, sleep } from './browser.js';

const heading = (page) => page.$eval('.howto h3', (e) => e.textContent.trim());
const shot = async (page, name) => { if (process.env.MEASURE) await page.screenshot({ path: process.env.MEASURE + '/howto-' + name + '.png' }); };

test('how to play opens from the home screen and steps through every card', async () => {
  const env = await setup();
  try {
    const page = await env.person();
    await page.goto(env.base + '/');
    await click(page, 'How to play');
    await page.waitForSelector('.howto');
    assert.equal(await heading(page), 'Take turns flipping tiles into the middle.');
    await sleep(2500);
    await shot(page, '1');
    // the flip animation moves tiles from the bag into the middle and turns them face up
    assert.ok((await page.$$eval('.demo-t:not(.down)', (els) => els.length)) >= 1, 'some tiles flipped');

    await click(page, 'Next');
    assert.equal(await heading(page), 'See a word? Type it out!');
    await sleep(3200);
    await shot(page, '2');
    await click(page, 'Next');
    assert.match(await heading(page), /whole word plus tiles from the middle/);
    await sleep(4500);
    await shot(page, '3');
    await page.keyboard.press('ArrowRight');
    assert.match(await heading(page), /not just add an ending/);
    assert.deepEqual((await text(page, '.verdict')), ['✗ just a plural', '✗ just a tense', '✓ a new word']);
    await shot(page, '4');
    await page.keyboard.press('ArrowLeft');
    assert.match(await heading(page), /whole word plus tiles/);
    await click(page, 'Next');
    await click(page, 'Next');
    assert.equal(await heading(page), 'Each word scores its length minus 2.');
    assert.deepEqual(await text(page, '.pts'), ['1 point', '2 points', '3 points']);
    await shot(page, '5');
    await click(page, 'Let’s play');
    assert.equal(await page.$('.howto'), null);

    // on a phone it fits without scrolling sideways
    await page.setViewport({ width: 390, height: 844 });
    await click(page, 'How to play');
    await sleep(2500);
    await shot(page, 'phone');
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(wide <= 0, 'scrolls sideways by ' + wide + 'px');
    await page.keyboard.press('Escape');
    assert.equal(await page.$('.howto'), null);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});

test('the ? in the game opens how to play without pausing, and keys stay out of the game', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana']);
    const page = await env.open(code, tokens.Vaibhav);
    await page.waitForSelector('.game');
    await click(page, '?');
    await page.waitForSelector('.howto');
    assert.deepEqual(await text(page, '.howto-live'), ['The game keeps going.']);
    await page.keyboard.press('Space');
    await page.keyboard.type('cat');
    await sleep(300);
    const s = await env.state(code, tokens.Vaibhav);
    assert.ok(!s.game.paused, 'Space with the cards open must not pause');
    assert.equal(await page.$eval('#word-input', (e) => e.value), '');
    await shot(page, 'game');
    await page.click('.howto .chip-x');
    assert.equal(await page.$('.howto'), null);
    // closed, Space pauses again as usual
    await page.keyboard.press('Space');
    await sleep(300);
    assert.ok((await env.state(code, tokens.Vaibhav)).game.paused);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
