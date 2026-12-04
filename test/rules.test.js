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
const claim = (s, { g, players }, word, sel = [], opts) => R.resolveClaim(dict, s, g, players, word, sel, opts);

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
  assert.equal(S({ minLen: 5, wordList: 'full', blockInfl: false, endAfter: 30 }).minLen, 3); // fixed rules: old settings are ignored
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

test('no plurals, tenses or related forms (tapped or not); the error carries the claim so it can be logged and accepted', () => {
  const cases = [['COVER', 'ED', 'COVERED'], ['SHIRK', 'ING', 'SHIRKING'], ['WORK', 'ER', 'WORKER'], ['KIND', 'LY', 'KINDLY'], ['CAT', 'S', 'CATS']];
  for (const [from, add, to] of cases) {
    const st = setup(add, { a: [from] });
    assert.throws(() => claim(S(), st, to, [st.wid(from)]), /another form of/, `${from} → ${to} tapped`);
    let err;
    try { claim(S(), st, to); } catch (e) { err = e; }
    assert.ok(err && err.form, `${from} → ${to} untapped`);
    assert.equal(err.note, 'just another form of ' + from);
    assert.deepEqual([err.claim.word, err.claim.chosen.map((c) => c.w.text)], [to, [from]]);
    // accepted in this game: that steal counts for the rest of the game
    st.g.allowedPairs = [R.pairKey([from], to)];
    assert.ok(claim(S(), st, to), `${from} → ${to} once accepted`);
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
  // the claimer's own word is left alone if the middle has the letters (keeps their points)...
  const st2 = setup('COVER', { a: ['COVE'] });
  assert.equal(claim(S(), st2, 'COVER', [], { pid: 'a' }).chosen.length, 0);
  // ...and someone else's is taken even then: the best move for the claimer
  assert.equal(claim(S(), st2, 'COVER', [], { pid: 'b' }).chosen[0].w.text, 'COVE');
  // nothing on the table fits: say which letters are missing
  assert.throws(() => claim(S(), setup('CO', { a: ['DOG'] }), 'COVER'), /missing V, E, R/);
});

test('undo puts a claim back exactly, only while paused, and only while its word is untouched', () => {
  const st = setup('COVEXR', { a: [], b: [] });
  st.g.flipper = 'a';
  R.commit(st.g, st.players, 'a', claim(S(), st, 'COVE'));            // a grabs COVE
  const coveId = st.players[0].words[0].id;
  R.commit(st.g, st.players, 'b', claim(S(), st, 'COVER', [coveId])); // b steals it
  const [steal, grab] = st.g.log;
  assert.throws(() => R.undoClaim(st.g, st.players, steal.id, 'a'), /Pause/);
  st.g.paused = { pid: 'a', name: 'a' };
  assert.throws(() => R.undoClaim(st.g, st.players, grab.id, 'a'), /stolen since/); // COVER was built on it
  const poolBeforeUndo = st.g.pool.length;
  R.undoClaim(st.g, st.players, steal.id, 'a');
  assert.deepEqual(st.players.map((p) => p.words.map((w) => w.text)), [['COVE'], []]);
  assert.equal(st.players[0].words[0].id, coveId);                    // the stolen word goes back as it was
  assert.equal(st.g.pool.length, poolBeforeUndo + 1);                 // the R goes back to the middle
  assert.equal(st.g.flipper, 'a');                                     // the turn goes back too
  assert.throws(() => R.undoClaim(st.g, st.players, steal.id, 'a'), /already undone/);
  assert.ok(R.canUndo(st.g, st.players, grab));                       // COVE is back as it was, so it can go too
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

test('word list: one list, the everyday one; spelling variants, homographs and rare plurals parse correctly', () => {
  const s = S();
  // words SCOWL tags by region/variant, or with definition notes, were once dropped
  for (const w of ['DIE', 'DIES', 'DIED', 'DICE', 'COLOR', 'GRAY', 'GREY', 'OKAY', 'DONUT', 'KETCHUP', 'JUDGMENT', 'FAVOR', 'WAS', 'MIX', 'MIXED', 'CIVIL', 'VIVID', 'MILD', 'MIMIC', 'DID'])
    assert.ok(R.isWord(dict, s, w), w);
  // British spellings, rare plurals, obscure words and ones taken out by hand aren't words any more
  for (const w of ['COLOUR', 'ABANDONMENTS', 'IRES', 'AALII', 'QOPH', 'DADO', 'NTH', 'PSST', 'PWN']) assert.ok(!R.isWord(dict, s, w), w);
  // possessives, glued-together variants and Roman numerals were never words
  for (const w of ['CHILDS', 'CHILDRENS', 'PAIRSPAIR', 'AUTHORITYS', 'XXIII', 'XIV', 'VIII', 'LXIV']) assert.ok(!R.isWord(dict, s, w), w);
  assert.ok(R.related(dict, s, 'DIE', 'DIED'));
  assert.ok(!R.related(dict, s, 'COME', 'INCOME'));
  assert.throws(() => claim(s, setup('AALII'), 'AALII'), /isn’t in the word list/);
});

test('changes made by hand: words added and removed, steals allowed and blocked', () => {
  const L = dict.overrides;
  try {
    // ZEN added: it counts; CAT removed: it doesn't, and bots and the end check skip it
    L.add.add('ZEN'); L.remove.add('CAT');
    assert.ok(claim(S(), setup('ZEN'), 'ZEN'));
    assert.throws(() => claim(S(), setup('CAT'), 'CAT'), /isn’t in the word list/);
    { const st = setup('CAT'); assert.ok(!R.scan(dict, S(), st.g, st.players, { limit: 50 }).some((m) => m.word === 'CAT')); }
    // a steal allowed: RAIN → RAINS counts although it's a plural; a word the list lacks counts through an allowed steal
    L.allowPair.add('RAIN>RAINS'); L.allowPair.add('COVE>COVEZ');
    assert.ok(claim(S(), setup('S', { b: ['RAIN'] }), 'RAINS'));
    assert.deepEqual(claim(S(), setup('Z', { b: ['COVE'] }), 'COVEZ').chosen.map((c) => c.w.text), ['COVE']);
    assert.throws(() => claim(S(), setup('COVEZ'), 'COVEZ'), /isn’t in the word list/); // not from the middle
    // a steal blocked: COVE → COVER doesn't count any more, but COVER from the middle still does
    L.blockPair.add('COVE>COVER');
    let err;
    try { claim(S(), setup('R', { b: ['COVE'] }), 'COVER'); } catch (e) { err = e; }
    assert.ok(err && err.form && /isn’t allowed as a steal/.test(err.message), err && err.message);
    assert.ok(claim(S(), setup('COVER'), 'COVER'));
  } finally { for (const k of Object.keys(L)) L[k].clear(); }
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
  assert.equal(st3.g.bigSwing, null);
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

test('with bots, the missed words and the end check reuse the bots’ search of the board (perf audit, 2026-12-04)', () => {
  for (const [pool, words] of [['ENTRACSOLI', { a: ['COVE'], b: ['RAIN'] }], ['QZX', { a: [] }], ['R', { a: ['COVE'] }]]) {
    const own = setup(pool, words), shared = setup(pool, words);
    R.noteChances(dict, S(), own.g, own.players);
    const moves = R.botMoves(dict, S(), shared.g, shared.players);
    assert.ok(moves.complete, pool);
    R.noteChances(dict, S(), shared.g, shared.players, moves);
    const lens = (g) => (g.chances || []).map((c) => c.word.length);
    assert.deepEqual(lens(shared.g), lens(own.g), pool); // the same longest words (ties may differ in order)
    assert.deepEqual(new Set(shared.g.chances.map((c) => c.word)).size, shared.g.chances.length);
    // the end check: no moves and an empty bag ends it, any move keeps it going
    for (const st of [own, shared]) st.g.bag = '';
    R.endCheck(dict, S(), shared.g, shared.players, moves);
    R.endCheck(dict, S(), own.g, own.players);
    assert.equal(!!shared.g.over, !!own.g.over, pool);
    assert.equal(!!own.g.over, moves.length === 0, pool);
  }
});

test('an older word can be undone if nothing since used it; the turn only moves back if nothing happened since', () => {
  const st = setup('CATDOGX', { a: [], b: [] });
  st.g.flipper = 'a';
  R.commit(st.g, st.players, 'a', claim(S(), st, 'CAT'));
  R.commit(st.g, st.players, 'b', claim(S(), st, 'DOG'));
  st.g.paused = { pid: 'a', name: 'a' };
  const cat = st.g.log[1];
  assert.ok(R.canUndo(st.g, st.players, cat));
  R.undoClaim(st.g, st.players, cat.id, 'b');
  assert.deepEqual(st.players.map((p) => p.words.map((w) => w.text)), [[], ['DOG']]);
  assert.equal(st.g.pool.map((t) => t.ch).sort().join(''), 'ACTX');
  assert.equal(st.g.flipper, 'b');                                     // DOG came after, so b still flips
});

test('a word the list turned down can be accepted while its letters are still free', () => {
  const st = setup('ZORPX', { a: [], b: [] });
  st.g.flipper = 'b';
  assert.throws(() => claim(S(), st, 'ZORP'), (e) => e.notWord);
  R.noteRejected(st.g, 'a', 'a', claim(S(), st, 'ZORP', [], { anyWord: true }));
  R.noteRejected(st.g, 'a', 'a', claim(S(), st, 'ZORP', [], { anyWord: true })); // said twice: one entry
  assert.equal(st.g.log.length, 1);
  const rej = st.g.log[0];
  assert.equal(rej.t, 'rejected');
  assert.throws(() => R.acceptWord(st.g, st.players, rej.id, 'b'), /Pause/);
  st.g.paused = { pid: 'b', name: 'b' };
  assert.ok(R.canAccept(st.g, st.players, rej));
  R.acceptWord(st.g, st.players, rej.id, 'b');
  assert.deepEqual(st.players[0].words.map((w) => w.text), ['ZORP']);
  assert.equal(st.g.pool.map((t) => t.ch).join(''), 'X');
  assert.equal(st.g.log.length, 1);
  assert.equal(st.g.log[0].t, 'claim');
  assert.deepEqual(st.g.log[0].accepted, { name: 'b' });
  assert.equal(st.g.flipper, 'a');                                     // nothing flipped since: a flips next, as usual
  // it counts as a word for the rest of the game: steal it into ZORPX? no such word, but ZORP itself is fine now
  st.g.paused = null;
  const st2 = { g: st.g, players: st.players };
  st.g.pool.push({ id: 'q', ch: 'Z' }, { id: 'q2', ch: 'O' }, { id: 'q3', ch: 'R' }, { id: 'q4', ch: 'P' });
  assert.equal(claim(S(), st2, 'ZORP').word, 'ZORP');
  // undoing the accepted word takes it off the list again
  st.g.paused = { pid: 'b', name: 'b' };
  R.undoClaim(st.g, st.players, st.g.log[0].id, 'b');
  st.g.paused = null;
  assert.throws(() => claim(S(), st2, 'ZORP'), (e) => e.notWord);
});

test('a turned-down word can’t be accepted once its letters or its stolen word are used', () => {
  const st = setup('ZORPCMAMA', { a: [], b: ['DOG'] });
  R.noteRejected(st.g, 'a', 'a', claim(S(), st, 'ZORP', [], { anyWord: true }));
  R.noteRejected(st.g, 'a', 'a', claim(S(), st, 'DOGZ', [st.wid('DOG')], { anyWord: true }));
  const [dogz, zorp] = st.g.log;
  R.commit(st.g, st.players, 'b', claim(S(), st, 'ROAM'));           // takes ZORP's R and O
  R.commit(st.g, st.players, 'b', claim(S(), st, 'DOGMA', [st.wid('DOG')])); // DOG is gone
  st.g.paused = { pid: 'a', name: 'a' };
  assert.ok(!R.canAccept(st.g, st.players, zorp));
  assert.ok(!R.canAccept(st.g, st.players, dogz));
  assert.throws(() => R.acceptWord(st.g, st.players, zorp.id, 'a'), /used since/);
});

test('an undone word stops counting for the rest of the game, until someone accepts it again', () => {
  const st = setup('CATCAT', { a: [], b: [] });
  R.commit(st.g, st.players, 'a', claim(S(), st, 'CAT'));
  st.g.paused = { pid: 'b', name: 'b' };
  R.undoClaim(st.g, st.players, st.g.log[0].id, 'b');
  st.g.paused = null;
  // CAT is in the word list, but not in this game any more: not claimable, and bots won't find it
  assert.throws(() => claim(S(), st, 'CAT'), (e) => e.notWord && /undone earlier in this game/.test(e.message));
  assert.ok(!R.scan(dict, S(), st.g, st.players, { limit: 50 }).some((m) => m.word === 'CAT'));
  assert.ok(R.scan(dict, S(), st.g, st.players, { limit: 50 }).some((m) => m.word === 'ACT')); // other words still count
  // said again, it's logged as turned down (because it was undone), and accepting it brings it back
  R.noteRejected(st.g, 'b', 'b', claim(S(), st, 'CAT', [], { anyWord: true }));
  assert.equal(st.g.log[0].wasUndone, true);
  st.g.paused = { pid: 'a', name: 'a' };
  R.acceptWord(st.g, st.players, st.g.log[0].id, 'a');
  st.g.paused = null;
  assert.deepEqual(st.players[1].words.map((w) => w.text), ['CAT']);
  assert.equal(claim(S(), st, 'CAT').word, 'CAT');                    // the other C, A, T: CAT counts again
  assert.ok(R.gameWord(dict, S(), st.g, 'CAT'));
});

test('each word remembers how it was made, through every steal', () => {
  const st = setup('CATRSE', { a: [], b: [] });
  R.commit(st.g, st.players, 'a', claim(S(), st, 'CAT'));                         // a: CAT from the middle
  const cat = st.players[0].words[0].id;
  R.commit(st.g, st.players, 'b', claim(S(), st, 'CART', [cat]));                 // b steals it: + R
  const cart = st.players[1].words[0].id;
  R.commit(st.g, st.players, 'b', claim(S(), st, 'CRATES', [cart]));              // b extends their own: + E S
  const crates = st.players[1].words[0];
  const o = st.g.origins;
  assert.deepEqual(o[cat], { word: 'CAT', pid: 'a', name: 'a', mid: 'CAT', from: [] });
  assert.deepEqual(o[cart].from, [{ wid: cat, text: 'CAT', pid: 'a', name: 'a' }]);
  assert.equal(o[cart].mid, 'R');
  assert.equal(o[crates.id].mid, 'ES');
  assert.deepEqual(o[crates.id].from.map((f) => [f.text, f.pid]), [['CART', 'b']]);
  // undo doesn't lose it: CART is back, with its history intact
  st.g.paused = { pid: 'a', name: 'a' };
  R.undoClaim(st.g, st.players, st.g.log[0].id, 'a');
  assert.equal(st.players[1].words[0].id, cart);
  assert.equal(o[cart].word, 'CART');
});

test('with several ways to make a word, the claimer gets the best one, in Vaibhav’s order', () => {
  const ways = (st, word, opts = {}) => claim(S(), st, word, [], { pid: 'a', ...opts }).chosen.map((c) => c.pid + ':' + c.w.text);
  // 1. don't use up your own word: GRAIN from the middle (+3), not your RAIN + G (+1)...
  assert.deepEqual(ways(setup('GRAIN', { a: ['RAIN'] }), 'GRAIN'), []);
  // ...even when that means taking someone else's instead
  assert.deepEqual(ways(setup('G', { a: ['RAIN'], b: ['RAIN'] }), 'GRAIN'), ['b:RAIN']);
  // your own word is still used when it's the only way
  assert.deepEqual(ways(setup('G', { a: ['RAIN'] }), 'GRAIN'), ['a:RAIN']);
  // 2. take the most points from others: a steal beats the middle...
  assert.deepEqual(ways(setup('GRAIN', { b: ['RAIN'] }), 'GRAIN'), ['b:RAIN']);
  // ...and a bigger word beats a smaller one, even from someone further behind
  assert.deepEqual(ways(setup('HRH', { b: ['EAT', 'ELEPHANT'], c: ['HEART'] }), 'HEARTH'), ['c:HEART']);
  // 3. same points either way: take from the leader, wherever they sit
  for (const order of [['b', 'c'], ['c', 'b']]) {
    const hold = { b: ['OOZE', 'CAT'], c: ['OOZE'] };
    const st = setup('SN', Object.fromEntries(order.map((id) => [id, hold[id]])));
    for (let i = 0; i < 20; i++) assert.deepEqual(ways(st, 'SNOOZE'), ['b:OOZE']);
  }
  // 4. level scores: at random, and both come up
  const st = setup('SN', { b: ['OOZE'], c: ['OOZE'] });
  assert.deepEqual(ways(st, 'SNOOZE', { rand: () => 0.9 }), ['b:OOZE']);
  assert.deepEqual(ways(st, 'SNOOZE', { rand: () => 0.1 }), ['c:OOZE']);
  const seen = new Set();
  for (let i = 0; i < 60; i++) seen.add(ways(st, 'SNOOZE')[0]);
  assert.deepEqual([...seen].sort(), ['b:OOZE', 'c:OOZE']);
  // tapping words still forces that steal
  const st3 = setup('GRAIN', { a: ['RAIN'], b: ['RAIN'] });
  assert.equal(claim(S(), st3, 'GRAIN', [st3.players[0].words[0].id], { pid: 'a' }).chosen[0].pid, 'a');
});

test('alternate spellings are blocked like related forms: CHIMERA → CHIMAERA, HONOR → HONOUR', () => {
  for (const [from, add, to] of [['CHIMERA', 'A', 'CHIMAERA'], ['HONOR', 'U', 'HONOUR'], ['COLOR', 'U', 'COLOUR'], ['JUDGMENT', 'E', 'JUDGEMENT'], ['HONORS', 'U', 'HONOURS']]) {
    const st = setup(add, { a: [from] });
    // (British spellings like HONOUR aren't on the everyday list at all, so those are turned down as not words)
    assert.throws(() => claim(S(), st, to), /another form of|isn’t in the word list/, `${from} → ${to}`);
  }
  let err;
  try { claim(S(), setup('A', { a: ['CHIMERA'] }), 'CHIMAERA'); } catch (e) { err = e; }
  assert.ok(err && err.form, 'CHIMAERA is a word, so it’s the steal rule that stops it');
  // a genuinely different word still counts
  assert.ok(claim(S(), setup('R', { a: ['COVE'] }), 'COVER'));
});

test('a turned-down guess can be accepted only while it could really be played: not after someone takes its letters, again once that’s undone', () => {
  const st = setup('ZORP', { a: [], b: [] });
  R.noteRejected(st.g, 'a', 'a', claim(S(), st, 'ZORP', [], { anyWord: true }));
  const zorp = st.g.log[0];
  st.g.paused = { pid: 'a', name: 'a' };
  assert.ok(R.canAccept(st.g, st.players, zorp));
  st.g.paused = null;
  R.commit(st.g, st.players, 'b', claim(S(), st, 'PRO'));   // b beats them to the letters
  st.g.paused = { pid: 'a', name: 'a' };
  assert.ok(!R.canAccept(st.g, st.players, zorp));
  R.undoClaim(st.g, st.players, st.g.log[0].id, 'a');       // b's word is undone: the letters are back
  assert.ok(R.canAccept(st.g, st.players, zorp));
  R.acceptWord(st.g, st.players, zorp.id, 'b');
  assert.deepEqual(st.players[0].words.map((w) => w.text), ['ZORP']);
});

test('a steal turned down as just another form can be logged and accepted, and then counts for the rest of the game', () => {
  const st = setup('SS', { a: [], b: ['RAIN', 'CAT'] });
  let err;
  try { claim(S(), st, 'RAINS'); } catch (e) { err = e; }
  R.noteRejected(st.g, 'a', 'a', err.claim, 'form', err.note);
  const rej = st.g.log[0];
  assert.deepEqual([rej.why, rej.note], ['form', 'just another form of RAIN']);
  st.g.paused = { pid: 'b', name: 'b' };
  R.acceptWord(st.g, st.players, rej.id, 'b');
  assert.deepEqual(st.players[0].words.map((w) => w.text), ['RAINS']);
  st.g.paused = null;
  assert.ok(st.g.allowedPairs.includes('RAIN>RAINS'));
  assert.throws(() => claim(S(), st, 'CATS'), /another form/); // only that steal
});

test('the hand-made changes in data/word-overrides.json are in force', () => {
  const d = R.loadDict(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'words.json'));
  R.applyOverrides(d, R.loadOverrides(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'word-overrides.json')));
  for (const w of ['ZEN', 'LOO', 'MIC', 'REDACTING', 'MOSHED', 'TOON']) assert.ok(R.isWord(d, S(), w), w + ' added');
  for (const w of ['QUA', 'NITE', 'MEG', 'WHIT', 'BENTS', 'ROMAN']) assert.ok(!R.isWord(d, S(), w), w + ' removed');
  // second round (2026-12-04)
  for (const w of ['ROADIE', 'JUKED', 'JUKING', 'VIBE', 'VIBED', 'VIBING', 'BOT', 'YAY', 'RAMEN', 'DUH', 'CAY']) assert.ok(R.isWord(d, S(), w), w + ' added');
  for (const w of ['WHEREAT', 'AVO', 'AVOS']) assert.ok(!R.isWord(d, S(), w), w + ' removed');
  for (const w of ['TIX', 'UKE', 'OLE', 'TWAIN']) assert.equal(R.isWord(d, S(), w), w === 'TWAIN', w + ' left as it was');
  // steals blocked: by hand (FIRE → AFIRE; JUKED and VIBED aren't in any family), and SEE → SEER stays blocked
  for (const [from, to, add] of [['FIRE', 'AFIRE', 'A'], ['JUKE', 'JUKED', 'D'], ['VIBE', 'VIBED', 'D'], ['SEE', 'SEER', 'R']]) {
    const s2 = setup(add, { b: [from] });
    assert.throws(() => R.resolveClaim(d, S(), s2.g, s2.players, to), (e) => !!e.form, from + ' → ' + to + ' blocked');
  }
  { // RADIO → ROADIE is a real steal
    const s3 = setup('E', { b: ['RADIO'] });
    assert.ok(R.resolveClaim(d, S(), s3.g, s3.players, 'ROADIE'));
  }
  // STORY → STOREY and FILET → FILLET were undone in play; they're alternate spellings, blocked without an override
  const st = setup('E', { b: ['STORY'] });
  assert.throws(() => R.resolveClaim(d, S(), st.g, st.players, 'STOREY'), /another form of STORY/);
});
