// ELO maths (lib/elo.js) and the bot skill dial's ratings.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../lib/elo.js';
import * as R from '../lib/rules.js';

test('expected results, head-to-heads from final scores, and updates that add up to zero', () => {
  assert.equal(E.expected(1200, 1200), 0.5);
  assert.ok(Math.abs(E.expected(1600, 1200) - 10 / 11) < 1e-9); // 400 points: about 10 to 1
  assert.deepEqual(E.pairs([10, 4, 10]), [[0, 1, 1], [0, 2, 0.5], [1, 2, 0]]);
  const after = E.update([1200, 1200, 1200], [10, 4, 7]);
  assert.ok(after[0] > 1200 && after[1] < 1200);
  assert.ok(Math.abs(after.reduce((a, b) => a + b) - 3600) < 1e-9);
  // K is split across opponents: winning a 2-player game moves you as much as beating everyone in a 3-player one
  assert.ok(Math.abs((E.update([1200, 1200], [5, 1])[0] - 1200) - (E.update([1200, 1200, 1200], [5, 1, 1])[0] - 1200)) < 1e-9);
});

test('fitting ratings recovers the true gaps from many games, and smoothing keeps them rising', () => {
  const truth = { a: 1000, b: 1200, c: 1500 };
  const results = [];
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 6000; i++) {
    const [x, y] = [['a', 'b'], ['b', 'c'], ['a', 'c']][i % 3];
    results.push([x, y, rand() < E.expected(truth[x], truth[y]) ? 1 : 0]);
  }
  const r = E.fit(results, { order: ['a', 'b', 'c'], anchor: ['b', 1200], prior: 0 });
  assert.equal(Math.round(r.b), 1200);
  assert.ok(Math.abs(r.a - 1000) < 40 && Math.abs(r.c - 1500) < 40, JSON.stringify(r));
  assert.deepEqual(E.monotone([1, 3, 2, 4]), [1, 2.5, 2.5, 4]);
});

test('the skill dial: easy, normal and hard are points on it; settings move smoothly between them', () => {
  for (const [lv, sk] of Object.entries(R.BOT_LEVELS)) assert.deepEqual(R.botProfile(sk), R.botProfile(lv));
  assert.equal(R.botProfile('easy').notice.base, 0.13);
  assert.equal(R.botProfile('normal').delay.base, 2100); // Normal unchanged by the 2026-12-03 re-anchoring
  assert.equal(R.botProfile('hard').rest, 1890);
  // stronger skill: notices more, reacts faster, rests less, never a smaller limit
  let prev = null;
  for (let s = 0; s <= 1.0001; s += 0.05) {
    const p = R.botProfile(s);
    if (prev) {
      assert.ok(p.notice.base >= prev.notice.base && p.delay.base <= prev.delay.base && p.rest <= prev.rest, String(s));
      assert.ok(p.maxLen >= prev.maxLen && p.consider >= prev.consider, String(s));
    }
    prev = p;
  }
  assert.deepEqual(R.botProfile(-1), R.botProfile(0));
  assert.deepEqual(R.botProfile(5), R.botProfile(1));
});

test('a crowded middle makes words harder to notice and slower to call', () => {
  const p = R.botProfile('normal');
  const sh = (pool) => ({ len: 1, swaps: 0, added: 0, oldLen: 0, pool });
  assert.equal(R.noticeChance(sh(6), p), R.noticeChance(sh(0), p)); // up to 6 tiles: no effect
  assert.ok(R.noticeChance(sh(14), p) < R.noticeChance(sh(6), p));
  assert.ok(R.reactionMs(sh(14), p, 0.5) > R.reactionMs(sh(6), p, 0.5));
});

test('ratings for the dial: rising with skill, normal at 1200, and a skill for any rating', () => {
  assert.equal(R.botElo('normal'), 1200);
  assert.ok(R.botElo('easy') < R.botElo('normal') && R.botElo('normal') < R.botElo('hard'));
  for (let s = 0.05; s <= 1; s += 0.05) assert.ok(R.botElo(s) >= R.botElo(s - 0.05), String(s));
  for (const lv of ['easy', 'normal', 'hard']) assert.ok(Math.abs(R.skillForElo(R.botElo(lv)) - R.BOT_LEVELS[lv]) < 0.02, lv);
  // matchmaking keeps to 400–2400: past either end, the nearest end
  assert.equal(R.skillForElo(-1e6), R.skillForElo(400));
  assert.equal(R.skillForElo(1e6), R.skillForElo(2400));
  assert.ok(Math.abs(R.botElo(R.skillForElo(400)) - 400) <= 2 && Math.abs(R.botElo(R.skillForElo(2400)) - 2400) <= 2);
});
