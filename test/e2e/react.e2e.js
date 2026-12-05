// Emoji reactions: hover a word on the table for the +, pick an emoji; it floats up from the word for
// everyone, and shows on the word's play-by-play line and in its history, where it can be added or taken back.
// On a phone, press and hold the word.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, findMove, apiGame, flipOnce, waitText, sleep } from './browser.js';

const pills = (page, scope) => page.$$eval(scope + ' .react-pill', (els) => els.map((e) => e.textContent.trim() + (e.classList.contains('mine') ? '*' : '')));

test('reacting to a word: the + on hover, a burst for everyone, reactions on the play by play and in the history, and a phone', async () => {
  const env = await setup();
  try {
    const { code, tokens } = await apiGame(env, ['Vaibhav', 'Sahana'], { bag: 'half' });
    let m = null;
    for (let i = 0; i < 40 && !m; i++) { await flipOnce(env, code, tokens); m = findMove(await env.state(code, tokens.Vaibhav), { poolOnly: true }); }
    assert.equal((await env.post('claim', { code, token: tokens.Sahana, word: m.word })).status, 200);

    const me = await env.open(code, tokens.Vaibhav);
    const her = await env.open(code, tokens.Sahana);
    await me.waitForSelector('.wordbox');
    await her.waitForSelector('.wordbox');
    await her.evaluate(() => { window.__bursts = 0; new MutationObserver((ms) => { for (const x of ms) for (const n of x.addedNodes) if (n.classList && n.classList.contains('burst')) window.__bursts++; }).observe(document.body, { childList: true }); });
    // the + only shows on hover; the picker has the four
    const opacity = () => me.$eval('.react-add', (e) => getComputedStyle(e).opacity);
    assert.equal(await opacity(), '0');
    await me.hover('.wordbox .word');
    await sleep(250);
    assert.equal(await opacity(), '1');
    await me.click('.react-add');
    await me.waitForSelector('.react-pick');
    assert.deepEqual(await me.$$eval('.react-pick button', (b) => b.map((x) => x.getAttribute('aria-label'))), ['Applause', 'Wow', 'Love', 'Angry']);
    await me.click('.react-pick [aria-label=Applause]');
    await me.waitForFunction(() => !document.querySelector('.react-pick'));
    // nothing under the word on the table; the chat's line for the move has it; the others see it float up
    await waitText(me, '.log li.sys[data-lwid] .rx', /👏1/);
    assert.equal(await me.$('.players .react-pill'), null);
    assert.deepEqual(await pills(me, '.log li.sys[data-lwid]'), ['👏1*']);
    await waitText(her, '.log li.sys[data-lwid] .rx', /👏1/);
    await her.waitForFunction(() => window.__bursts > 0, { timeout: 3000 });
    // on the chat line: tap someone's to add yours, yours to take it back; the + adds another kind
    await her.click('.log li.sys[data-lwid] .react-pill');
    await waitText(me, '.log li.sys[data-lwid] .rx', /👏2/);
    await me.click('.log li.sys[data-lwid] .react-pill');
    await waitText(me, '.log li.sys[data-lwid] .rx', /👏1/);
    assert.equal(await me.$eval('.log li.sys[data-lwid] .react-pill', (e) => e.title), 'Sahana');
    await me.hover('.log li.sys[data-lwid]');
    await me.click('.log li.sys[data-lwid] .react-more');
    await me.click('.log li.sys[data-lwid] .rx-pick[aria-label=Love]');
    await waitText(her, '.log li.sys[data-lwid] .rx', /❤️1/);
    // the word's history, while paused: the step has the same reactions, and can take more
    await me.click('[aria-label=Pause]');
    await me.waitForSelector('.word.can-history');
    await me.click('.wordbox .word');
    await me.waitForSelector('.modal .hist');
    assert.deepEqual(await pills(me, '.hist li'), ['👏1', '❤️1*']);
    await me.hover('.hist li');
    await me.click('.hist li .react-more');
    await me.click('.hist li .rx-pick[aria-label=Wow]');
    await waitText(me, '.hist li .rx', /😮1/);
    await waitText(her, '.log li .rx', /😮1/);
    await me.keyboard.press('Escape');

    // a phone: no + on the table; press and hold the word for the picker
    const phone = await env.open(code, tokens.Sahana, { width: 390, height: 844 });
    await phone.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
    await phone.waitForSelector('.wordbox .word');
    assert.equal(await phone.$eval('.react-add', (e) => getComputedStyle(e).display), 'none');
    await phone.$eval('.wordbox .word', (e) => e.scrollIntoView({ block: 'center' }));
    await sleep(200);
    const box = await (await phone.$('.wordbox .word')).boundingBox();
    await phone.touchscreen.touchStart(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(700);
    await phone.touchscreen.touchEnd();
    await phone.waitForSelector('.react-pick');
    await phone.tap('.react-pick [aria-label=Angry]');
    await waitText(me, '.log li .rx', /😠1/);
    assert.deepEqual(env.errors(), []);
  } finally { await env.stop(); }
});
