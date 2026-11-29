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

export const DEFAULT_SETTINGS = { wordList: 'full', minLen: 3, blockInfl: true, blockRelated: true, bag: 'full', autoFlip: 0 };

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
  return Object.assign(dict, { counts, masks, famType, famStart, famList, commonIdx, commonByLen: byLen(commonIdx), allByLen: byLen(words.keys()) });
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

export function isWord(dict, settings, word) {
  const j = indexOf(dict, word);
  if (j < 0) return false;
  return settings.wordList === 'full' || dict.common[j] === 1;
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
  return { dict, settings, p, pmask, anyMask: pmask | tmask, n: game.pool.length, table, maxLen: game.pool.length + longest };
}

// The move that makes dict word j right now (pool alone first, else pool + one table word), or null.
function tryWord(ctx, j) {
  const { dict, p, n, table } = ctx;
  const wmask = dict.masks[j];
  if (wmask & ~ctx.anyMask) return null;
  const word = dict.words[j], len = word.length, base = j * 26, counts = dict.counts;
  if (len < ctx.settings.minLen || len > ctx.maxLen) return null;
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
    if (ok && !relatedIdx(dict, ctx.settings, j, t.j)) {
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
export function noteChances(dict, settings, game, players) {
  if (!game.pool.length) return;
  const kept = game.chances || [];
  const floor = Math.max(settings.minLen, kept.length >= CHANCES ? kept[kept.length - 1].word.length : 0);
  const ctx = searchCtx(dict, settings, game, players);
  const list = dict.commonByLen, found = [];
  for (let i = startAt(dict, list, ctx.maxLen); i < list.length; i++) {
    const len = dict.words[list[i]].length;
    if (len < floor || (found.length >= CHANCES && len < found[found.length - 1].word.length)) break;
    const m = tryWord(ctx, list[i]);
    if (m) found.push({ word: m.word, mid: midLetters(m.word, m.rem), from: m.chosen.map((c) => c.w.text) });
  }
  const seen = new Set();
  game.chances = kept.concat(found)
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
