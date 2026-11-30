// Sahanagrams: one Node process, no dependencies. Plain node:http, Server-Sent Events
// for live state, JSON on disk so games survive a redeploy. Each game code is a room,
// and this process is the only place a move is checked and applied.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as R from './lib/rules.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const STATE_DIR = process.env.STATE_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(ROOT, 'state');
const STATE_FILE = path.join(STATE_DIR, 'rooms.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_PLAYERS = 5; // seats; anyone past that watches
const ROOM_TTL = 12 * 3600e3;    // rooms nobody has touched for this long are dropped
const AWAY_PASS = 8000;          // an offline flipper loses the turn after this long
fs.mkdirSync(STATE_DIR, { recursive: true });

const t0 = Date.now();
const dict = R.loadDict(path.join(ROOT, 'data', 'words.json'));
console.log(`Loaded ${dict.words.length} words in ${Date.now() - t0} ms`);

class GameError extends Error {}
const fail = (msg, status = 400) => { const e = new GameError(msg); e.status = status; throw e; };
const token = () => crypto.randomBytes(16).toString('hex');
const pidGen = () => 'p' + crypto.randomBytes(4).toString('hex');
const CONS = 'BCDFGHJKLMNPRSTVWZ', VOW = 'AEIOU';
const pick = (s) => s[crypto.randomInt(s.length)];
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 16);
const cleanCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z]/g, '');

// ───────────────────────── rooms
// room = { code, hostId, settings, phase:'lobby'|'game', players:[{id,token,name,words,left,offSince}],
//          watchers:[{id,token,name,next}], game, touched }. Watchers see everything but can't play;
//          next = they want a seat in the next game.
const rooms = new Map();
try {
  for (const r of JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))) if (Date.now() - r.touched < ROOM_TTL) rooms.set(r.code, r);
  console.log(`Restored ${rooms.size} rooms from ${STATE_FILE}`);
} catch { /* first run */ }
for (const r of rooms.values()) {
  R.upgradeGame(r.game);
  r.watchers ||= [];
  r.settings.endAfter ||= R.DEFAULT_SETTINGS.endAfter; // rooms saved before the setting existed
  for (const p of r.players) p.offSince = Date.now(); // nobody is connected yet
}

// Saves all rooms at most every 2 s (a busy game with bots changes several times a second),
// and once more on shutdown so a redeploy loses nothing.
const SAVE_EVERY = 2000;
let saveTimer = null, saving = false;
function persist() { if (!saveTimer) saveTimer = setTimeout(save, SAVE_EVERY); }
async function save() {
  if (saving) { saveTimer = setTimeout(save, 200); return; }
  saveTimer = null; saving = true;
  const tmp = STATE_FILE + '.tmp';
  try { await fsp.writeFile(tmp, JSON.stringify([...rooms.values()])); await fsp.rename(tmp, STATE_FILE); }
  catch (e) { console.error('save failed', e); }
  finally { saving = false; }
}
function saveAndExit() {
  try { if (saveTimer) { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify([...rooms.values()])); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); } }
  catch (e) { console.error('save failed', e); }
  process.exit(0);
}
process.on('SIGTERM', saveAndExit);
process.on('SIGINT', saveAndExit);

function makeCode() {
  for (let i = 0; i < 200; i++) {
    const c = pick(CONS) + pick(VOW) + pick(CONS) + pick(VOW);
    if (!rooms.has(c)) return c;
  }
  fail('Couldn’t find a free game code. Try again.');
}

const clients = new Set(); // { res, code, pid }
const isBot = (room, pid) => room.players.some((p) => p.id === pid && p.bot);
const online = (room, pid) => isBot(room, pid) || [...clients].some((c) => c.code === room.code && c.pid === pid);
const connected = (room) => [...clients].some((c) => c.code === room.code);
const active = (room) => room.players.filter((p) => !p.left);
const humans = (room) => active(room).filter((p) => !p.bot);
const people = (room) => [...room.players, ...room.watchers];
const isWatcher = (room, pid) => room.watchers.some((w) => w.id === pid);

