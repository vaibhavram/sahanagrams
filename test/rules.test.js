import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../lib/rules.js';

const dict = R.loadDict(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'words.json'));
const S = (o = {}) => R.cleanSettings(o);

// a game with a given pool, and players holding given words
function setup(pool, words = {}) {
  const g = R.newGame(S());
  g.pool = pool.split('').map((ch, i) => ({ id: 'p' + i, ch, rot: 0 }));
  let n = 1;
  const players = Object.entries(words).map(([id, ws]) => ({ id, name: id, words: ws.map((text) => ({ id: 'x' + n++, text })) }));
  if (!players.length) players.push({ id: 'a', name: 'a', words: [] });
  return { g, players, wid: (text) => players.flatMap((p) => p.words).find((w) => w.text === text).id };
}
const claim = (s, { g, players }, word, sel = []) => R.resolveClaim(dict, s, g, players, word, sel);

test('bag has the standard 144 tiles, half bag has 79', () => {
  assert.equal(R.bagSize('full'), 144);
  assert.equal(R.bagSize('half'), 79);
  const g = R.newGame(S());
  assert.equal(g.bag.length, 144);
  assert.equal([...g.bag].filter((ch) => ch === 'E').length, 18);
  // tile positions aren't stored: the seed recreates the same layout every time
  assert.deepEqual(R.bagLayout(g.seed, g.total), R.bagLayout(g.seed, g.total));
  assert.equal(R.bagLayout(g.seed, g.total).length, 144);
  R.flip(g);
  assert.deepEqual(g.pool.map((t) => t.id), ['b0']);
  assert.equal(g.bag.length, 143);
  // games saved before this format (tiles as objects) still load, and new tile ids don't clash
  const old = { bag: [{ id: 't5', ch: 'Q', x: 1, y: 2, r: 3 }, { id: 't9', ch: 'Z', x: 1, y: 2, r: 3 }], pool: [{ id: 'b0', ch: 'A', rot: 0 }], over: false, log: [] };
  R.upgradeGame(old);
  assert.equal(old.bag, 'QZ');
  R.flip(old);
  assert.deepEqual(old.pool.map((t) => t.id + t.ch), ['b0A', 'u0Q']);
});

test('a word from the pool scores length - 2 and moves to the claimer, who flips next', () => {
  const st = setup('CATXQ', { a: [], b: [] });
  const res = claim(S(), st, 'cat');
  const out = R.commit(st.g, st.players, 'b', res);
  assert.equal(out.pts, 1);
  assert.deepEqual(st.players[1].words.map((w) => w.text), ['CAT']);
  assert.deepEqual(st.g.pool.map((t) => t.ch).join(''), 'XQ');
  assert.equal(st.g.flipper, 'b');
});

test('minimum length, word list and missing letters', () => {
  assert.throws(() => claim(S(), setup('AT'), 'AT'), /at least 3/);
  assert.throws(() => claim(S({ minLen: 4 }), setup('CAT'), 'CAT'), /at least 4/);
  assert.throws(() => claim(S(), setup('XQZ'), 'XQZ'), /isn’t in the word list/);
  assert.throws(() => claim(S(), setup('CA'), 'CAT'), /missing T/);
});

test('steals take whole words and must add a pool tile', () => {
  const st = setup('R', { a: ['COVE'] });
  const res = claim(S(), st, 'COVER', [st.wid('COVE')]); // COVE → COVER is a genuinely new word
  assert.equal(res.chosen.length, 1);
  R.commit(st.g, st.players, 'a', res);
  assert.deepEqual(st.players[0].words.map((w) => w.text), ['COVER']);

  const st2 = setup('', { a: ['STOP'] });
  assert.throws(() => claim(S(), st2, 'POTS', [st2.wid('STOP')]), /at least one tile/);
  const st3 = setup('S', { a: ['CARTS'] });
  assert.throws(() => claim(S(), st3, 'CASTS', [st3.wid('CARTS')]), /every letter of CARTS/);
});

test('no plurals, tenses or related forms when those settings are on (tapped or not)', () => {
  const cases = [['COVER', 'ED', 'COVERED'], ['SHIRK', 'ING', 'SHIRKING'], ['WORK', 'ER', 'WORKER'], ['KIND', 'LY', 'KINDLY'], ['CAT', 'S', 'CATS']];
  for (const [from, add, to] of cases) {
    const st = setup(add, { a: [from] });
    assert.throws(() => claim(S(), st, to, [st.wid(from)]), /another form of/, `${from} → ${to} tapped`);
    assert.throws(() => claim(S(), st, to), /another form of/, `${from} → ${to} untapped`);
    const off = setup(add, { a: [from] });
    assert.ok(claim(S({ blockInfl: false, blockRelated: false }), off, to, [off.wid(from)]), `${from} → ${to} allowed when rules are off`);
    assert.ok(claim(S({ blockInfl: false, blockRelated: false }), off, to), `${from} → ${to} allowed untapped when rules are off`);
  }
});

