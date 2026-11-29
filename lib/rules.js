// Sahanagrams rules, ported from the prototype (prototype/game-prototype.dc.html).
// Pure functions over plain game objects: the server owns the only copy of each game
// and runs every move through here, so two players can never take the same tiles.
import fs from 'node:fs';
import crypto from 'node:crypto';

export class RuleError extends Error {}
const no = (msg) => { throw new RuleError(msg); };

export const FULL_BAG = { A:13,B:3,C:3,D:6,E:18,F:3,G:4,H:3,I:12,J:2,K:2,L:5,M:3,N:8,O:11,P:3,Q:2,R:9,S:6,T:9,U:6,V:3,W:3,X:2,Y:3,Z:2 };

export function distribution(bag) {
  if (bag !== 'half') return FULL_BAG;
  const half = {};
  for (const k of Object.keys(FULL_BAG)) half[k] = Math.max(1, Math.round(FULL_BAG[k] / 2));
  return half;
}
export const bagSize = (bag) => Object.values(distribution(bag)).reduce((a, b) => a + b, 0);

export const DEFAULT_SETTINGS = { wordList: 'full', minLen: 3, blockInfl: true, blockRelated: true, bag: 'full', autoFlip: 0, botSpeed: 'normal' };

// Accepts anything a client sends and returns a clean settings object.
export function cleanSettings(s = {}, prev = DEFAULT_SETTINGS) {
  const pick = (v, ok, d) => (ok.includes(v) ? v : d);
  return {
    wordList: pick(s.wordList, ['everyday', 'full'], prev.wordList),
    minLen: pick(Number(s.minLen), [3, 4, 5], prev.minLen),
    blockInfl: typeof s.blockInfl === 'boolean' ? s.blockInfl : prev.blockInfl,
    blockRelated: typeof s.blockRelated === 'boolean' ? s.blockRelated : prev.blockRelated,
    bag: pick(s.bag, ['full', 'half'], prev.bag),
    autoFlip: pick(Number(s.autoFlip), [0, 10, 20, 30], prev.autoFlip),
    botSpeed: pick(s.botSpeed, ['relaxed', 'normal', 'quick'], prev.botSpeed || 'normal'),
  };
}

// ───────────────────────── dictionary (data/words.json, see CLAUDE.md)
export function buildDict(fam) {
  const map = new Map();   // WORD → indexes of every family/group it is in
  const valid = new Map(); // WORD → index into words
  const words = [];
  const common = [];
  const famType = new Uint8Array(fam.length); // 1 = derivation (~) group
  fam.forEach((raw, i) => {
    const p = raw[0];
    const rel = p === '~';
    const isCommon = p === '*';
    famType[i] = rel ? 1 : 0;
    const line = rel || isCommon ? raw.slice(1) : raw;
    for (const w of line.split(' ')) {
      const W = w.toUpperCase();
      if (!/^[A-Z]+$/.test(W)) continue;
      let a = map.get(W);
      if (!a) { a = []; map.set(W, a); }
      a.push(i);
      if (!rel) {
        let j = valid.get(W);
        if (j === undefined) { j = words.length; valid.set(W, j); words.push(W); common.push(0); }
        if (isCommon) common[j] = 1;
      }
    }
  });
  const counts = new Uint8Array(words.length * 26);
  words.forEach((w, j) => { for (let k = 0; k < w.length; k++) counts[j * 26 + w.charCodeAt(k) - 65]++; });
  return { map, valid, words, counts, common: Uint8Array.from(common), famType };
}
export const loadDict = (file) => buildDict(JSON.parse(fs.readFileSync(file, 'utf8')).fam);

export function isWord(dict, settings, word) {
  const j = dict.valid.get(word);
  if (j === undefined) return false;
  return settings.wordList === 'full' || dict.common[j] === 1;
}

// Two words are related if they share an inflection family (blocked by blockInfl)
// or a ~ derivation group (blocked by blockRelated).
export function related(dict, settings, a, b) {
  const fa = dict.map.get(a), fb = dict.map.get(b);
  if (!fa || !fb) return false;
  return fa.some((x) => fb.includes(x) && (dict.famType[x] === 1 ? settings.blockRelated : settings.blockInfl));
}

// ───────────────────────── letter helpers
export function tally(str) {
  const m = {};
  for (const c of str) m[c] = (m[c] || 0) + 1;
  return m;
}
const fits = (small, big) => Object.keys(small).every((c) => small[c] <= (big[c] || 0));
const total = (rem) => Object.values(rem).reduce((a, b) => a + b, 0);
const rnd = (n) => crypto.randomInt(n);
const rand = () => crypto.randomInt(1 << 30) / (1 << 30);