// What every player in a room sees. It's the same for everyone except "me", so it's built and
// turned into JSON once per change, not once per player. Undo-only details stay on the server.
// forWatchers: watchers can look at word histories any time, players only while paused or at the end,
// so only watchers' copy carries them during play.
function snapshot(room, forWatchers = false) {
  const g = room.game;
  const on = new Set();
  for (const c of clients) if (c.code === room.code) on.add(c.pid);
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    settings: room.settings,
    players: room.players.map((p) => ({ id: p.id, name: p.name, words: p.words, left: !!p.left, bot: !!p.bot, strength: p.bot ? p.strength || 'normal' : undefined, online: !!p.bot || on.has(p.id) })),
    watchers: room.watchers.map((w) => ({ id: w.id, name: w.name, next: !!w.next, online: on.has(w.id) })),
    game: g && {
      bagLeft: g.bag.length, // never the letters
      total: g.total,
      seed: g.seed,          // which layout (sent once, as a "layout" event) the face-down tiles use
      pool: g.paused ? g.pool.map((t) => ({ id: t.id, ch: '', rot: t.rot })) : g.pool, // face down while paused
      paused: g.paused || null,
      flipper: g.flipper,
      lastFlip: g.lastFlip,
      over: g.over,
      endNote: g.endNote,
      bigSwing: g.bigSwing || null,
      missed: g.over ? R.missedWord(g) : null, // only at the end, so it's no hint
      origins: forWatchers || g.paused || g.over ? g.origins || {} : undefined, // how each word was made (tap a word)
      endsIn: endsIn(room), // ms until the game ends by itself (counting from the last flip), or null
      // undo/accept: whether that move can be overturned now without touching any move since
      log: g.log.map((x) => {
        const { took, prevFlipper, prevSwing, rem, flips, ...e } = x;
        if (!g.over && R.canUndo(g, room.players, x)) e.undo = true;
        if (!g.over && R.canAccept(g, room.players, x)) e.accept = true;
        return e;
      }),
    },
  };
}

// A hard cutoff (Vaibhav, 2026-11-30): the game ends settings.endAfter seconds after the last tile
// is flipped (g.endAt). Words made in the meantime don't buy more time. Pausing freezes the clock:
// the time left is kept in g.paused.left and the deadline moves on by the length of the pause.
const endMs = (room) => (room.settings.endAfter || R.DEFAULT_SETTINGS.endAfter) * 1000;
function endAt(room) {
  const g = room.game;
  if (!g.endAt) g.endAt = g.lastAction + endMs(room); // games whose bag ran out before this existed
  return g.endAt;
}
function endsIn(room) {
  const g = room.game;
  if (!g || g.over || g.paused || g.bag.length) return null;
  return Math.max(0, endAt(room) - Date.now());
}

// The face-down tile layout never changes during a game, so each browser gets it once.
const layouts = new Map(); // seed → JSON, a few recent games
function layoutJson(g) {
  let j = layouts.get(g.seed);
  if (!j) {
    j = JSON.stringify({ seed: g.seed, spots: R.bagLayout(g.seed, g.total) });
    layouts.set(g.seed, j);
    if (layouts.size > 50) layouts.delete(layouts.keys().next().value);
  }
  return j;
}
function sendTo(c, room, body) {
  const g = room.game;
  if (g && c.layoutSeed !== g.seed) { c.res.write(`event: layout\ndata: ${layoutJson(g)}\n\n`); c.layoutSeed = g.seed; }
  c.res.write(`data: {"me":${JSON.stringify(c.pid)},${body.slice(1)}\n\n`);
}

// Sends the new state to everyone in the room. save=false for changes that only matter on screen
// (someone connecting or dropping off), which don't need writing to disk.
function changed(room, save = true) {
  room.touched = Date.now();
  const bodies = {}; // one for players, one for watchers, each built once
  for (const c of clients) if (c.code === room.code) {
    const w = isWatcher(room, c.pid);
    sendTo(c, room, bodies[w] || (bodies[w] = JSON.stringify(snapshot(room, w))));
  }
  if (save) persist();
}