test('two words can be stolen together, including your own', () => {
  const st = setup('S', { a: ['TEA'], b: ['POT'] });
  const res = claim(S(), st, 'TEAPOTS', [st.wid('TEA'), st.wid('POT')]);
  R.commit(st.g, st.players, 'a', res);
  assert.deepEqual(st.players.map((p) => p.words.map((w) => w.text)), [['TEAPOTS'], []]);
  const st2 = setup('S', { a: ['TEA'], b: ['POT'] });
  assert.equal(claim(S(), st2, 'TEAPOTS').chosen.length, 2); // found without tapping too
});

test('a word someone just took can’t be stolen', () => {
  const st = setup('R', { a: ['COVE'] });
  const id = st.wid('COVE');
  st.players[0].words = [];
  assert.throws(() => claim(S(), st, 'COVER', [id]), /just took/);
});

test('steals don’t need the word tapped: the server finds it', () => {
  const st = setup('R', { a: ['COVE'] });
  const res = claim(S(), st, 'COVER');
  assert.equal(res.chosen[0].w.text, 'COVE');
  assert.deepEqual(res.rem, { R: 1 });
  // pool letters alone are used before stealing
  const st2 = setup('COVER', { a: ['COVE'] });
  assert.equal(claim(S(), st2, 'COVER').chosen.length, 0);
  // nothing on the table fits: say which letters are missing
  assert.throws(() => claim(S(), setup('CO', { a: ['DOG'] }), 'COVER'), /missing V, E, R/);
});

test('undo puts the latest claim back exactly, only while paused, and only the latest', () => {
  const st = setup('COVEXR', { a: [], b: [] });
  st.g.flipper = 'a';
  R.commit(st.g, st.players, 'a', claim(S(), st, 'COVE'));            // a grabs COVE
  const coveId = st.players[0].words[0].id;
  R.commit(st.g, st.players, 'b', claim(S(), st, 'COVER', [coveId])); // b steals it
  const [steal, grab] = st.g.log;
  assert.throws(() => R.undoClaim(st.g, st.players, steal.id, 'a'), /Pause/);
  st.g.paused = { pid: 'a', name: 'a' };
  assert.throws(() => R.undoClaim(st.g, st.players, grab.id, 'a'), /Only the latest/);
  const poolBeforeUndo = st.g.pool.length;
  R.undoClaim(st.g, st.players, steal.id, 'a');
  assert.deepEqual(st.players.map((p) => p.words.map((w) => w.text)), [['COVE'], []]);
  assert.equal(st.players[0].words[0].id, coveId);                    // the stolen word goes back as it was
  assert.equal(st.g.pool.length, poolBeforeUndo + 1);                 // the R goes back to the middle
  assert.equal(st.g.flipper, 'a');                                     // the turn goes back too
  assert.throws(() => R.undoClaim(st.g, st.players, steal.id, 'a'), /already undone/);
  assert.throws(() => R.undoClaim(st.g, st.players, grab.id, 'a'), /Only the latest/); // no reaching back
  // a grab from the middle undoes cleanly too
  const st2 = setup('CAT', { a: [] });
  const pool2 = st2.g.pool.map((t) => t.id).sort();
  R.commit(st2.g, st2.players, 'a', claim(S(), st2, 'CAT'));
  st2.g.paused = { pid: 'a', name: 'a' };
  R.undoClaim(st2.g, st2.players, st2.g.log[0].id, 'a');
  assert.deepEqual(st2.players[0].words, []);
  assert.deepEqual(st2.g.pool.map((t) => t.id).sort(), pool2);
});

test('nothing can be flipped or claimed while paused', () => {
  const st = setup('CAT', { a: [] });
  st.g.paused = { pid: 'a', name: 'a' };
  assert.throws(() => claim(S(), st, 'CAT'), /paused/);
  assert.throws(() => R.flip(st.g), /paused/);
});

