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

// Only the bag and auto-flip are host settings (Vaibhav, 2026-12-02: one word list, the everyday one;
// words of 3+ letters; plurals, tenses, related forms and other spellings never count as steals; the game
// ends 10 s after the last tile). The fixed rules stay in the settings object so the game code reads them
// the same way. blockInfl / blockRelated / minLen / endAfter / wordList from old rooms or old clients are ignored.
export const FIXED_RULES = { wordList: 'everyday', minLen: 3, blockInfl: true, blockRelated: true, endAfter: 10 };
export const DEFAULT_SETTINGS = { ...FIXED_RULES, bag: 'full', autoFlip: 10 };

// Accepts anything a client sends and returns a clean settings object.
export function cleanSettings(s = {}, prev = DEFAULT_SETTINGS) {
  const pick = (v, ok, d) => (ok.includes(v) ? v : d);
  return {
    ...FIXED_RULES,
    bag: pick(s.bag, ['full', 'half'], prev.bag || DEFAULT_SETTINGS.bag),
    autoFlip: pick(Number(s.autoFlip), [0, 10, 30], prev.autoFlip ?? DEFAULT_SETTINGS.autoFlip),
  };
}

// ───────────────────────── dictionary (data/words.json, see CLAUDE.md)
// Kept compact because it is most of the server's memory: words sorted A→Z (found by binary search),
// flat typed arrays for letter counts and flags, and each word's families as a slice of one Int32Array
// (famStart/famList). Families with a single valid word are left out: they can't relate two words.
export function buildDict(fam) {
  const lines = fam.map((raw) => {
    const p = raw[0];
    const rel = p === '~', isCommon = p === '*';
    const ws = [];
    for (const w of (rel || isCommon ? raw.slice(1) : raw).split(' ')) {
      const W = w.toUpperCase();
      if (/^[A-Z]+$/.test(W)) ws.push(W);
    }
    return { rel, isCommon, ws };
  });
  const commonSet = new Map(); // WORD → 1 if everyday (only while building)
  for (const l of lines) if (!l.rel) for (const W of l.ws) if (l.isCommon || !commonSet.has(W)) commonSet.set(W, l.isCommon ? 1 : 0);
  const words = [...commonSet.keys()].sort();
  const n = words.length;
  const common = new Uint8Array(n);
  words.forEach((W, j) => { common[j] = commonSet.get(W); });
  commonSet.clear();
  const dict = { words, common };

  const famType = new Uint8Array(fam.length); // 1 = derivation (~) group
  const pairs = []; // [word index, family index] for families that can relate words
  lines.forEach((l, i) => {
    famType[i] = l.rel ? 1 : 0;
    const js = [];
    for (const W of l.ws) { const j = indexOf(dict, W); if (j >= 0 && !js.includes(j)) js.push(j); }
    if (js.length > 1) for (const j of js) pairs.push(j, i);
  });
  const famStart = new Int32Array(n + 1);
  for (let k = 0; k < pairs.length; k += 2) famStart[pairs[k] + 1]++;
  for (let j = 0; j < n; j++) famStart[j + 1] += famStart[j];
  const famList = new Int32Array(pairs.length / 2);
  const fill = famStart.slice(0, n);
  for (let k = 0; k < pairs.length; k += 2) famList[fill[pairs[k]]++] = pairs[k + 1];

  const counts = new Uint8Array(n * 26);
  const masks = new Int32Array(n); // which letters each word uses, one bit per letter: rules most words out in one step
  words.forEach((w, j) => { for (let k = 0; k < w.length; k++) { const c = w.charCodeAt(k) - 65; counts[j * 26 + c]++; masks[j] |= 1 << c; } });
  // everyday words in A→Z order (bots start somewhere random in it), and everyday / all words longest first
  const commonIdx = Int32Array.from(words.keys()).filter((j) => common[j]);
  const byLen = (idx) => Int32Array.from(idx).sort((a, b) => words[b].length - words[a].length || a - b);
  return Object.assign(dict, { counts, masks, famType, famStart, famList, commonIdx, commonByLen: byLen(commonIdx), allByLen: byLen(words.keys()),
    overrides: { add: new Set(), remove: new Set(), allowPair: new Set(), blockPair: new Set() } });
}

// Index of a word in dict.words, or -1.
function indexOf(dict, W) {
  const ws = dict.words;
  let lo = 0, hi = ws.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, w = ws[mid];
    if (w === W) return mid;
    if (w < W) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}
export const loadDict = (file) => buildDict(JSON.parse(fs.readFileSync(file, 'utf8')).fam);