function auth(body) {
  const room = rooms.get(cleanCode(body.code));
  if (!room) fail('That game doesn’t exist any more.', 404);
  const me = typeof body.token === 'string' && people(room).find((p) => p.token === body.token);
  if (!me) fail('You’re not in this game. Join again with the code.', 403);
  return { room, me, watching: room.watchers.includes(me) };
}
// game moves need a seat; watchers can only look
function player(body) {
  const a = auth(body);
  if (a.watching) fail('You’re watching this game. You can play in the next one.');
  return a;
}
const needHost = (room, me) => { if (room.hostId !== me.id) fail('Only the host can do that.'); };
const needGame = (room) => { if (room.phase !== 'game' || !room.game) fail('The game hasn’t started.'); };

// The player after `fromId` in seating order who is still here and connected.
// Falls back to anyone still in the game if nobody is connected.
function nextFlipper(room, fromId) {
  const ps = room.players;
  const start = Math.max(0, ps.findIndex((p) => p.id === fromId));
  for (const wantOnline of [true, false]) {
    for (let k = 1; k <= ps.length; k++) {
      const p = ps[(start + k) % ps.length];
      if (!p.left && (!wantOnline || online(room, p.id))) return p.id;
    }
  }
  return fromId;
}

function doFlip(room, byId) {
  const g = room.game;
  R.flip(g);
  if (!g.bag.length) g.endAt = Date.now() + endMs(room); // the last tile: the end clock starts
  g.flipper = nextFlipper(room, byId);
  R.noteChances(dict, room.settings, g, room.players);
  R.endCheck(dict, room.settings, g, room.players);
}

function hostGone(room) {
  if (room.players.some((p) => p.id === room.hostId && !p.left) || room.watchers.some((w) => w.id === room.hostId)) return;
  const next = humans(room)[0] || room.watchers[0];
  if (next) room.hostId = next.id;
}

// a watcher takes a seat (the same id and token, so their browser carries on)
function seat(room, w) {
  room.watchers = room.watchers.filter((x) => x !== w);
  room.players.push({ id: w.id, token: w.token, name: w.name, words: [], offSince: w.offSince });
}

// a new game with everyone still here, plus watchers who asked to play next
function startGame(room) {
  room.players = active(room);
  for (const w of [...room.watchers]) if (w.next && room.players.length < MAX_PLAYERS) seat(room, w);
  if (room.players.length < 2) fail('You need at least one friend (or a bot) to start.');
  for (const p of room.players) p.words = [];
  room.game = R.newGame(room.settings);
  room.game.flipper = room.players.some((p) => p.id === room.hostId) ? room.hostId : room.players[0].id;
  room.phase = 'game';
}

