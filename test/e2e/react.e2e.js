// Emoji reactions: hover a word for the +, pick an emoji; tap a reaction to add or take back yours;
// everyone sees them; it works while paused; on a phone, press and hold the word.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, findMove, apiGame, flipOnce, text, waitText, sleep } from './browser.js';

const pills = (page) => page.$$eval('.react-pill', (els) => els.map((e) => e.textContent.trim() + (e.classList.contains('mine') ? '*' : '')));

test('reacting to a word: the + on hover, the picker, pills everyone sees, and press-and-hold on a phone', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana'], { bag: 'half' });
    let m = null;
    for (let i = 0; i < 40 && !m; i++) { await flipOnce(env, code, tokens); m = findMove(await env.state(code, tokens.Vaibhav), { poolOnly: true }); }
    assert.equal((await env.post('claim', { code, token: tokens.Sahana, word: m.word })).status, 200);

    const me = await env.open(code, tokens.Vaibhav);
    const her = await env.open(code, tokens.Sahana);
    await me.waitForSelector('.wordbox');
    // the + only shows on hover
    const opacity = () => me.$eval('.react-add', (e) => getComputedStyle(e).opacity);
    assert.equal(await opacity(), '0');
    await me.hover('.wordbox .word');
    await sleep(250);
    assert.equal(await opacity(), '1');
    // the picker: three emoji; picking one closes it and adds a pill for everyone; the word isn't selected for a steal
    await me.click('.react-add');
    await me.waitForSelector('.react-pick');
    assert.deepEqual(await me.$$eval('.react-pick button', (b) => b.map((x) => x.getAttribute('aria-label'))), ['Applause', 'Wow', 'Love', 'Angry']);
    await me.click('.react-pick [aria-label=Applause]');
    await me.waitForFunction(() => !document.querySelector('.react-pick'));
    await waitText(me, '.react-pill', /👏1/);
    assert.deepEqual(await pills(me), ['👏1*']);
    assert.equal(await me.$('.word.on'), null, 'reacting doesn’t select the word');
    await waitText(her, '.react-pill', /👏1/);
    assert.deepEqual(await pills(her), ['👏1']);
    // tapping someone's reaction adds yours; tapping yours takes it back
    await her.click('.react-pill');
    await waitText(me, '.react-pill', /👏2/);
    await me.click('.react-pill');
    await waitText(me, '.react-pill', /👏1/);
    assert.deepEqual(await pills(me), ['👏1']);
    assert.equal(await me.$eval('.react-pill', (e) => e.title), 'Sahana');
    // Esc and a click elsewhere close the picker
    await me.hover('.wordbox .word');
    await me.click('.react-add');
    await me.waitForSelector('.react-pick');
    await me.keyboard.press('Escape');
    await me.waitForFunction(() => !document.querySelector('.react-pick'));
    await me.hover('.wordbox .word');
    await me.click('.react-add');
    await me.waitForSelector('.react-pick');
    await me.mouse.click(5, 300);
    await me.waitForFunction(() => !document.querySelector('.react-pick'));
    // while paused too
    await me.click('[aria-label=Pause]');
    await me.waitForSelector('.word.can-history');
    await me.hover('.wordbox .word');
    await me.click('.react-add');
    await me.click('.react-pick [aria-label=Love]');
    await waitText(her, '.react-pills, .reacts', /❤️1/);
    assert.equal(await me.$('.modal'), null, 'the + doesn’t open the word’s history');
    await me.click('[aria-label=Resume]').catch(() => {});

    // a phone: no +; press and hold the word for the picker, and the word isn't selected
    const phone = await env.open(code, tokens.Sahana, { width: 390, height: 844 });
    await phone.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
    await phone.waitForSelector('.wordbox .word');
    assert.equal(await phone.$eval('.react-add', (e) => getComputedStyle(e).display), 'none');
    const box = await (await phone.$('.wordbox .word')).boundingBox();
    await phone.touchscreen.touchStart(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(700);
    await phone.touchscreen.touchEnd();
    await phone.waitForSelector('.react-pick');
    await sleep(200);
    assert.equal(await phone.$('.word.on'), null, 'holding doesn’t select the word');
    await phone.tap('.react-pick [aria-label=Wow]');
    await waitText(me, '.reacts', /😮1/);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
