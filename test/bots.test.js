// Bot levels: what each can make, how likely it is to notice a word, and how fast it calls it.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../lib/rules.js';
import { simulate } from '../scripts/botsim.js';

const dict = R.loadDict(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'words.json'));
const P = R.BOT_PROFILES;
const move = (word, from) => ({ word, chosen: from ? [{ pid: 'x', w: { id: 'w-' + from, text: from } }] : [] });
const look = (word, from) => { const m = move(word, from); return { m, sh: R.moveShape(m) }; };
const pct = (x) => Math.round(x * 100);
const secs = (sh, p) => Math.round(R.reactionMs(sh, p, 0.5) / 100) / 10; // average (no random variation)

test('a move’s shape: length beyond 3, swaps, letters added', () => {
  assert.deepEqual(look('CAT').sh, { len: 0, swaps: 0, added: 0, oldLen: 0 });
  assert.deepEqual(look('COVERT', 'COVER').sh, { len: 3, swaps: 0, added: 1, oldLen: 5 });
  assert.deepEqual(look('RACING', 'RAIN').sh, { len: 3, swaps: 0, added: 2, oldLen: 4 });
  assert.deepEqual(look('ABOUT', 'AUTO').sh, { len: 2, swaps: 1, added: 1, oldLen: 4 });
  assert.deepEqual(look('CENTRIFUGAL', 'FEATURING').sh, { len: 8, swaps: 4, added: 2, oldLen: 9 });
});

test('what each level can make at all', () => {
  const can = (lv, word, from) => { const { m, sh } = look(word, from); return R.botCanMake(m, sh, P[lv]); };
  // easy: one letter per steal, swaps only stealing short words, 7 letters at most
  assert.ok(can('easy', 'COVERT', 'COVER'));
  assert.ok(!can('easy', 'RACING', 'RAIN'));
  assert.ok(can('easy', 'ABOUT', 'AUTO'));
  assert.ok(!can('easy', 'ORANGES', 'ONAGER'));                         // 2 swaps on a 6-letter word
  assert.ok(can('normal', 'ORANGES', 'ONAGER') === false);              // more than 1 swap past 5 letters
  assert.ok(can('hard', 'ORANGES', 'ONAGER'));
  assert.ok(can('easy', 'CARTONS'));
  assert.ok(!can('easy', 'CARTOONS'));
  // normal: two letters per steal, swaps up to 5-letter words, 9 letters at most
  assert.ok(can('normal', 'RACING', 'RAIN'));
  assert.ok(can('normal', 'ABOUT', 'AUTO'));
  assert.ok(!can('normal', 'CENTRIFUGAL', 'FEATURING'));
  assert.ok(!can('normal', 'RAINCOAT', 'RAIN'));                        // adds 4
  assert.ok(can('normal', 'CARTOONS'));
  assert.ok(!can('normal', 'CARTOONIST'));
  // hard: three letters per steal, any swaps, any length
  assert.ok(can('hard', 'CENTRIFUGAL', 'FEATURING'));
  assert.ok(can('hard', 'CARTOONIST'));
  assert.ok(!can('hard', 'RAINCOAT', 'RAIN'));
});

test('notice chances and delays match the agreed table', () => {
  const row = (word, from) => {
    const { m, sh } = look(word, from);
    return Object.keys(P).map((lv) => (R.botCanMake(m, sh, P[lv]) ? [pct(R.noticeChance(sh, P[lv])), secs(sh, P[lv])] : null));
  };
  assert.deepEqual(row('CAT'), [[12, 4], [15, 2.1], [25, 1.2]]);
  assert.deepEqual(row('COVERT', 'COVER'), [[5, 6.4], [8, 3.3], [20, 2.1]]);
  assert.deepEqual(row('RACING', 'RAIN'), [null, [6, 3.8], [19, 2.4]]);
  assert.deepEqual(row('ABOUT', 'AUTO'), [[3, 7.1], [7, 3.6], [19, 2.1]]);
  assert.deepEqual(row('CENTRIFUGAL', 'FEATURING'), [null, null, [8, 5.1]]);
});

test('harder levels notice more and react faster; longer words are harder for all', () => {
  for (let len = 3; len <= 9; len++) {
    const sh = { len: len - 3, swaps: 0, added: 0, oldLen: 0 };
    const [e, n, h] = ['easy', 'normal', 'hard'].map((lv) => P[lv]);
    assert.ok(R.noticeChance(sh, e) < R.noticeChance(sh, n) && R.noticeChance(sh, n) < R.noticeChance(sh, h), 'chance at ' + len);
    assert.ok(R.reactionMs(sh, e, 0.5) > R.reactionMs(sh, n, 0.5) && R.reactionMs(sh, n, 0.5) > R.reactionMs(sh, h, 0.5), 'delay at ' + len);
    if (len > 3) {
      const shorter = { ...sh, len: len - 4 };
      for (const p of [e, n, h]) {
        assert.ok(R.noticeChance(sh, p) < R.noticeChance(shorter, p));
        assert.ok(R.reactionMs(sh, p, 0.5) > R.reactionMs(shorter, p, 0.5));
      }
    }
  }
  // the ±20% variation
  const sh = look('CAT').sh;
  assert.equal(Math.round(R.reactionMs(sh, P.hard, 0)), 960);
  assert.equal(Math.round(R.reactionMs(sh, P.hard, 0.999999)), 1440);
});