// ───────────────────────── actions: body → result. Each one ends with changed(room).
const ACTIONS = {
  create(b) {
    const name = cleanName(b.name);
    if (!name) fail('Pop your name in first.');
    const code = makeCode();
    const p = { id: pidGen(), token: token(), name, words: [] };
    const room = { code, hostId: p.id, settings: R.cleanSettings(b.settings), phase: 'lobby', players: [p], watchers: [], game: null, touched: Date.now() };
    rooms.set(code, room);
    changed(room);
    return { code, token: p.token };
  },

  join(b) {
    const name = cleanName(b.name);
    const code = cleanCode(b.code);
    if (!name) fail('Pop your name in first.');
    if (code.length !== 4) fail('Game codes are 4 letters.');
    const room = rooms.get(code);
    if (!room) fail('No game with the code ' + code + '. Check it with your host.', 404);
    // same name as someone who's disconnected: take their seat back (e.g. switched phones)
    const same = people(room).find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (same) {
      if (same.bot) fail('There’s a bot called ' + same.name + ' in this game. Try another name.');
      if (online(room, same.id) && !same.left) fail('Someone called ' + same.name + ' is already in this game. Try another name.');
      same.token = token();
      same.left = false;
      same.name = name;
      hostGone(room);
      changed(room);
      return { code, token: same.token };
    }
    // asked to watch, or the game has already started (or is full): watch, and play from the next game
    if (b.watch || room.phase !== 'lobby' || active(room).length >= MAX_PLAYERS) {
      const w = { id: pidGen(), token: token(), name, next: false };
      room.watchers.push(w);
      changed(room);
      return { code, token: w.token, watching: true };
    }
    const p = { id: pidGen(), token: token(), name, words: [] };
    room.players.push(p);
    changed(room);
    return { code, token: p.token };
  },

  // switch between playing and watching. In the lobby it happens now; during a game a watcher
  // can ask to play from the next one (players stay seated until the game ends)
  watch(b) {
    const { room, me, watching } = auth(b);
    const play = !!b.play;
    if (room.phase === 'lobby') {
      if (play && watching) {
        if (active(room).length >= MAX_PLAYERS) fail('This game is full.');
        seat(room, me);
      } else if (!play && !watching) {
        room.players = room.players.filter((p) => p !== me);
        room.watchers.push({ id: me.id, token: me.token, name: me.name, next: false });
      }
    } else if (watching) me.next = play;
    else fail('You can switch to watching between games.');
    changed(room);
  },

  // the client asks this when its live stream drops, to tell "seat gone" from a network blip
  check(b) { auth(b); },

  settings(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    if (room.phase !== 'lobby') fail('Settings can only change in the lobby.');
    room.settings = R.cleanSettings(b.settings, room.settings);
    changed(room);
  },

  // bots stand in for friends when testing (host only, in the lobby)
  addBot(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    if (room.phase !== 'lobby') fail('Bots can only be added in the lobby.');
    if (active(room).length >= MAX_PLAYERS) fail('This game is full.');
    const taken = new Set(room.players.map((p) => p.name.toLowerCase()));
    let n = 1;
    while (taken.has('bot ' + n)) n++;
    room.players.push({ id: pidGen(), token: token(), name: 'Bot ' + n, words: [], bot: true, strength: 'normal' });
    changed(room);
  },

  botStrength(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    if (room.phase !== 'lobby') fail('Bots can only be changed in the lobby.');
    const bot = room.players.find((p) => p.bot && p.id === b.id);
    if (!bot) fail('That bot isn’t in this game.');
    if (!Object.hasOwn(R.BOT_PROFILES, b.strength)) fail('Bots can be easy, normal or hard.');
    bot.strength = b.strength;
    changed(room);
  },

  removeBot(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    if (room.phase !== 'lobby') fail('Bots can only be removed in the lobby.');
    room.players = room.players.filter((p) => !(p.bot && p.id === b.id));
    changed(room);
  },

  start(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    if (room.phase !== 'lobby') fail('The game has already started.');
    startGame(room);
    changed(room);
  },

  // a fresh game straight away: same settings, same players (plus watchers who asked to play)
  restart(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    needGame(room);
    startGame(room);
    changed(room);
  },

  flip(b) {
    const { room, me } = player(b);
    needGame(room);
    const g = room.game;
    if (g.over) fail('The game is over.');
    if (g.paused) fail('The game is paused.');
    if (!g.bag.length) fail('The bag is empty.');
    if (g.flipper !== me.id) fail('Not your turn to flip. ' + room.players.find((p) => p.id === g.flipper).name + ' is up.');
    doFlip(room, me.id);
    changed(room);
  },

  claim(b) {
    const { room, me } = player(b);
    needGame(room);
    const selected = Array.isArray(b.selected) ? b.selected.filter((x) => typeof x === 'string').slice(0, 20) : [];
    let res;
    try { res = R.resolveClaim(dict, room.settings, room.game, room.players, b.word, selected); }
    catch (e) {
      if (!(e instanceof R.RuleError)) throw e;
      // not in the word list, but otherwise a fine move: log it so the players can accept it
      if (e.notWord) {
        let ok = null;
        try { ok = R.resolveClaim(dict, room.settings, room.game, room.players, b.word, selected, { anyWord: true }); } catch {}
        if (ok) {
          R.noteRejected(room.game, me.id, me.name, ok);
          changed(room);
          fail(e.message + ' If everyone agrees it’s a word, pause and accept it.');
        }
      }
      fail(e.message);
    }
    const out = R.commit(room.game, room.players, me.id, res);
    R.endCheck(dict, room.settings, room.game, room.players);
    changed(room);
    return out;
  },

  // anyone can pause or resume; while paused nothing moves and the middle is hidden
  pause(b) {
    const { room, me } = player(b);
    needGame(room);
    const g = room.game;
    if (g.over || g.paused) return;
    g.paused = { pid: me.id, name: me.name, since: Date.now(), left: g.bag.length ? null : Math.max(0, endAt(room) - Date.now()) };
    changed(room);
  },

  // while paused, take back a claim everyone agrees shouldn't count
  undo(b) {
    const { room, me } = player(b);
    needGame(room);
    try { R.undoClaim(room.game, room.players, String(b.id || ''), me.name); }
    catch (e) { if (e instanceof R.RuleError) fail(e.message); throw e; }
    changed(room);
  },

  // while paused, count a word that was turned down for not being in the word list
  accept(b) {
    const { room, me } = player(b);
    needGame(room);
    try { R.acceptWord(room.game, room.players, String(b.id || ''), me.name); }
    catch (e) { if (e instanceof R.RuleError) fail(e.message); throw e; }
    changed(room);
  },

  resume(b) {
    const { room } = player(b);
    needGame(room);
    const g = room.game;
    if (!g.paused) return;
    if (g.paused.left != null) g.endAt = Date.now() + g.paused.left; // the end clock carries on where it stopped
    g.pausedMs = (g.pausedMs || 0) + (Date.now() - (g.paused.since || Date.now())); // bots' clocks skip the pause
    g.paused = null;
    g.lastAction = Date.now(); // auto-flip and bots start counting again from now
    R.endCheck(dict, room.settings, g, room.players); // an undo or accept may have left nothing to make
    changed(room);
  },

  end(b) {
    const { room, me } = player(b);
    needGame(room);
    const g = room.game;
    if (g.over) return;
    if (g.paused) fail('The game is paused.');
    if (g.bag.length) fail('There are still tiles in the bag.');
    g.over = true;
    g.endNote = '';
    g.log.unshift({ id: 'e' + g.nextWord, t: 'end', pid: me.id, name: me.name });
    changed(room);
  },

  lobby(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    room.phase = 'lobby';
    room.game = null;
    room.players = active(room);
    for (const p of room.players) p.words = [];
    for (const w of [...room.watchers]) if (w.next && room.players.length < MAX_PLAYERS) seat(room, w);
    changed(room);
  },

  leave(b) {
    const { room, me, watching } = auth(b);
    if (watching) room.watchers = room.watchers.filter((w) => w !== me);
    else if (room.phase === 'lobby') room.players = room.players.filter((p) => p !== me);
    else me.left = true; // their words stay on the table and can still be stolen
    if (!humans(room).length && !room.watchers.length) { rooms.delete(room.code); persist(); }
    else {
      hostGone(room);
      if (room.game && room.game.flipper === me.id) room.game.flipper = nextFlipper(room, me.id);
      changed(room);
    }
    for (const c of clients) if (c.code === room.code && c.pid === me.id) c.res.end();
  },
};