// ───────────────────────── game
// game = { bag:[{id,ch,x,y,r}], pool:[{id,ch,rot}], flipper, lastFlip, over, endNote, nextWord, lastAction, log:[] }
// players = [{ id, name, words:[{id,text}], ... }] (the server's room player list)
export function newGame(settings) {
  const dist = distribution(settings.bag);
  const bag = [];
  let id = 0;
  for (const ch of Object.keys(dist)) for (let i = 0; i < dist[ch]; i++) bag.push({ id: 't' + id++, ch });
  for (let i = bag.length - 1; i > 0; i--) { const j = rnd(i + 1); [bag[i], bag[j]] = [bag[j], bag[i]]; }
  // a loose, roughly round cluster of face-down tiles, spread so they don't pile up
  const slots = [];
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  for (let i = 0; i < bag.length; i++) {
    let best = null;
    for (let tries = 0; tries < 10; tries++) {
      const c = { x: Math.max(4, Math.min(96, 50 + gauss() * 17)), y: Math.max(8, Math.min(92, 50 + gauss() * 19)) };
      let near = Infinity;
      for (const o of slots) { const d = Math.hypot((o.x - c.x) * 5.6, (o.y - c.y) * 1.7); if (d < near) near = d; }
      if (!best || near > best.near) best = Object.assign(c, { near });
      if (near > 13) break;
    }
    best.r = rnd(361);
    slots.push(best);
  }
  bag.forEach((t, i) => { t.x = +slots[i].x.toFixed(2); t.y = +slots[i].y.toFixed(2); t.r = slots[i].r; });
  return { bag, pool: [], flipper: null, lastFlip: null, over: false, endNote: '', nextWord: 1, lastAction: Date.now(), log: [] };
}

// Turns the top tile of the bag face up. The caller decides who flips next.
export function flip(game) {
  if (!game.bag.length || game.over) no('There are no tiles left to flip.');
  if (game.paused) no('The game is paused.');
  const t = game.bag.shift();
  game.pool.push({ id: t.id, ch: t.ch, rot: rnd(13) - 6 });
  game.lastFlip = t.id;
  game.lastAction = Date.now();
}

// Works out which tiles a claim uses, or throws a RuleError explaining why it can't be made.
// selected: ids of table words the player tapped. Tapping is optional: with nothing tapped,
// the steal is worked out automatically.
// Returns { word, chosen:[{pid, w}], rem } where rem is the letters taken from the pool.
export function resolveClaim(dict, settings, game, players, rawWord, selected = []) {
  if (game.over) no('The game is over.');
  if (game.paused) no('The game is paused.');
  const word = String(rawWord || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!word) no('Type a word first.');
  if (word.length < settings.minLen) no('Words need at least ' + settings.minLen + ' letters in this game.');
  if (!isWord(dict, settings, word)) no(word + (settings.wordList === 'full' ? ' isn’t in the word list.' : ' isn’t on the everyday word list for this game.'));

  const need = tally(word);
  const poolT = tally(game.pool.map((t) => t.ch).join(''));
  const tableWords = [];
  for (const p of players) for (const w of p.words) tableWords.push({ pid: p.id, w, t: tally(w.text) });

  const missingFor = (rem) => {
    const missing = [];
    for (const k of Object.keys(rem)) { const n = rem[k] - (poolT[k] || 0); for (let i = 0; i < n; i++) missing.push(k); }
    return 'The middle is missing ' + missing.join(', ') + ' for ' + word + '.';
  };

  // the player tapped the word(s) they're stealing
  if (selected.length) {
    const sel = new Set(selected);
    const chosen = tableWords.filter((c) => sel.has(c.w.id));
    if (chosen.length < sel.size) no('Someone just took a word you were stealing. Have another look.');
    const rem = Object.assign({}, need);
    for (const c of chosen) {
      for (const k of Object.keys(c.t)) {
        rem[k] = (rem[k] || 0) - c.t[k];
        if (rem[k] < 0) no(word + ' doesn’t use every letter of ' + c.w.text + '. Steals take the whole word.');
      }
    }
    for (const k of Object.keys(rem)) if (!rem[k]) delete rem[k];
    if (chosen.length && total(rem) === 0) no('A steal has to add at least one tile from the middle.');
    if (!fits(rem, poolT)) no(missingFor(rem));
    const bad = chosen.find((c) => related(dict, settings, word, c.w.text));
    if (bad) no(word + ' is just another form of ' + bad.w.text + '. A steal has to make a genuinely new word.');
    return { word, chosen, rem };
  }

  // nothing tapped: take straight from the pool if possible, otherwise the steal that uses the most table letters
  if (fits(need, poolT)) return { word, chosen: [], rem: need };
  const candidates = tableWords.filter((c) => fits(c.t, need));
  if (!candidates.length) no(missingFor(need));
  const best = bestSteal(word, need, poolT, candidates.filter((c) => !related(dict, settings, word, c.w.text)));
  if (!best) {
    // say so if the only steals that would work are just another form of a word
    const blocked = bestSteal(word, need, poolT, candidates);
    if (blocked) {
      const bad = blocked.chosen.find((c) => related(dict, settings, word, c.w.text));
      no(word + ' is just another form of ' + bad.w.text + '. A steal has to make a genuinely new word.');
    }
    no('Can’t make ' + word + ' from the middle, even with whole words from the table.');
  }
  return { word, chosen: best.chosen, rem: best.rem };
}