test('one roll per word: a missed word is never called, a noticed one only after its delay', () => {
  const m = { ...move('CAT'), shape: R.moveShape(move('CAT')) };
  // dice: the notice roll, then the delay roll
  const missed = { seen: new Map() };
  assert.equal(R.botStep(missed, [m], P.hard, 0, () => 0.999), null);        // 99.9 ≥ 25%: missed
  assert.equal(R.botStep(missed, [m], P.hard, 60e3, () => 0), null);          // and never looks again
  const seen = { seen: new Map() };
  assert.equal(R.botStep(seen, [m], P.hard, 0, () => 0.1), null);             // 10 < 25%: noticed; delay 1.2 s × 0.84
  assert.equal(R.botStep(seen, [m], P.hard, 1000, () => 0.1), null);
  assert.equal(R.botStep(seen, [m], P.hard, 1010, () => 0.1).move.word, 'CAT');
  // once it can't be made, it's forgotten: if it comes back, that's a new roll
  R.botStep(missed, [], P.hard, 61e3);
  assert.equal(missed.seen.size, 0);
  // it calls the longest word it's ready with
  const long = { ...move('CATS'), shape: R.moveShape(move('CATS')) };
  const both = { seen: new Map() };
  R.botStep(both, [m, long], P.hard, 0, () => 0.1);
  assert.equal(R.botStep(both, [m, long], P.hard, 5000, () => 0.1).move.word, 'CATS');
  // levels' limits: easy never even rolls for an 8-letter word
  const eight = { ...move('CARTOONS'), shape: R.moveShape(move('CARTOONS')) };
  const easy = { seen: new Map() };
  R.botStep(easy, [eight], P.easy, 0, () => 0);
  assert.equal(easy.seen.size, 0);
});

test('in simulated games, hard beats normal beats easy', () => {
  const total = { easy: 0, normal: 0, hard: 0 };
  for (let i = 0; i < 2; i++) for (const s of simulate(dict, ['easy', 'normal', 'hard']).stats) total[s.level] += s.score;
  assert.ok(total.hard > total.normal && total.hard > total.easy, JSON.stringify(total));
  // and on their own, easy bots still play: a game of two easy bots makes some words
  const solo = simulate(dict, ['easy', 'easy']).stats;
  assert.ok(solo[0].claims + solo[1].claims > 2, JSON.stringify(solo));
});

test('after calling a word, a bot rests before it can call another', () => {
  const words = ['CAT', 'DOG'].map((w) => ({ ...move(w), shape: R.moveShape(move(w)) }));
  for (const [lv, rest] of [['easy', 4000], ['normal', 3000], ['hard', 1500]]) {
    assert.equal(P[lv].rest, rest);
    const mem = { seen: new Map() };
    R.botStep(mem, words, P[lv], 0, () => 0);                    // both noticed at the start
    const first = R.botStep(mem, words, P[lv], 10000, () => 0);  // long ready by now
    assert.ok(first);
    R.botRest(mem, P[lv], 10000);
    assert.equal(R.botStep(mem, words, P[lv], 10000 + rest - 1, () => 0), null, lv + ' still resting');
    assert.ok(R.botStep(mem, words, P[lv], 10000 + rest, () => 0), lv + ' rested');
  }
  // resting, it still notices: a word that appears mid-rest keeps its own clock
  const mem = { seen: new Map() };
  R.botRest(mem, P.normal, 0);
  R.botStep(mem, [words[0]], P.normal, 1000, () => 0);
  assert.equal(mem.seen.size, 1);
  assert.equal(mem.seen.values().next().value.at, 1000);
});

test('a bot considers only a few of the words that just became possible; the rest go unnoticed', () => {
  const words = ['CAT', 'DOG', 'EMU', 'GNU', 'YAK', 'OWL', 'ELK', 'APE', 'BEE', 'COW', 'EEL', 'HEN', 'PIG', 'RAM', 'RAT'].map((w) => ({ ...move(w), shape: R.moveShape(move(w)) }));
  for (const [lv, n] of [['easy', 4], ['normal', 7], ['hard', 10]]) {
    assert.equal(P[lv].consider, n);
    const mem = { seen: new Map() };
    R.botStep(mem, words, P[lv], 0, () => 0);                    // dice that always notice
    const noticed = [...mem.seen.values()].filter((s) => s.noticed).length;
    assert.equal(mem.seen.size, 15);                             // all of them are settled (one roll per word)
    assert.equal(noticed, n, lv);                                // but only n were looked at
    R.botStep(mem, words, P[lv], 60e3, () => 0);                 // and the others stay unnoticed
    assert.equal([...mem.seen.values()].filter((s) => s.noticed).length, n);
  }
});