// ───────────────────────── bots (ported from the prototype): flip on their turn, call everyday words and steals
const BOT_FLIP_MS = 2200;
// Each bot's level (easy/normal/hard, set per bot in the lobby) is a profile in lib/rules.js: what it can
// make, its chance of ever noticing each word, and how long it takes to call one it noticed.
// What each bot has noticed lives in memory only (a restart gives them fresh eyes).
const botMemory = new WeakMap(); // bot player → { seed, seen }
const boardMoves = new WeakMap(); // game → { sig, moves }: every possible word, worked out once per board
function movesNow(room) {
  const g = room.game;
  const sig = g.pool.map((t) => t.id).join() + '/' + room.players.map((p) => p.words.map((w) => w.id).join()).join(';') + '/' + (g.banned || []).join();
  let c = boardMoves.get(g);
  if (!c || c.sig !== sig) boardMoves.set(g, (c = { sig, moves: R.botMoves(dict, room.settings, g, room.players) }));
  return c.moves;
}
const gameClock = (g, now) => now - (g.pausedMs || 0); // paused time doesn't count toward a bot's delay

function botTurn(room, now) {
  const g = room.game;
  const bots = room.players.filter((p) => p.bot && !p.left);
  if (!bots.length || !g.pool.length) return false;
  const moves = movesNow(room), clock = gameClock(g, now), ready = [];
  // every bot looks (so each one's sightings are timed from when the word appeared), then one calls
  for (const bot of bots) {
    let mem = botMemory.get(bot);
    if (!mem || mem.seed !== g.seed) botMemory.set(bot, (mem = { seed: g.seed, seen: new Map() }));
    const pick = R.botStep(mem, moves, R.BOT_PROFILES[bot.strength] || R.BOT_PROFILES.normal, clock);
    if (pick) ready.push({ bot, mem, move: pick.move });
  }
  if (!ready.length) return false;
  const { bot, mem, move } = ready[Math.floor(Math.random() * ready.length)]; // two bots ready at once: either may win
  R.commit(g, room.players, bot.id, move);
  R.botRest(mem, R.BOT_PROFILES[bot.strength] || R.BOT_PROFILES.normal, clock);
  R.endCheck(dict, room.settings, g, room.players);
  return true;
}