// The set of whole table words that, plus at least one pool tile, makes the word,
// preferring the one that takes the most letters off the table. Null if none.
function bestSteal(word, need, poolT, candidates) {
  let best = null;
  const list = candidates.slice(0, 18);
  const dfs = (i, r, ch) => {
    if (i === list.length) {
      const left = total(r);
      if (ch.length && left > 0 && fits(r, poolT)) {
        const stolen = word.length - left;
        if (!best || stolen > best.stolen) best = { chosen: ch.slice(), rem: r, stolen };
      }
      return;
    }
    const c = list[i];
    if (fits(c.t, r)) {
      const r2 = Object.assign({}, r);
      for (const k of Object.keys(c.t)) r2[k] -= c.t[k];
      ch.push(c); dfs(i + 1, r2, ch); ch.pop();
    }
    dfs(i + 1, r, ch);
  };
  dfs(0, need, []);
  if (best) for (const k of Object.keys(best.rem)) if (!best.rem[k]) delete best.rem[k];
  return best;
}

// Applies a resolved claim: takes the pool tiles, moves stolen words, logs it. The claimer flips next.
export function commit(game, players, pid, { word, chosen, rem }) {
  const r = Object.assign({}, rem);
  const take = new Set();
  for (const t of game.pool) if (r[t.ch] > 0) { r[t.ch]--; take.add(t.id); }
  const stolenIds = new Set(chosen.map((c) => c.w.id));
  const nameOf = (id) => (players.find((p) => p.id === id) || {}).name || '?';
  for (const p of players) p.words = p.words.filter((w) => !stolenIds.has(w.id));
  const claimer = players.find((p) => p.id === pid);
  const w = { id: 'w' + game.nextWord, text: word };
  claimer.words.push(w);
  const pts = word.length - 2;
  const took = game.pool.filter((t) => take.has(t.id));
  game.pool = game.pool.filter((t) => !take.has(t.id));
  const prevFlipper = game.flipper;
  game.flipper = pid;
  game.lastAction = Date.now();
  const stolen = chosen.map((c) => ({ pid: c.pid, name: nameOf(c.pid), text: c.w.text, wid: c.w.id }));
  const prevSwing = game.bigSwing || null;
  const sw = swing(pid, pts, stolen);
  if (stolen.length && (!prevSwing || sw > prevSwing.swing))
    game.bigSwing = { swing: sw, pid, name: claimer.name, word, from: stolen.map((s) => ({ pid: s.pid, name: s.name, text: s.text })) };
  game.log.unshift({
    id: 'l' + game.nextWord, t: 'claim', pid, name: claimer.name, word, pts, wid: w.id, stolen,
    took, prevFlipper, prevSwing, // what undo needs to put things back
  });
  game.log = game.log.slice(0, 40);
  (game.made || (game.made = [])).push(word);
  game.nextWord++;
  return { word, pts, id: w.id };
}

// How far a steal moves the scores: what the claimer gains plus what everyone else loses.
// Stealing DID (+1) from someone to make DIOXIDE (+5) is a 6-point swing.
export function swing(pid, pts, stolen) {
  let s = pts;
  for (const x of stolen) s += x.pid === pid ? -(x.text.length - 2) : x.text.length - 2;
  return s;
}

// Only the latest claim can be undone, once (so an undo can't reach back to older words),
// and only while its word is still on the table as it was made.
export function canUndo(game, players, entry) {
  const latest = game.log.find((e) => e.t === 'claim');
  return !!(entry && entry === latest && !entry.undone && entry.took &&
    players.some((p) => p.id === entry.pid && p.words.some((w) => w.id === entry.wid)));
}