test('word list: spelling variants, homographs and rare plurals parse correctly', () => {
  const full = S(), everyday = S({ wordList: 'everyday' });
  // words SCOWL tags by region/variant, or with definition notes, were once dropped
  for (const w of ['DIE', 'DIES', 'DIED', 'DICE', 'COLOR', 'GRAY', 'GREY', 'OKAY', 'DONUT', 'KETCHUP', 'JUDGMENT', 'FAVOR', 'WAS'])
    assert.ok(R.isWord(dict, everyday, w), w);
  // British spellings and rare plurals: full list only
  for (const w of ['COLOUR', 'ABANDONMENTS', 'IRES']) { assert.ok(R.isWord(dict, full, w), w); assert.ok(!R.isWord(dict, everyday, w), w); }
  // possessives and glued-together variants were once turned into "words"
  for (const w of ['CHILDS', 'CHILDRENS', 'PAIRSPAIR', 'BEGOTBEGAT', 'AUTHORITYS']) assert.ok(!R.isWord(dict, full, w), w);
  // Roman numerals aren't words; real words made of the same letters still are
  for (const w of ['XXIII', 'XIV', 'VIII', 'LXIV', 'XXX', 'III', 'CLXVII']) assert.ok(!R.isWord(dict, full, w), w);
  for (const w of ['MIX', 'MIXED', 'MMM', 'CIVIL', 'VIVID', 'MILD', 'MIMIC', 'DID']) assert.ok(R.isWord(dict, full, w), w);
  assert.ok(R.related(dict, full, 'DIE', 'DIED'));
  assert.ok(!R.related(dict, full, 'COME', 'INCOME'));
});

test('everyday list rejects obscure words', () => {
  assert.ok(claim(S(), setup('AALII'), 'AALII'));
  assert.throws(() => claim(S({ wordList: 'everyday' }), setup('AALII'), 'AALII'), /everyday/);
});

test('the game ends when the bag is empty and nothing can be made', () => {
  const st = setup('QXZ', { a: [] });
  st.g.bag = '';
  R.endCheck(dict, S(), st.g, st.players);
  assert.equal(st.g.over, true);
  const st2 = setup('CAT', { a: [] });
  st2.g.bag = '';
  R.endCheck(dict, S(), st2.g, st2.players);
  assert.equal(st2.g.over, false);
});

test('the biggest swing counts what the stealer gains plus what the victim loses, and undo restores it', () => {
  const st = setup('OXIE', { a: ['DID'], b: [] });
  R.commit(st.g, st.players, 'b', claim(S(), st, 'DIOXIDE'));      // b steals DID (+1) to make DIOXIDE (+5)
  assert.equal(st.g.bigSwing.swing, 6);
  assert.deepEqual(st.g.bigSwing.from.map((f) => f.text), ['DID']);
  assert.equal(R.swing('a', 4, [{ pid: 'a', text: 'COVE' }]), 2);   // growing your own word only counts the gain
  const st2 = setup('R', { a: ['COVE'] });
  R.commit(st2.g, st2.players, 'a', claim(S(), st2, 'COVER'));
  assert.equal(st2.g.bigSwing.swing, 1);
  st2.g.paused = { pid: 'a', name: 'a' };
  R.undoClaim(st2.g, st2.players, st2.g.log[0].id, 'a');
  assert.equal(st2.g.bigSwing, null);                                // undoing it takes the award away
  // grabs from the middle never count as a swing
  const st3 = setup('CAT', { a: [] });
  R.commit(st3.g, st3.players, 'a', claim(S(), st3, 'CAT'));
  assert.equal(st3.g.bigSwing, undefined);
});

test('the biggest missed word is the longest word that could have been made but never was', () => {
  const st = setup('ENTRACS', { a: [] });
  R.noteChances(dict, S(), st.g, st.players);
  const first = R.missedWord(st.g);
  assert.equal(first.word.length, 7);                                // e.g. CANTERS / NECTARS / TRANCES
  R.commit(st.g, st.players, 'a', claim(S(), st, first.word));
  const next = R.missedWord(st.g);
  assert.notEqual(next.word, first.word);                            // made words don't count as missed
  st.g.paused = { pid: 'a', name: 'a' };
  R.undoClaim(st.g, st.players, st.g.log[0].id, 'a');
  assert.equal(R.missedWord(st.g).word, first.word);                 // an undone word was never really made
  // steals count too, and say which table word they'd have used
  const st2 = setup('R', { a: ['COVE'] });
  R.noteChances(dict, S(), st2.g, st2.players);
  assert.deepEqual(R.missedWord(st2.g), { word: 'COVER', mid: 'R', from: ['COVE'] });
});