// ───────────────────────── clock: bots, auto-flip, absent flippers, old rooms
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (now - room.touched > ROOM_TTL && !connected(room)) { rooms.delete(room.code); persist(); continue; }
    const g = room.game;
    if (room.phase !== 'game' || !g || g.over || g.paused) continue;
    if (botTurn(room, now)) { changed(room); continue; }
    if (!g.bag.length) {
      if (now >= endAt(room)) {
        g.over = true;
        g.endNote = 'Time’s up: ' + endMs(room) / 1000 + ' seconds after the last tile was flipped.';
        changed(room);
      }
      continue;
    }
    const f = room.players.find((p) => p.id === g.flipper);
    if (f && f.bot && !f.left && now - g.lastAction > BOT_FLIP_MS) { doFlip(room, f.id); changed(room); continue; }
    const auto = room.settings.autoFlip;
    if (auto && now - g.lastAction > auto * 1000) { doFlip(room, g.flipper); changed(room); continue; }
    // the flipper has gone: pass the turn on so the game doesn't stall
    if (!f || f.left || (!online(room, f.id) && now - (f.offSince || 0) > AWAY_PASS && now - g.lastAction > AWAY_PASS)) {
      const next = nextFlipper(room, g.flipper);
      if (next !== g.flipper) { g.flipper = next; g.lastAction = now; changed(room); }
    }
  }
}, 500);

// keeps proxies from closing quiet streams
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25000);