// Reverses a claim: the word leaves the claimer, stolen words go back to their owners,
// and its tiles from the middle go back to the middle.
export function undoClaim(game, players, entryId, byName) {
  if (game.over) no('The game is over.');
  if (!game.paused) no('Pause the game first.');
  const entry = game.log.find((e) => e.id === entryId);
  if (!entry || entry.t !== 'claim') no('That move isn’t in the play by play.');
  if (entry.undone) no('That move was already undone.');
  if (!canUndo(game, players, entry)) no('Only the latest word can be undone.');
  const claimer = players.find((p) => p.id === entry.pid);
  claimer.words = claimer.words.filter((w) => w.id !== entry.wid);
  for (const s of entry.stolen) {
    const owner = players.find((p) => p.id === s.pid) || claimer;
    owner.words.push({ id: s.wid, text: s.text });
  }
  game.pool.push(...entry.took);
  if (game.log[0] === entry && entry.prevFlipper && players.some((p) => p.id === entry.prevFlipper)) game.flipper = entry.prevFlipper;
  if ('prevSwing' in entry) game.bigSwing = entry.prevSwing;
  const mi = (game.made || []).lastIndexOf(entry.word);
  if (mi >= 0) game.made.splice(mi, 1);
  entry.undone = { name: byName };
  game.lastAction = Date.now();
}

// Finds up to opts.limit words that could be claimed right now (pool alone, or pool + one table word).
// Each move is { word, chosen, rem }, ready for commit(). opts.commonOnly limits it to everyday words,
// opts.random starts the search at a random place in the word list (bots use both).
export function scan(dict, settings, game, players, opts = { limit: 1 }) {
  if (!game.pool.length) return [];
  const everyday = settings.wordList !== 'full' || opts.commonOnly;
  const p = new Array(26).fill(0);
  for (const t of game.pool) p[t.ch.charCodeAt(0) - 65]++;
  const table = [];
  for (const pl of players) for (const w of pl.words) {
    const c = new Array(26).fill(0);
    for (const ch of w.text) c[ch.charCodeAt(0) - 65]++;
    table.push({ pid: pl.id, w, c });
  }
  const n = dict.words.length;
  const moves = [];
  const start = opts.random ? rnd(n) : 0;
  for (let q = 0; q < n; q++) {
    const j = (start + q) % n;
    if (everyday && !dict.common[j]) continue;
    const word = dict.words[j];
    if (word.length < settings.minLen) continue;
    const base = j * 26;
    let poolOnly = true;
    for (let c = 0; c < 26; c++) if (dict.counts[base + c] > p[c]) { poolOnly = false; break; }
    if (poolOnly) {
      moves.push({ word, chosen: [], rem: tally(word) });
    } else {
      for (const t of table) {
        if (word.length <= t.w.text.length) continue;
        let ok = true;
        for (let c = 0; c < 26; c++) {
          const diff = dict.counts[base + c] - t.c[c];
          if (diff < 0 || diff > p[c]) { ok = false; break; }
        }
        if (ok && !related(dict, settings, word, t.w.text)) {
          const rem = {};
          for (let c = 0; c < 26; c++) { const diff = dict.counts[base + c] - t.c[c]; if (diff > 0) rem[String.fromCharCode(65 + c)] = diff; }
          moves.push({ word, chosen: [{ pid: t.pid, w: t.w }], rem });
          break;
        }
      }
    }
    if (moves.length >= opts.limit) break;
  }
  return moves;
}

// After each flip, remembers the longest everyday words that could have been made right then
// (from the middle, or the middle plus one word on the table). At the end, the longest of
// these that nobody made is the "biggest missed word".
const CHANCES = 30;
export function noteChances(dict, settings, game, players) {
  const moves = scan(dict, settings, game, players, { limit: Infinity, commonOnly: true });
  const all = (game.chances || []).concat(moves.map((m) => ({ word: m.word, mid: midLetters(m.word, m.rem), from: m.chosen.map((c) => c.w.text) })));
  const seen = new Set();
  game.chances = all
    .sort((a, b) => b.word.length - a.word.length)
    .filter((c) => !seen.has(c.word) && seen.add(c.word))
    .slice(0, CHANCES);
}

// The letters a move takes from the middle, in the order they appear in the word.
function midLetters(word, rem) {
  const r = Object.assign({}, rem);
  let out = '';
  for (const ch of word) if (r[ch] > 0) { out += ch; r[ch]--; }
  return out;
}

export function missedWord(game) {
  const made = new Set(game.made || []);
  return (game.chances || []).find((c) => !made.has(c.word)) || null;
}

// The game ends by itself once the bag is empty and no word can be made from what's left.
export function endCheck(dict, settings, game, players) {
  if (!game.bag.length && !game.over && !scan(dict, settings, game, players, { limit: 1 }).length) {
    game.over = true;
    game.endNote = 'The bag is empty and no word can be made from what’s left.';
  }
}