// One word list: the everyday one (Vaibhav, 2026-12-02), plus changes made by hand (data/word-overrides.json,
// loaded into dict.overrides by server.js): words added and removed, and steals (pairKey) allowed despite
// the rules or blocked despite being fine.
const NO_OVERRIDES = { add: new Set(), remove: new Set(), allowPair: new Set(), blockPair: new Set() };
const overridesOf = (dict) => dict.overrides || NO_OVERRIDES;
// a steal's key: the stolen words (sorted, + between) > the new word, e.g. RAIN>GRAIN, CAT+RAIN>CATRAINS
export const pairKey = (from, word) => from.slice().sort().join('+') + '>' + word;
// data/word-overrides.json: { add: [words], remove: [words], allowSteals: ['RAIN>RAINS'], blockSteals: ['STORY>STOREY'] }
export function loadOverrides(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
export function applyOverrides(dict, o = {}) {
  const up = (xs) => (xs || []).map((x) => String(x).toUpperCase());
  const L = dict.overrides;
  for (const w of up(o.add)) L.add.add(w);
  for (const w of up(o.remove)) L.remove.add(w);
  for (const k of up(o.allowSteals)) L.allowPair.add(k);
  for (const k of up(o.blockSteals)) L.blockPair.add(k);
}
export function isWord(dict, settings, word) {
  const L = overridesOf(dict);
  if (L.remove.has(word)) return false;
  if (L.add.has(word)) return true;
  const j = indexOf(dict, word);
  return j >= 0 && dict.common[j] === 1;
}

// Two words are related if they share an inflection family (blocked by blockInfl)
// or a ~ derivation group (blocked by blockRelated).
export function related(dict, settings, a, b) {
  return relatedIdx(dict, settings, indexOf(dict, a), indexOf(dict, b));
}
function relatedIdx(dict, settings, ja, jb) {
  if (ja < 0 || jb < 0) return false;
  const { famStart: s, famList: f, famType } = dict;
  for (let x = s[ja]; x < s[ja + 1]; x++)
    for (let y = s[jb]; y < s[jb + 1]; y++)
      if (f[x] === f[y] && (famType[f[x]] === 1 ? settings.blockRelated : settings.blockInfl)) return true;
  return false;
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

// ───────────────────────── game
// game = { bag:[{id,ch,x,y,r}], pool:[{id,ch,rot}], flipper, lastFlip, over, endNote, nextWord, lastAction, log:[] }
// players = [{ id, name, words:[{id,text}], ... }] (the server's room player list)
// The bag is stored compactly: its letters as a string (next tile first), its size at the start,
// and a seed that recreates where each face-down tile sits (bagLayout), so positions are never saved.
export function newGame(settings) {
  const dist = distribution(settings.bag);
  const bag = [];
  for (const ch of Object.keys(dist)) for (let i = 0; i < dist[ch]; i++) bag.push(ch);
  for (let i = bag.length - 1; i > 0; i--) { const j = rnd(i + 1); [bag[i], bag[j]] = [bag[j], bag[i]]; }
  return { bag: bag.join(''), total: bag.length, seed: rnd(2 ** 31), pool: [], flipper: null, lastFlip: null, over: false, endNote: '', nextWord: 1, lastAction: Date.now(), log: [] };
}

// Where each face-down tile sits, as [x%, y%, rotation] in bag order: a loose, roughly round
// cluster, spread so tiles don't pile up. The same seed always gives the same layout.
export function bagLayout(seed, n) {
  let a = seed >>> 0; // mulberry32
  const rand = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const slots = [];
  for (let i = 0; i < n; i++) {
    let best = null;
    for (let tries = 0; tries < 10; tries++) {
      const c = { x: Math.max(4, Math.min(96, 50 + gauss() * 17)), y: Math.max(8, Math.min(92, 50 + gauss() * 19)) };
      let near = Infinity;
      for (const o of slots) { const d = Math.hypot((o.x - c.x) * 5.6, (o.y - c.y) * 1.7); if (d < near) near = d; }
      if (!best || near > best.near) best = Object.assign(c, { near });
      if (near > 13) break;
    }
    best.r = Math.floor(rand() * 361);
    slots.push(best);
  }
  return slots.map((o) => [+o.x.toFixed(1), +o.y.toFixed(1), o.r]);
}

// Turns the top tile of the bag face up. The caller decides who flips next.
// Tile ids come from the tile's place in the bag ('b0' is the first tile flipped).
export function flip(game) {
  if (!game.bag.length || game.over) no('There are no tiles left to flip.');
  if (game.paused) no('The game is paused.');
  const id = (game.idPrefix || 'b') + (game.total - game.bag.length);
  game.pool.push({ id, ch: game.bag[0], rot: rnd(13) - 6 });
  game.bag = game.bag.slice(1);
  game.lastFlip = id;
  game.lastAction = Date.now();
}

// Games saved before the bag was stored compactly (an array of tile objects).
export function upgradeGame(game) {
  if (game && Array.isArray(game.bag)) {
    game.bag = game.bag.map((t) => t.ch).join('');
    game.total = game.bag.length;
    game.seed = rnd(2 ** 31);
    game.idPrefix = 'u'; // new tile ids can't clash with ones already in play
  }
  return game;
}

// Whether a word counts in this game: the word list, plus what the players accepted, minus what they undid.
export function gameWord(dict, settings, game, word) {
  if ((game.banned || []).includes(word)) return false;
  return (game.allowed || []).includes(word) || isWord(dict, settings, word);
}
// The latest call wins: accepting a word lifts an earlier undo's ban, and undoing it bans it again.
function allow(game, word) {
  game.banned = (game.banned || []).filter((w) => w !== word);
  if (!(game.allowed || (game.allowed = [])).includes(word)) game.allowed.push(word);
}
function ban(game, word) {
  game.allowed = (game.allowed || []).filter((w) => w !== word);
  if (!(game.banned || (game.banned = [])).includes(word)) game.banned.push(word);
}

// Works out which tiles a claim uses, or throws a RuleError explaining why it can't be made.
// selected: ids of table words the player tapped. Tapping is optional: with nothing tapped,
// the steal is worked out automatically.
// Returns { word, chosen:[{pid, w}], rem } where rem is the letters taken from the pool.
// opts.anyWord skips the word-list check (to see whether a rejected word was otherwise a fine move).
// Each game has its own additions to the word list: words the players accepted (game.allowed) count,
// and words they undid (game.banned) don't, even if the word list has them.
export function resolveClaim(dict, settings, game, players, rawWord, selected = [], opts = {}) {
  if (game.over) no('The game is over.');
  if (game.paused) no('The game is paused.');
  const word = String(rawWord || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!word) no('Type a word first.');
  if (word.length < settings.minLen) no('Words need at least ' + settings.minLen + ' letters.');
  const L = overridesOf(dict);
  const gamePairs = game.allowedPairs || [];
  const wordOK = !!opts.anyWord || gameWord(dict, settings, game, word);
  const notWord = () => {
    const e = new RuleError((game.banned || []).includes(word) ? word + ' was undone earlier in this game, so it doesn’t count now.' : word + ' isn’t in the word list.');
    e.notWord = true; // the server checks if it was otherwise a fine move, and logs it so players can accept it
    return e;
  };
  // a steal allowed by hand, or accepted in this game, counts even if the new word isn't in the list
  // counts even if the new word isn't in the list or is just another form; one blocked by hand doesn't (accepting it in a game lifts that)
  const pairAllowed = (ch) => ch.length > 0 && (L.allowPair.has(pairKey(ch.map((c) => c.w.text), word)) || gamePairs.includes(pairKey(ch.map((c) => c.w.text), word)));
  const pairBlocked = (ch) => ch.length > 0 && L.blockPair.has(pairKey(ch.map((c) => c.w.text), word)) && !gamePairs.includes(pairKey(ch.map((c) => c.w.text), word));
  const formOf = (ch) => ch.find((c) => related(dict, settings, word, c.w.text));
  // is this way of making the word allowed? ignoring the steal rules: would it be, if they let it?
  const okWay = (ch, ignoreForm) => {
    if (!ch.length) return wordOK;
    if (pairAllowed(ch)) return true;
    return wordOK && (ignoreForm || (!pairBlocked(ch) && !formOf(ch)));
  };
  // not a word, and no allowed steal makes it one: say so straight away
  if (!wordOK && !L.allowPair.size && !gamePairs.length) throw notWord();
  if (!wordOK && ![...L.allowPair, ...gamePairs].some((k) => k.endsWith('>' + word))) throw notWord();
  // a way that only the steal rules stop: the error says why, and carries the claim so it can be logged and accepted
  const formError = (way) => {
    const from = way.chosen.map((c) => c.w.text);
    const bad = formOf(way.chosen);
    const e = new RuleError(pairBlocked(way.chosen) && !bad ? from.join(' + ') + ' → ' + word + ' isn’t allowed as a steal.'
      : word + ' is just another form of ' + bad.w.text + '. A steal has to make a genuinely new word.');
    e.form = true;
    e.note = pairBlocked(way.chosen) && !bad ? 'not allowed as a steal' : 'just another form of ' + bad.w.text;
    e.claim = { word, chosen: way.chosen, rem: way.rem };
    return e;
  };

  const need = tally(word);
  const poolT = tally(game.pool.map((t) => t.ch).join(''));
  const tableWords = [];
  for (const p of players) for (const w of p.words) tableWords.push({ pid: p.id, pname: p.name, w, t: tally(w.text) });

  const missingFor = (rem) => {
    const missing = [];
    for (const k of Object.keys(rem)) { const n = rem[k] - (poolT[k] || 0); for (let i = 0; i < n; i++) missing.push(k); }
    return 'The middle is missing ' + missing.join(', ') + ' for ' + word + '.';
  };

  // the steal forced by the word ids in `selected` (only tests use this now)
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
    if (!okWay(chosen)) { if (okWay(chosen, true) && !opts.ignoreForm) throw formError({ chosen, rem }); if (!okWay(chosen, true)) throw notWord(); }
    return { word, chosen, rem };
  }

  // of every way to make it (from the middle alone, or with whole table words), the one that's best
  // for the claimer (bestWay), among those the rules allow
  const candidates = tableWords.filter((c) => fits(c.t, need));
  if (!fits(need, poolT) && !candidates.length) { if (!wordOK) throw notWord(); no(missingFor(need)); }
  const best = bestWay(word, need, poolT, candidates, players, opts.pid, opts.rand, (ch) => okWay(ch, opts.ignoreForm));
  if (!best) {
    // say so if the only ways that would work are stopped by the steal rules
    const blocked = bestWay(word, need, poolT, candidates, players, opts.pid, undefined, (ch) => ch.length > 0 && okWay(ch, true));
    if (blocked) throw formError(blocked);
    if (!wordOK) throw notWord();
    no('Can’t make ' + word + ' from the middle, even with whole words from the table.');
  }
  return { word, chosen: best.chosen, rem: best.rem };
}

// Of every way to make the word (the middle alone, or whole table words plus at least one
// middle tile), the one most advantageous to the claimer `pid` (Vaibhav, 2026-12-02). In order:
//   1. the fewest points of the claimer's own words used up (they'd lose them)
//   2. the most points taken from other players (so a steal beats taking it all from the middle)
//   3. taking from whoever's ahead: the highest total of the owners' scores, one per word taken
//   4. still tied: at random
// Null if there's no way.
function bestWay(word, need, poolT, candidates, players = [], pid, rand = Math.random, allowed = () => true) {
  const scoreOf = new Map(players.map((p) => [p.id, p.words.reduce((a, w) => a + w.text.length - 2, 0)]));
  const keyOf = (ch) => {
    let own = 0, taken = 0, leader = 0;
    for (const c of ch) {
      if (c.pid === pid) own += c.w.text.length - 2;
      else { taken += c.w.text.length - 2; leader += scoreOf.get(c.pid) || 0; }
    }
    return [-own, taken, leader];
  };
  const cmp = (x, y) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
  let best = null, ties = 0;
  const list = candidates.slice(0, 18);
  const dfs = (i, r, ch) => {
    if (i === list.length) {
      const left = total(r);
      if (left > 0 && fits(r, poolT) && allowed(ch)) {
        const key = keyOf(ch), d = best ? cmp(key, best.key) : 1;
        if (d > 0) { best = { chosen: ch.slice(), rem: r, key }; ties = 1; }
        else if (d === 0 && rand() * ++ties < 1) best = { chosen: ch.slice(), rem: r, key }; // even odds among ties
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
const flipsSoFar = (game) => game.total - game.bag.length;
export function commit(game, players, pid, { word, chosen, rem }, opts = {}) {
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
  if (!opts.keepFlipper) game.flipper = pid;
  game.lastAction = Date.now();
  const stolen = chosen.map((c) => ({ pid: c.pid, name: nameOf(c.pid), text: c.w.text, wid: c.w.id }));
  // how this word was made, kept for the whole game (not just the play by play) so its history can be shown:
  // who made it, the letters from the middle (in word order), and the words it was built from
  (game.origins || (game.origins = {}))[w.id] = { word, pid, name: claimer.name, mid: midLetters(word, rem), from: stolen.map(({ wid, text, pid: p, name: n }) => ({ wid, text, pid: p, name: n })) };
  bestSwing(game); // settles the swing of older games before this one is added
  const entry = {
    id: 'l' + game.nextWord, t: 'claim', at: Date.now(), pid, name: claimer.name, word, pts, wid: w.id, stolen, // at: when (the chat's order)
    took, prevFlipper, flips: flipsSoFar(game), // what undo needs to put things back
  };
  game.log.unshift(entry);
  trimLog(game);
  bestSwing(game);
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

// The play by play keeps the last 40 moves. The biggest swing of anything older is kept in
// game.oldSwing, since those moves can no longer be undone.
const LOG_MAX = 40;
function trimLog(game) {
  if (game.log.length <= LOG_MAX) return;
  for (const e of game.log.slice(LOG_MAX)) {
    const s = swingOf(e);
    if (s && (!game.oldSwing || s.swing > game.oldSwing.swing)) game.oldSwing = s;
  }
  game.log = game.log.slice(0, LOG_MAX);
}
function swingOf(e) {
  if (e.t !== 'claim' || e.undone || !e.stolen.length) return null;
  return { swing: swing(e.pid, e.pts, e.stolen), pid: e.pid, name: e.name, word: e.word, from: e.stolen.map((s) => ({ pid: s.pid, name: s.name, text: s.text })) };
}
// The biggest swing is worked out from the moves that still stand, so undo and accept keep it right.
function bestSwing(game) {
  if (game.oldSwing === undefined) {
    // games from before this: a biggest swing that isn't in the play by play came from an older move
    const b = game.bigSwing;
    game.oldSwing = b && !game.log.some((e) => e.t === 'claim' && e.word === b.word && e.pid === b.pid) ? b : null;
  }
  let best = game.oldSwing;
  for (const e of game.log) { const s = swingOf(e); if (s && (!best || s.swing > best.swing)) best = s; }
  game.bigSwing = best;
}

// A word can be undone while it's still on the table as it was made. Then nothing since has
// built on it, so taking it back changes no other move. (Words it stole go back to their owners;
// nobody could have used them since, because they were off the table.)
export function canUndo(game, players, entry) {
  return !!(entry && entry.t === 'claim' && !entry.undone && entry.took &&
    players.some((p) => p.id === entry.pid && p.words.some((w) => w.id === entry.wid)));
}

// A guess turned down for not being in the word list, or (a steal) for being just another form or a
// steal players turned down, that was otherwise a fine move. Players can accept it while paused.
// why: 'list' | 'form' (note says which form). Saying the same word again just moves it to the top.
export function noteRejected(game, pid, name, { word, chosen, rem }, why = 'list', note) {
  game.log = game.log.filter((e) => !(e.t === 'rejected' && !e.accepted && e.pid === pid && e.word === word));
  game.nextReject = (game.nextReject || 0) + 1;
  game.log.unshift({
    id: 'r' + game.nextReject, t: 'rejected', at: Date.now(), pid, name, word, wasUndone: (why === 'list' && (game.banned || []).includes(word)) || undefined,
    why, note: note || undefined,
    stolen: chosen.map((c) => ({ pid: c.pid, name: c.pname, text: c.w.text, wid: c.w.id })), rem, flips: flipsSoFar(game),
  });
  trimLog(game);
}

// It can be accepted while the letters it needed from the middle are still there and the words
// it would steal are still on the table, untouched, so accepting it changes no move made since.
export function canAccept(game, players, entry) {
  if (!entry || entry.t !== 'rejected' || entry.accepted) return false;
  if (!fits(entry.rem, tally(game.pool.map((t) => t.ch).join('')))) return false;
  return entry.stolen.every((s) => players.some((p) => p.words.some((w) => w.id === s.wid)));
}

// Makes a rejected word count, for whoever said it, as if the word list had it. The word counts
// as a word for the rest of the game. Its turn to flip only moves to them if nothing was flipped since.
export function acceptWord(game, players, entryId, byName) {
  if (game.over) no('The game is over.');
  if (!game.paused) no('Pause the game first.');
  const entry = game.log.find((e) => e.id === entryId);
  if (!entry || entry.t !== 'rejected') no('That move isn’t in the play by play.');
  if (entry.accepted) no('That word was already accepted.');
  if (!players.some((p) => p.id === entry.pid)) no('That player isn’t in the game any more.');
  if (!canAccept(game, players, entry)) no('Its letters have been used since, so it can’t be accepted now.');
  const chosen = entry.stolen.map((s) => {
    const p = players.find((q) => q.words.some((w) => w.id === s.wid));
    return { pid: p.id, w: p.words.find((w) => w.id === s.wid) };
  });
  const out = commit(game, players, entry.pid, { word: entry.word, chosen, rem: entry.rem }, { keepFlipper: entry.flips !== flipsSoFar(game) });
  // the new claim takes the rejected word's place in the play by play
  const made = game.log.shift();
  made.accepted = { name: byName };
  made.flips = entry.flips;
  made.at = entry.at; // it keeps the guess's place in time too
  const i = game.log.indexOf(entry);
  if (i >= 0) game.log[i] = made; else game.log.unshift(made);
  // a word the list didn't have counts for the rest of the game; a steal the rules stopped is allowed for the
  // rest of the game (the same words into the same new word)
  if (entry.why === 'form') { const k = pairKey(entry.stolen.map((x) => x.text), entry.word); if (!(game.allowedPairs ||= []).includes(k)) game.allowedPairs.push(k); }
  else allow(game, entry.word);
  return out;
}

// Reverses a claim: the word leaves the claimer, stolen words go back to their owners,
// and its tiles from the middle go back to the middle.
export function undoClaim(game, players, entryId, byName) {
  if (game.over) no('The game is over.');
  if (!game.paused) no('Pause the game first.');
  const entry = game.log.find((e) => e.id === entryId);
  if (!entry || entry.t !== 'claim') no('That move isn’t in the play by play.');
  if (entry.undone) no('That move was already undone.');
  if (!canUndo(game, players, entry)) no('That word has been stolen since, so it can’t be undone now.');
  const claimer = players.find((p) => p.id === entry.pid);
  claimer.words = claimer.words.filter((w) => w.id !== entry.wid);
  for (const s of entry.stolen) {
    const owner = players.find((p) => p.id === s.pid) || claimer;
    owner.words.push({ id: s.wid, text: s.text });
  }
  game.pool.push(...entry.took);
  // the turn to flip goes back too, if nothing has been flipped or claimed since
  const noFlipsSince = entry.flips === undefined ? game.log[0] === entry : entry.flips === flipsSoFar(game);
  if (noFlipsSince && game.flipper === entry.pid && !entry.accepted && entry.prevFlipper && players.some((p) => p.id === entry.prevFlipper)) game.flipper = entry.prevFlipper;
  const mi = (game.made || []).lastIndexOf(entry.word);
  if (mi >= 0) game.made.splice(mi, 1);
  ban(game, entry.word); // an undone word doesn't count for the rest of the game (accepting it again lifts that)
  entry.undone = { name: byName };
  bestSwing(game);
  game.lastAction = Date.now();
}

// Word searches (bots, the end-of-game check, missed words) share this context: letter counts for
// the pool and for each table word, worked out once per search, not once per word.
function searchCtx(dict, settings, game, players) {
  const p = new Int16Array(26);
  let pmask = 0;
  for (const t of game.pool) { const c = t.ch.charCodeAt(0) - 65; p[c]++; pmask |= 1 << c; }
  const table = [];
  let longest = 0, tmask = 0;
  for (const pl of players) for (const w of pl.words) {
    const c = new Int16Array(26);
    let mask = 0;
    for (const ch of w.text) { const k = ch.charCodeAt(0) - 65; c[k]++; mask |= 1 << k; }
    table.push({ pid: pl.id, w, c, mask, len: w.text.length, j: indexOf(dict, w.text) });
    tmask |= mask;
    if (w.text.length > longest) longest = w.text.length;
  }
  // nothing longer than the pool plus the longest table word can be made,
  // and nothing using a letter that's in neither the pool nor any table word
  // words undone in this game are skipped, so bots never play them and the end check ignores them
  // words undone in this game, and words taken off the list by hand
  const removed = overridesOf(dict).remove;
  const banned = (game.banned && game.banned.length) || removed.size ? new Set([...(game.banned || []), ...removed]) : null;
  return { dict, settings, p, pmask, anyMask: pmask | tmask, n: game.pool.length, table, maxLen: game.pool.length + longest, banned };
}

// The move that makes dict word j right now (pool alone first, else pool + one table word), or null.
function tryWord(ctx, j) {
  const { dict, p, n, table } = ctx;
  const wmask = dict.masks[j];
  if (wmask & ~ctx.anyMask) return null;
  const word = dict.words[j], len = word.length, base = j * 26, counts = dict.counts;
  if (len < ctx.settings.minLen || len > ctx.maxLen || (ctx.banned && ctx.banned.has(word))) return null;
  if (len <= n && !(wmask & ~ctx.pmask)) {
    let poolOnly = true;
    for (let c = 0; c < 26; c++) if (counts[base + c] > p[c]) { poolOnly = false; break; }
    if (poolOnly) return { word, chosen: [], rem: tally(word) };
  }
  for (const t of table) {
    if (len <= t.len || len - t.len > n || (wmask & ~(ctx.pmask | t.mask)) || (t.mask & ~wmask)) continue;
    let ok = true;
    for (let c = 0; c < 26; c++) {
      const diff = counts[base + c] - t.c[c];
      if (diff < 0 || diff > p[c]) { ok = false; break; }
    }
    if (ok && !relatedIdx(dict, ctx.settings, j, t.j) && !(dict.overrides && dict.overrides.blockPair.has(t.w.text + '>' + word))) {
      const rem = {};
      for (let c = 0; c < 26; c++) { const diff = counts[base + c] - t.c[c]; if (diff > 0) rem[String.fromCharCode(65 + c)] = diff; }
      return { word, chosen: [{ pid: t.pid, w: t.w }], rem };
    }
  }
  return null;
}

// First position in a longest-first list whose word is no longer than len.
function startAt(dict, list, len) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (dict.words[list[mid]].length > len) lo = mid + 1; else hi = mid; }
  return lo;
}

// Finds up to opts.limit words that could be claimed right now (pool alone, or pool + one table word).
// Each move is { word, chosen, rem }, ready for commit(). opts.commonOnly limits it to everyday words,
// opts.random starts the search at a random place in the word list (bots use both).
export function scan(dict, settings, game, players, opts = { limit: 1 }) {
  if (!game.pool.length) return [];
  const everyday = settings.wordList !== 'full' || opts.commonOnly;
  const ctx = searchCtx(dict, settings, game, players);
  const moves = [];
  if (opts.random) {
    const list = everyday ? dict.commonIdx : null, n = list ? list.length : dict.words.length;
    const start = rnd(n);
    for (let q = 0; q < n && moves.length < opts.limit; q++) {
      const i = (start + q) % n;
      const m = tryWord(ctx, list ? list[i] : i);
      if (m) moves.push(m);
    }
    return moves;
  }
  // longest first, skipping words too long to make and stopping at the shortest allowed
  const list = everyday ? dict.commonByLen : dict.allByLen;
  for (let i = startAt(dict, list, ctx.maxLen); i < list.length && moves.length < opts.limit; i++) {
    if (dict.words[list[i]].length < settings.minLen) break;
    const m = tryWord(ctx, list[i]);
    if (m) moves.push(m);
  }
  return moves;
}

// After each flip, remembers the longest everyday words that could have been made right then
// (from the middle, or the middle plus one word on the table). At the end, the longest of
// these that nobody made is the "biggest missed word". Searching longest first means it can
// stop as soon as words get shorter than everything it would keep.
const CHANCES = 30;
// moves: this board's botMoves, when a game with bots already worked them out; if that list is complete
// (every everyday word, not a sample), the longest are taken from it instead of searching again.
export function noteChances(dict, settings, game, players, moves = null) {
  if (!game.pool.length) return;
  const kept = game.chances || [];
  const floor = Math.max(settings.minLen, kept.length >= CHANCES ? kept[kept.length - 1].word.length : 0);
  let found = [];
  if (moves && moves.complete) {
    found = moves.filter((m) => m.word.length >= floor).sort((a, b) => b.word.length - a.word.length).slice(0, CHANCES)
      .map((m) => ({ word: m.word, mid: midLetters(m.word, m.rem), from: m.chosen.map((c) => c.w.text) }));
  } else found = searchChances(dict, settings, game, players, floor);
  const seen = new Set();
  game.chances = kept.concat(found)
    .sort((a, b) => b.word.length - a.word.length)
    .filter((c) => !seen.has(c.word) && seen.add(c.word))
    .slice(0, CHANCES);
}
function searchChances(dict, settings, game, players, floor) {
  const ctx = searchCtx(dict, settings, game, players);
  const list = dict.commonByLen, found = [];
  for (let i = startAt(dict, list, ctx.maxLen); i < list.length; i++) {
    const len = dict.words[list[i]].length;
    if (len < floor || (found.length >= CHANCES && len < found[found.length - 1].word.length)) break;
    const m = tryWord(ctx, list[i]);
    if (m) found.push({ word: m.word, mid: midLetters(m.word, m.rem), from: m.chosen.map((c) => c.w.text) });
  }
  return found;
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
// moves: this board's botMoves if already worked out (any word in it means the game goes on)
export function endCheck(dict, settings, game, players, moves = null) {
  if (!game.bag.length && !game.over && !(moves && moves.length) && !scan(dict, settings, game, players, { limit: 1 }).length) {
    game.over = true;
    game.endNote = 'The bag is empty and no word can be made from what’s left.';
  }
}

// ───────────────────────── bots (Vaibhav's tuning, 2026-11-30)
// Each bot level has limits on what it can make at all, a chance of ever noticing each possible
// word (one roll per word), and a delay before it calls a word it noticed. Chance and delay both
// depend on the word's length beyond 3, the swaps it needs (letters of the stolen word that move),
// and the letters a steal adds beyond the first. All the numbers are here.
// Bot strength is one dial, skill 0 to 1 (Vaibhav, 2026-12-02): every bot setting is worked out from it by
// interpolating between these anchors. Easy, Normal and Hard are points on the dial (BOT_LEVELS); the two ends
// stretch the range for matchmaking. A rating (ELO) for any skill comes from simulated games: data/bot-elo.json, made by
// scripts/calibrate-bots.js; botElo(skill) and skillForElo(elo) read it.
// "No limit" is written as 15 so it can be interpolated smoothly (no everyday word or steal comes near it).
// pool: a crowded middle is harder to scan; for each tile past POOL_EASY, the chance of noticing a word is
// multiplied by notice.pool and the reaction takes delay.pool ms longer (added 2026-12-02).
export const POOL_EASY = 6;
// Re-anchored 2026-12-03 (Vaibhav: ratings in a familiar 400–2400 range, Easy a little better, Hard a little
// worse): each anchor is the old dial's settings at the strength that first calibration rated 400 (the low end),
// 550 (Easy; was 240), 1200 (Normal, unchanged), 2050 (Hard; was 2441) and 2400 (the high end).
const BOT_ANCHORS = [
  [0, { // low end (~400)
    maxLen: 7, maxAdded: 1, anySwapsUpTo: 4, swapsOtherwise: 0,
    notice: { base: 0.126, letter: 0.762, swap: 0.526, added: 0.957, pool: 0.944 }, consider: 5,
    delay: { base: 3660, letter: 730, swap: 1350, added: 90, pool: 185 }, rest: 3820 }],
  [0.25, { // easy (~550)
    maxLen: 8, maxAdded: 1, anySwapsUpTo: 4, swapsOtherwise: 0,
    notice: { base: 0.130, letter: 0.771, swap: 0.545, added: 0.925, pool: 0.946 }, consider: 5,
    delay: { base: 3430, letter: 680, swap: 1245, added: 150, pool: 176 }, rest: 3700 }],
  [0.5, { // normal (~1200; the profile Vaibhav found about his level, 2026-11-30)
    maxLen: 9, maxAdded: 2, anySwapsUpTo: 5, swapsOtherwise: 1, // any swaps up to 5-letter words, then at most 1
    notice: { base: 0.15, letter: 0.82, swap: 0.65, added: 0.75, pool: 0.96 }, consider: 7,
    delay: { base: 2100, letter: 400, swap: 650, added: 500, pool: 120 }, rest: 3000 }],
  [0.75, { // hard (~2050)
    maxLen: 13, maxAdded: 3, anySwapsUpTo: 12, swapsOtherwise: 11,
    notice: { base: 0.224, letter: 0.902, swap: 0.820, added: 0.876, pool: 0.975 }, consider: 9,
    delay: { base: 1435, letter: 326, swap: 391, added: 353, pool: 76 }, rest: 1890 }],
  [1, { // high end (~2400; about the old Hard)
    maxLen: 15, maxAdded: 3, anySwapsUpTo: 15, swapsOtherwise: 15,
    notice: { base: 0.247, letter: 0.927, swap: 0.874, added: 0.915, pool: 0.979 }, consider: 10,
    delay: { base: 1225, letter: 303, swap: 309, added: 305, pool: 62 }, rest: 1540 }],
];
export const BOT_LEVELS = { easy: 0.25, normal: 0.5, hard: 0.75 };
const INT_KEYS = new Set(['maxLen', 'maxAdded', 'anySwapsUpTo', 'swapsOtherwise', 'consider']);
const mix = (a, b, t, k) => {
  if (typeof a === 'object') return Object.fromEntries(Object.keys(a).map((x) => [x, mix(a[x], b[x], t)]));
  const v = a + (b - a) * t;
  return INT_KEYS.has(k) ? Math.round(v) : v;
};
const profiles = new Map();
// A bot's settings for a skill (0 to 1, clamped), or a level name.
export function botProfile(skill) {
  const sk = typeof skill === 'string' ? BOT_LEVELS[skill] ?? BOT_LEVELS.normal : Math.min(1, Math.max(0, Number(skill) || 0));
  const key = Math.round(sk * 1000);
  if (profiles.has(key)) return profiles.get(key);
  let i = 0;
  while (i < BOT_ANCHORS.length - 2 && sk > BOT_ANCHORS[i + 1][0]) i++;
  const [s0, a] = BOT_ANCHORS[i], [s1, b] = BOT_ANCHORS[i + 1];
  const t = (sk - s0) / (s1 - s0);
  const p = Object.fromEntries(Object.keys(a).map((k) => [k, mix(a[k], b[k], t, k)]));
  p.skill = sk;
  profiles.set(key, p);
  return p;
}
export const BOT_PROFILES = Object.fromEntries(Object.keys(BOT_LEVELS).map((lv) => [lv, botProfile(lv)]));

// Ratings: botElo(skill) and skillForElo(elo) interpolate data/bot-elo.json ({ points: [[skill, elo], ...] },
// rising), which scripts/calibrate-bots.js makes from simulated games.
let eloPoints = null;
const eloTable = () => {
  if (!eloPoints) {
    try { eloPoints = JSON.parse(fs.readFileSync(new URL('../data/bot-elo.json', import.meta.url), 'utf8')).points; }
    catch { eloPoints = [[0, 600], [1, 1800]]; } // before the first calibration
  }
  return eloPoints;
};
const interp = (pts, x, from, to) => {
  if (x <= pts[0][from]) return pts[0][to];
  for (let i = 1; i < pts.length; i++) if (x <= pts[i][from]) {
    const [a, b] = [pts[i - 1], pts[i]];
    return a[to] + (b[to] - a[to]) * (x - a[from]) / (b[from] - a[from] || 1);
  }
  return pts[pts.length - 1][to];
};
// Matchmaking keeps to ratings 400 to 2400 (Vaibhav, 2026-12-03: a familiar range): asking for a bot
// outside it gets the nearest end. The simulated ends of the dial reach a little past both.
export const RATING_RANGE = [400, 2400];
export const botElo = (skill) => Math.round(interp(eloTable(), typeof skill === 'string' ? BOT_LEVELS[skill] : skill, 0, 1));
export const skillForElo = (elo) => Math.round(interp(eloTable(), Math.min(RATING_RANGE[1], Math.max(RATING_RANGE[0], elo)), 1, 0) * 1000) / 1000;

// Longest common subsequence: how many letters of a keep their order in b.
function lcs(a, b) {
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    const cur = [0];
    for (let j = 0; j < b.length; j++) cur.push(a[i] === b[j] ? prev[j] + 1 : Math.max(prev[j + 1], cur[j]));
    prev = cur;
  }
  return prev[b.length];
}

// What makes a move hard: its length beyond 3, how many letters of the stolen word(s) have to move
// (COVER → COVERT 0, AUTO → ABOUT 1, FEATURING → CENTRIFUGAL 4), and how many tiles a steal adds.
export function moveShape(m) {
  const old = m.chosen.map((c) => c.w.text).join('');
  return {
    len: Math.max(0, m.word.length - 3),
    swaps: old ? old.length - lcs(old, m.word) : 0,
    added: old ? m.word.length - old.length : 0,
    oldLen: old.length,
  };
}

// Whether a bot of this level can make the move at all.
export function botCanMake(m, sh, p) {
  if (m.word.length > p.maxLen) return false;
  if (!sh.oldLen) return true; // straight from the middle: only the length limit
  if (sh.added > p.maxAdded) return false;
  return sh.oldLen <= p.anySwapsUpTo || sh.swaps <= p.swapsOtherwise;
}

const extra = (sh) => Math.max(0, sh.added - 1); // a steal always adds one tile: only more than that counts
const crowd = (sh) => Math.max(0, (sh.pool || 0) - POOL_EASY); // tiles in the middle past an easy-to-scan few
export function noticeChance(sh, p) {
  const n = p.notice;
  return Math.min(0.99, Math.max(0.02, n.base * n.letter ** sh.len * n.swap ** sh.swaps * n.added ** extra(sh) * (n.pool ?? 1) ** crowd(sh)));
}
// r: a random number in [0, 1) for ±20% variation (0.5 gives the average)
export function reactionMs(sh, p, r) {
  const d = p.delay;
  return (d.base + d.letter * sh.len + d.swap * sh.swaps + d.added * extra(sh) + (d.pool || 0) * crowd(sh)) * (0.8 + 0.4 * r);
}

// Everyday words that could be claimed right now, with their shapes. Worked out once per board and
// shared by all the bots in a game. A crowded middle (30+ tiles, when nobody's claiming) can allow tens
// of thousands of words; bots only consider a few at a time, so a random BOT_MOVES_MAX of them is plenty.
const BOT_MOVES_MAX = 3000;
export function botMoves(dict, settings, game, players) {
  const moves = scan(dict, settings, game, players, { commonOnly: true, limit: BOT_MOVES_MAX, random: true })
    .map((m) => ({ ...m, shape: { ...moveShape(m), pool: game.pool.length }, key: m.word + '|' + m.chosen.map((c) => c.w.id).sort().join(',') }));
  moves.complete = moves.length < BOT_MOVES_MAX; // every possible word, not a sample (noteChances can use it)
  return moves;
}

// One bot, one moment: rolls once for each move it hasn't seen before (noticed or never), and
// returns the longest move it noticed whose delay has passed, or null. mem.seen remembers the rolls;
// moves that are gone are forgotten. clock is in ms of unpaused game time. While the bot rests after
// a claim (mem.restUntil, set by botRest) it keeps noticing words, but calls none.
export function botStep(mem, moves, p, clock, rand = Math.random) {
  // the full pass (new rolls, forgetting what's gone) only when the board changed; otherwise just
  // check the few words this bot noticed, so a crowded board costs nothing between changes
  if (mem.moves !== moves) {
    mem.moves = moves;
    const live = new Set(), fresh = [];
    mem.pending = [];
    for (const m of moves) {
      if (!botCanMake(m, m.shape, p)) continue;
      const k = m.key || m.word + '|' + m.chosen.map((c) => c.w.id).sort().join(',');
      live.add(k);
      const s = mem.seen.get(k);
      if (!s) fresh.push([k, m]);
      else if (s.noticed) mem.pending.push([m, s]);
    }
    for (const k of mem.seen.keys()) if (!live.has(k)) mem.seen.delete(k);
    // words that just became possible: the bot considers at most p.consider of them (picked at random)
    // and rolls for those; the rest go unnoticed, like a person who can only take in so much at once
    for (let i = fresh.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [fresh[i], fresh[j]] = [fresh[j], fresh[i]]; }
    fresh.forEach(([k, m], i) => {
      const looked = i < (p.consider ?? Infinity);
      const s = { noticed: looked && rand() < noticeChance(m.shape, p), at: clock, ms: reactionMs(m.shape, p, looked ? rand() : 0.5) };
      mem.seen.set(k, s);
      if (s.noticed) mem.pending.push([m, s]);
    });
  }
  let best = null;
  for (const [m, s] of mem.pending)
    if (clock - s.at >= s.ms && (!best || m.word.length > best.move.word.length)) best = { move: m, waited: clock - s.at };
  return clock < (mem.restUntil || 0) ? null : best;
}
// After a bot calls a word: it rests for its level's rest time before it can call another.
export function botRest(mem, p, clock) { mem.restUntil = clock + p.rest; }