// ───────────────────────── http
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function send(res, status, body) {
  const json = typeof body !== 'string';
  res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(json ? JSON.stringify(body) : body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024) { reject(new GameError('Too big.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new GameError('Bad request.')); } });
    req.on('error', reject);
  });
}

// Static files are kept in memory with a gzipped copy and an ETag, and re-read only when the file
// changes on disk. Browsers check back each visit (no-cache) and get a tiny 304 if nothing changed.
// Fonts never change under the same name, so browsers keep them for a year.
const fileCache = new Map(); // path → { mtime, type, body, gz, etag }
const ZIP = /^(text\/|image\/svg)/;
async function loadStatic(file) {
  const st = await fsp.stat(file);
  if (!st.isFile()) throw new Error('not a file');
  let f = fileCache.get(file);
  if (!f || f.mtime !== st.mtimeMs) {
    const body = await fsp.readFile(file);
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    f = { mtime: st.mtimeMs, type, body, gz: ZIP.test(type) ? zlib.gzipSync(body, { level: 9 }) : null, etag: etagOf(body) };
    fileCache.set(file, f);
  }
  return f;
}
const etagOf = (buf) => '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + '"';

function sendStatic(req, res, f, maxAge = 0) {
  const headers = { 'Content-Type': f.type, ETag: f.etag, 'Cache-Control': maxAge ? `public, max-age=${maxAge}, immutable` : 'no-cache' };
  if (f.gz) headers.Vary = 'Accept-Encoding';
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); return res.end(); }
  const zip = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (zip) headers['Content-Encoding'] = 'gzip';
  const body = zip ? f.gz : f.body;
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function serveFile(req, res, file) {
  let f;
  try { f = await loadStatic(file); } catch { return send(res, 404, 'Not found'); }
  sendStatic(req, res, f, file.includes(path.sep + 'fonts' + path.sep) ? 31536000 : 0);
}

// Invite links get their own link-preview title ("Join my Sahanagrams game · ABCD").
const invitePages = new Map(); // code → { from: index.html etag, page }
async function serveInvite(req, res, code) {
  let index;
  try { index = await loadStatic(path.join(PUBLIC_DIR, 'index.html')); } catch { return send(res, 404, 'Not found'); }
  let v = invitePages.get(code);
  if (!v || v.from !== index.etag) {
    const html = index.body.toString('utf8')
      .replace('<meta property="og:title" content="Sahanagrams">', `<meta property="og:title" content="Join my Sahanagrams game · ${code}">`)
      .replace('<meta property="og:url" content="https://sahanagrams.vaibhavramamoorthy.com/">', `<meta property="og:url" content="https://sahanagrams.vaibhavramamoorthy.com/${code}">`);
    const body = Buffer.from(html);
    v = { from: index.etag, page: { type: index.type, body, gz: zlib.gzipSync(body, { level: 9 }), etag: etagOf(body) } };
    invitePages.set(code, v);
    if (invitePages.size > 200) invitePages.delete(invitePages.keys().next().value);
  }
  sendStatic(req, res, v.page);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/events') {
      const { room, me } = auth({ code: url.searchParams.get('code'), token: url.searchParams.get('token') });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 1500\n\n');
      const c = { res, code: room.code, pid: me.id };
      const wasOnline = online(room, me.id);
      clients.add(c);
      if (wasOnline) sendTo(c, room, JSON.stringify(snapshot(room, isWatcher(room, me.id)))); else changed(room, false);
      req.on('close', () => {
        clients.delete(c);
        const r = rooms.get(c.code);
        const pl = r && people(r).find((x) => x.id === c.pid);
        if (pl && !online(r, pl.id)) { pl.offSince = Date.now(); changed(r, false); }
      });
      return;
    }
    const m = p.match(/^\/api\/(\w+)$/);
    if (m && req.method === 'POST') {
      if (!Object.hasOwn(ACTIONS, m[1])) return send(res, 404, { error: 'Unknown action.' });
      const out = ACTIONS[m[1]](await readJson(req));
      return send(res, 200, out || { ok: true });
    }
    if (p === '/healthz') return send(res, 200, 'ok');
    // the page itself, at / and at /ABCD invite links
    if (p === '/') return serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
    const inv = p.match(/^\/([A-Za-z]{4})\/?$/);
    if (inv) return serveInvite(req, res, inv[1].toUpperCase());
    const file = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (file.startsWith(PUBLIC_DIR + path.sep)) return serveFile(req, res, file);
    send(res, 404, 'Not found');
  } catch (e) {
    if (e instanceof GameError) return send(res, e.status || 400, { error: e.message });
    console.error(e);
    send(res, 500, { error: 'Something went wrong.' });
  }
});
server.listen(PORT, () => console.log(`Sahanagrams on :${PORT} · state in ${STATE_DIR}`));
