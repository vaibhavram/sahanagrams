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
import { DatabaseSync } from 'node:sqlite';
import * as R from './lib/rules.js';
import { openStore, lineupOf } from './lib/store.js';
import { badName, usernameProblem } from './lib/names.js';
import { botSlots, BOT_NAMES } from './lib/botaccounts.js';
import { ELO_VERSION } from './lib/elo.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const STATE_DIR = process.env.STATE_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(ROOT, 'state');
const STATE_FILE = path.join(STATE_DIR, 'rooms.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
// A fingerprint of the page code (everything in public/). Open pages are told it, and reload between
// games when a deploy changes it, so nobody keeps running old page code against a new server.
const APP_VERSION = process.env.APP_VERSION || (() => { // (APP_VERSION: tests pretend to deploy new page code)
  const h = crypto.createHash('sha1');
  const walk = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const fp = path.join(dir, f.name); if (f.isDirectory()) walk(fp); else h.update(f.name).update(fs.readFileSync(fp)); } };
  walk(PUBLIC_DIR);
  return h.digest('hex').slice(0, 12);
})();
const MAX_PLAYERS = 6; // seats; anyone past that watches
const ROOM_TTL = 12 * 3600e3;    // rooms nobody has touched for this long are dropped
const AWAY_PASS = 8000;          // an offline flipper loses the turn after this long
// Rated bot accounts in rooms (Vaibhav, 2026-12-03; see "bot accounts in rooms" below). Tests shorten these.
const FILL_MS = Number(process.env.FILL_MS) || 20000;        // a public lobby alone this long gets 2 bots…
const FILL_JITTER = FILL_MS / 2;                             // …each at a random time after that
const HOUSE_GRACE = Number(process.env.HOUSE_GRACE_MS) || 12000; // house games go once nobody's looked at the home screen for this long
const HOUSE_RANGE = [800, 1600];   // the house games' bot ratings, spread evenly across this (±100 at random)
const HOUSE_GAMES = [2, 4];        // how many house games at a time, at random (Vaibhav: so it doesn't look so obviously bots)
const HOUSE_BOTS = [2, 5];         // bots in each, at random
const ORPHAN_MS = 5 * 60e3;                                  // a room with bot accounts and no person here this long is dropped
fs.mkdirSync(STATE_DIR, { recursive: true });

// ───────────────────────── accounts, stats and telemetry (lib/store.js)
const store = openStore(path.join(STATE_DIR, 'sahanagrams.db'));
store.prune();
setInterval(() => store.prune(), 6 * 3600e3).unref();
// Word definitions (data/defs.db, built from Open English WordNet by scripts/build_defs.py), read-only
// and opened on the first lookup. A form WordNet lacks (RAINS) points at its base form (RAIN).
let defsDb = null;
function define(word) {
  if (!defsDb) defsDb = new DatabaseSync(path.join(ROOT, 'data', 'defs.db'), { readOnly: true });
  const row = defsDb.prepare('SELECT base, senses FROM defs WHERE word = ?').get(word);
  if (!row) return { word, base: null, senses: [] };
  const senses = row.senses ?? defsDb.prepare('SELECT senses FROM defs WHERE word = ?').get(row.base)?.senses;
  return { word, base: row.base === word ? null : row.base, senses: senses ? JSON.parse(senses).map(([pos, def]) => ({ pos, def })) : [] };
}
// Sign in with Google. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to turn it on; the URLs can be
// pointed at a stand-in for tests. Only the Google account id (sub) is kept, never an email.
const GOOGLE = {
  id: process.env.GOOGLE_CLIENT_ID || '', secret: process.env.GOOGLE_CLIENT_SECRET || '',
  authUrl: process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
};
const ADMIN_KEY = process.env.ADMIN_KEY || '';
// The site's address (Vaibhav moved it from the subdomain, 2026-12-01). Pages asked for at the old
// address redirect here, so old invite links keep working. The API and live updates aren't redirected,
// so a game already open on the old address carries on until it's reloaded.
const SITE = 'https://sahanagrams.com';
const OLD_HOSTS = new Set(['sahanagrams.vaibhavramamoorthy.com']); // GET /admin/report?key=… (off unless set)
// telemetry never gets in the way of a game
function track(type, info) { try { store.track(type, info); } catch (e) { console.error('track failed', e.message); } }
const newGameId = () => 'g' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'); // unique, sorts by time

// At most `max` calls per key (an IP) per window.
function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(now);
    hits.delete(key); hits.set(key, recent);
    if (hits.size > 5000) hits.delete(hits.keys().next().value);
    return ok;
  };
}
const [CREATE_MAX, CREATE_SECS] = (process.env.CREATE_LIMIT || '10/600').split('/').map(Number); // rooms per IP per 10 min
const createLimit = limiter(CREATE_MAX, CREATE_SECS * 1000);
const errorLimit = limiter(20, 3600e3); // browser error reports per IP per hour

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
// room = { code, hostId, settings, public, phase:'lobby'|'game', players:[{id,token,name,words,left,offSince,userId}],
//          watchers:[{id,token,name,next,userId}], kicked:[{token,userId,name}], game, touched }.
//          Watchers see everything but can't play; next = they want a seat in the next game.
//          userId: a signed-in person's account (their name is their username). public: listed on the home page.
const rooms = new Map();
try {
  for (const r of JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))) if (Date.now() - r.touched < ROOM_TTL) rooms.set(r.code, r);
  console.log(`Restored ${rooms.size} rooms from ${STATE_FILE}`);
} catch { /* first run */ }
for (const r of rooms.values()) {
  R.upgradeGame(r.game);
  r.watchers ||= [];
  r.kicked ||= [];
  if (r.game && !r.game.id) r.game.id = newGameId(); // games saved before game ids existed
  if (r.game && r.game.over) r.game.recorded = true; // finished before results were recorded
  r.settings = R.cleanSettings(r.settings, r.settings); // the fixed rules, whatever the room was saved with
  for (const p of r.players) p.offSince = Date.now(); // nobody is connected yet
  // time the server was down (a deploy) counts like a pause: the end clock, auto-flip and bots
  // carry on where they were instead of firing the moment it's back
  const g = r.game, gap = r.savedAt ? Math.max(0, Date.now() - r.savedAt) : 0;
  if (g && !g.over && !g.paused && gap) {
    if (g.endAt) g.endAt += gap;
    g.lastAction = (g.lastAction || Date.now()) + gap;
    g.pausedMs = (g.pausedMs || 0) + gap;
  }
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
  try { await fsp.writeFile(tmp, roomsJson()); await fsp.rename(tmp, STATE_FILE); }
  catch (e) { console.error('save failed', e); }
  finally { saving = false; }
}
// savedAt: when the server went down, so the downtime can be skipped like a pause (see loading above)
function roomsJson() { const now = Date.now(); for (const r of rooms.values()) r.savedAt = now; return JSON.stringify([...rooms.values()]); }
function saveAndExit() {
  // tell every open page first, so players see "updating" instead of moves failing
  for (const c of clients) try { c.write('event: restarting\ndata: {}\n\n'); } catch {}
  try { fs.writeFileSync(STATE_FILE + '.tmp', roomsJson()); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); }
  catch (e) { console.error('save failed', e); }
  try { store.close(); } catch {}
  for (const c of clients) try { c.end(); } catch {}
  setTimeout(() => process.exit(0), 150); // a moment for the notices to go out
  server.close(() => process.exit(0));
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

const clients = new Set(); // { write, end, code, pid }
// A dropped stream gets a grace period before its person counts as offline (perf audit, 2026-12-04): Railway
// ends every stream at 15 minutes and phones blip, and the page is back within a couple of seconds, so
// nobody's card should dim and no flip turn should skip them meanwhile. "code|pid" → timer.
const GRACE_MS = Number(process.env.GRACE_MS) || 5000;
const linger = new Map();
const lingerKey = (code, pid) => code + '|' + pid;
const isBot = (room, pid) => room.players.some((p) => p.id === pid && p.bot);
const online = (room, pid) => isBot(room, pid) || linger.has(lingerKey(room.code, pid)) || [...clients].some((c) => c.code === room.code && c.pid === pid);
const connected = (room) => [...clients].some((c) => c.code === room.code) || [...linger.keys()].some((k) => k.startsWith(room.code + '|'));
const active = (room) => room.players.filter((p) => !p.left);
const humans = (room) => active(room).filter((p) => !p.bot);
const people = (room) => [...room.players, ...room.watchers];
const isWatcher = (room, pid) => room.watchers.some((w) => w.id === pid);

// What every player in a room sees. It's the same for everyone except "me", so it's built and
// turned into JSON once per change, not once per player. Undo-only details stay on the server.
// forWatchers: watchers can look at word histories any time, players only while paused or at the end,
// so only watchers' copy carries them during play.
// Emoji reactions to words (Vaibhav, 2026-12-02): g.reacts = { wid: { clap|wow|heart|angry: [pid, ...] } }.
// Kept by word id for the whole game: a stolen word keeps its reactions (shown on its play-by-play line and
// in word histories), and the word made from it starts with none.
const REACTS = ['clap', 'wow', 'heart', 'angry'];
// any word made this game: on the table, in the word histories, or in the play by play
const wordInGame = (room, wid) => room.players.some((p) => p.words.some((w) => w.id === wid))
  || !!(room.game.origins && room.game.origins[wid]) || room.game.log.some((e) => e.wid === wid);
const reactLimit = limiter(20, 10e3); // per person: plenty for real use, not for spamming everyone's screen
// in-game chat (Vaibhav, 2026-12-05): messages from players and watchers, kept with the game in memory (and rooms.json)
// only, never in the database or a past game's archive; the last CHAT_KEEP, each up to CHAT_MAX characters
const CHAT_MAX = 200, CHAT_KEEP = 100, RX_KEEP = 60, TRY_KEEP = 60;
// A word someone tried that didn't count for a reason nobody can accept away (letters not in the middle, too short…),
// for the chat (Vaibhav, 2026-12-05): { at, pid, name, word, why }. Those the word list or steal rules turned down go
// in the play by play instead, where they can be accepted. Offensive words aren't shown.
function noteTry(g, me, word, msg) {
  word = String(word || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 20);
  if (!word || badName(word) || /paused|over|Type a word/.test(msg)) return;
  const miss = /^The middle is missing (.*) for /.exec(msg);
  const why = miss ? 'the middle is missing ' + miss[1]
    : /^Words need at least/.test(msg) ? 'too short'
    : /^Can’t make/.test(msg) ? 'can’t be made from the middle or the table'
    : msg.replace(/\.$/, '').replace(/^[A-Z](?=[a-z’ ])/, (c) => c.toLowerCase());
  g.tries = (g.tries || []).filter((t) => !(t.pid === me.id && t.word === word)); // saying it again moves it down
  g.tries.push({ at: Date.now(), pid: me.id, name: me.name, word, why });
  if (g.tries.length > TRY_KEEP) g.tries.splice(0, g.tries.length - TRY_KEEP);
}
const chatLimit = limiter(8, 10e3);

function snapshot(room, forWatchers = false) {
  const g = room.game;
  const on = new Set();
  for (const c of clients) if (c.code === room.code) on.add(c.pid);
  for (const k of linger.keys()) if (k.startsWith(room.code + '|')) on.add(k.slice(room.code.length + 1));
  return {
    code: room.code,
    hostId: room.hostId,
    public: !!room.public,
    auto: !!room.auto,
    phase: room.phase,
    settings: room.settings,
    players: room.players.map((p) => ({ id: p.id, name: p.name, words: p.words, left: !!p.left, bot: !!p.bot, acct: !!p.acct, strength: p.bot && !p.acct ? p.strength || 'normal' : undefined, online: !!p.bot || on.has(p.id) })),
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
      reacts: g.reacts || {}, // { wid: { clap: [pid, ...], ... } }, every word made this game
      chat: g.chat || [],     // [{ id, at, pid, name, watcher, text }], oldest first
      tries: g.tries || [],   // words tried that couldn't count (noteTry), for the chat
      rxLog: g.rxLog || [],   // reactions in the order they were added: [{ at, pid, wid, emoji, word }] (the chat shows them)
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
  if (g && c.layoutSeed !== g.seed) { c.write(`event: layout\ndata: ${layoutJson(g)}\n\n`); c.layoutSeed = g.seed; }
  c.write(`data: {"me":${JSON.stringify(c.pid)},${body.slice(1)}\n\n`);
}

// Sends the new state to everyone in the room. save=false for changes that only matter on screen
// (someone connecting or dropping off), which don't need writing to disk.
function changed(room, save = true) {
  room.touched = Date.now();
  if (room.game && room.game.over && !room.game.recorded) { room.game.recorded = true; gameOver(room); }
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
  if (!me && room.kicked.some((k) => k.token === body.token)) fail('The host removed you from this game.', 403);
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
  // with bots, one search of the board serves the missed-word list, the end check and the bots' next tick
  const moves = room.players.some((p) => p.bot && !p.left) ? movesNow(room) : null;
  R.noteChances(dict, room.settings, g, room.players, moves);
  R.endCheck(dict, room.settings, g, room.players, moves);
}

function hostGone(room) {
  if (room.auto) return; // a house game has no host until it starts
  if (room.players.some((p) => p.id === room.hostId && !p.left) || room.watchers.some((w) => w.id === room.hostId)) return;
  const next = humans(room)[0] || room.watchers[0];
  if (next) room.hostId = next.id;
}

// a watcher takes a seat (the same id and token, so their browser carries on)
function seat(room, w) {
  room.watchers = room.watchers.filter((x) => x !== w);
  room.players.push({ id: w.id, token: w.token, name: w.name, words: [], offSince: w.offSince, userId: w.userId });
}

// a new game with everyone still here, plus watchers who asked to play next
function startGame(room) {
  abandoned(room);
  room.players = active(room);
  for (const w of [...room.watchers]) if (w.next && room.players.length < MAX_PLAYERS) seat(room, w);
  if (room.players.length < 2) fail('You need at least one friend (or a bot) to start.');
  for (const p of room.players) p.words = [];
  room.game = R.newGame(room.settings);
  const g = room.game;
  g.flipper = room.players.some((p) => p.id === room.hostId) ? room.hostId : room.players[0].id;
  g.startedAt = Date.now();
  g.id = newGameId();
  const bots = room.players.filter((p) => p.bot).length;
  g.lineup = lineupOf(room.players.length - bots, bots);
  room.phase = 'game';
  try { store.gameStarted(gameRow(room)); } catch (e) { console.error('dim_games failed', e.message); }
  gameEvent(room, 'game_start', { userid: uidOfPid(room, room.hostId) });
}

// ───────────────────────── game data (lib/store.js): dim_game_events, dim_games, dim_game_players, dim_users
const uidOfPid = (room, pid) => { const p = people(room).find((x) => x.id === pid); return (p && p.userId) || null; }; // a bot account's too
// one row of dim_game_events; logging never gets in the way of a game
function gameEvent(room, name, f = {}) {
  const g = room.game;
  if (!g || !g.id) return;
  try { store.gameEvent({ gameid: g.id, code: room.code, name, ...f }); } catch (e) { console.error('game event failed', e.message); }
}
// a word played or turned down. who: the player; stolen: [{ pid, text }], the words it takes
function wordEvent(room, name, who, word, stolen) {
  gameEvent(room, name, {
    userid: (who && who.userId) || null, isBot: !!(who && who.bot), word,
    source: stolen.length ? 'steal' : 'center_pool',
    sourceWords: stolen.length ? stolen.map((x) => x.text) : null,
    sourceOwners: stolen.length ? stolen.map((x) => uidOfPid(room, x.pid)) : null,
  });
  // a person's first-ever play of a word is a debut (bots' plays don't count)
  if (name === 'word_played' && who && !who.bot && room.game && room.game.id) {
    try { store.noteDebut(word, Date.now(), room.game.id, stolen.map((x) => x.text), who.userId || null); } catch (e) { console.error('debut failed', e.message); }
  }
}
// the dim_games columns known from the start
function gameRow(room) {
  const g = room.game, ps = room.players, st = room.settings;
  const bots = ps.filter((p) => p.bot).length;
  return {
    gameid: g.id, room_code: room.code, started_at: g.startedAt || null, lineup: g.lineup || lineupOf(ps.length - bots, bots),
    is_public: room.public ? 1 : 0, host_userid: uidOfPid(room, room.hostId),
    word_list: st.wordList, min_word_length: st.minLen, block_plurals_tenses: st.blockInfl ? 1 : 0, block_related_forms: st.blockRelated ? 1 : 0,
    bag: st.bag, auto_flip_s: st.autoFlip, end_after_s: st.endAfter,
    num_players: ps.length, num_signed_in: ps.filter((p) => !p.bot && p.userId).length, num_guests: ps.filter((p) => !p.bot && !p.userId).length, num_bots: bots,
  };
}

// a game left unfinished (restart, back to the lobby, or everyone gone): dim_games says so; no results
function abandoned(room) {
  const g = room.game;
  if (!g || g.over || !g.id || g.abandoned) return;
  g.abandoned = true;
  try { store.gameAbandoned({ ...gameRow(room), ended_at: Date.now() }); } catch (e) { console.error('dim_games failed', e.message); }
  gameEvent(room, 'game_end');
}

// A game just ended: dim_games, one dim_game_players row per seat, the signed-in players' dim_users
// stats, and the game_end event. Words count net of undos; a best steal must take someone else's word.
function gameOver(room) {
  const g = room.game;
  if (!g.id) return;
  const ps = room.players;
  const pts = (p) => p.words.reduce((a, w) => a + w.text.length - 2, 0);
  const undone = new Set(g.undone || []);
  const made = Object.entries(g.origins || {}).filter(([wid]) => !undone.has(wid)).map(([, o]) => o);
  const longestOf = (words) => words.reduce((best, w) => (w.text.length > best.length ? w.text : best), '') || null;
  const seats = ps.map((p, i) => {
    const mine = made.filter((o) => o.pid === p.id);
    let best = null;
    for (const o of mine) {
      if (!o.from.some((f) => f.pid !== p.id)) continue; // extending your own word isn't a steal
      const sw = R.swing(p.id, o.word.length - 2, o.from);
      if (!best || sw > best.sw) best = { o, sw };
    }
    return {
      seat: i + 1, userid: p.userId || null, is_bot: p.bot ? 1 : 0, bot_level: p.bot && !p.acct ? p.strength || 'normal' : null, // bot accounts have no level, only bot_skill
      bot_skill: p.bot ? botProfileOf(p).skill : null,
      place: 1 + ps.filter((o) => pts(o) > pts(p)).length, score: pts(p), words_played: mine.length, longest_word: longestOf(p.words),
      left_early: p.left ? 1 : 0,
      // for the results popup (Vaibhav, 2026-12-03): the name shown in that game (guests' too) and the words on
      // their table at the end, in the order they sit there
      name: p.name, final_words: JSON.stringify(p.words.map((w) => w.text)),
      best_steal_from: best ? JSON.stringify(best.o.from.map((f) => f.text)) : null, best_steal_word: best ? best.o.word : null, best_steal_swing: best ? best.sw : null,
    };
  });
  const firsts = seats.filter((x) => x.place === 1);
  const tie = firsts.length > 1;
  try {
    store.gameFinished({
      ...gameRow(room), ended_at: Date.now(), end_reason: g.endHow === 'timer' || g.endHow === 'manual' ? g.endHow : 'no_words',
      winner_userid: tie ? null : firsts[0] ? firsts[0].userid : null, is_tie: tie ? 1 : 0,
      words_played: made.length, longest_word: longestOf(ps.flatMap((p) => p.words)),
    }, seats, botRating);
  } catch (e) { console.error('recording the game failed', e); }
  // its end screen, as watchers see it, for /game/<gameid> (30 days); uids says who sat where, for "(you)"
  try {
    const endedAt = Date.now();
    const uids = Object.fromEntries(ps.filter((p) => p.userId && !p.bot).map((p) => [p.id, p.userId]));
    const snap = snapshot(room, true);
    delete snap.game.chat; delete snap.game.rxLog; delete snap.game.tries; // chat stays with the live game only
    store.archiveGame(g.id, endedAt, { ...snap, gameid: g.id, startedAt: g.startedAt || null, endedAt, uids });
  } catch (e) { console.error('archiving the game failed', e); }
  gameEvent(room, 'game_end', { userid: g.endHow === 'manual' ? g.endedBy || null : null });
}

// The name someone plays under: a signed-in person's username, or the guest name they typed,
// which can't be offensive or someone's username.
function nameFor(b, ctx) {
  if (ctx.user && ctx.user.id) return ctx.user.username;
  const name = cleanName(b.name);
  if (!name) fail('Pop your name in first.');
  if (badName(name)) fail('Please pick a different name.');
  if (store.usernameTaken(name)) fail('That’s someone’s username. Sign in if it’s yours, or pick another name.');
  return name;
}
const uidOf = (ctx) => (ctx.user && ctx.user.id) || null;
const isKicked = (room, ctx, name) => room.kicked.some((k) => (uidOf(ctx) ? k.userId === uidOf(ctx) : k.name === name.toLowerCase()));
const VIA = new Set(['code', 'link', 'public']);

// someone leaves (or is removed): watchers and lobby players go; in a game their words stay on the table
function removePerson(room, me, watching, kicked = false) {
  if (!watching && room.phase === 'game' && room.game && !room.game.over) gameEvent(room, kicked ? 'player_kicked' : 'player_leave', { userid: me.userId || null });
  if (watching) room.watchers = room.watchers.filter((w) => w !== me);
  else if (room.phase === 'lobby') room.players = room.players.filter((p) => p !== me);
  else me.left = true;
  if (!humans(room).length && !room.watchers.length) { abandoned(room); rooms.delete(room.code); persist(); }
  else {
    hostGone(room);
    if (room.game && room.game.flipper === me.id) room.game.flipper = nextFlipper(room, me.id);
    changed(room);
  }
  for (const c of clients) if (c.code === room.code && c.pid === me.id) c.end();
  dropLinger(room.code, me.id);
}

// the first person into a house game (playing or watching) becomes its host, with the lobby's usual controls
// (Vaibhav, 2026-12-04; it used to start by itself 5 s after someone joined)
function claimHouse(room, person) {
  if (!room.auto || room.phase !== 'lobby') return;
  room.auto = false;
  room.hostId = person.id;
}

// ───────────────────────── actions: body → result. Each one ends with changed(room).
const ACTIONS = {
  create(b, ctx) {
    const name = nameFor(b, ctx);
    const pub = !!(b.settings && b.settings.public);
    if (pub && !uidOf(ctx)) fail('Sign in to start a public game.', 403);
    if (!createLimit(ctx.ip)) fail('You’ve started a lot of games just now. Try again in a few minutes.', 429);
    const code = makeCode();
    const p = { id: pidGen(), token: token(), name, words: [], userId: uidOf(ctx) || undefined };
    const room = { code, hostId: p.id, settings: R.cleanSettings(b.settings), public: pub, phase: 'lobby', players: [p], watchers: [], kicked: [], game: null, touched: Date.now() };
    rooms.set(code, room);
    track('room_create', { code, uid: uidOf(ctx), public: pub });
    changed(room);
    return { code, token: p.token };
  },

  join(b, ctx) {
    const code = cleanCode(b.code);
    if (code.length !== 4) fail('Game codes are 4 letters.');
    const name = nameFor(b, ctx);
    const room = rooms.get(code);
    if (!room) fail('No game with the code ' + code + '. Check it with your host.', 404);
    if (isKicked(room, ctx, name)) fail('The host removed you from this game.', 403);
    const uid = uidOf(ctx);
    track('room_join', { code, uid, via: VIA.has(b.via) ? b.via : 'code', watch: !!b.watch });
    // a signed-in person's own seat (on another device, say), or a guest with the same name as someone
    // who's disconnected: take that seat back. Nobody can take a signed-in player's seat by name.
    const same = (uid && people(room).find((p) => p.userId === uid)) || people(room).find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (same) {
      if (same.bot) fail('There’s a bot called ' + same.name + ' in this game. Try another name.');
      if (same.userId !== (uid || undefined) && (same.userId || uid)) fail('Someone called ' + same.name + ' is already in this game. Try another name.');
      if (!uid && online(room, same.id) && !same.left) fail('Someone called ' + same.name + ' is already in this game. Try another name.');
      if (room.phase === 'game' && room.game && !room.game.over && room.players.includes(same)) gameEvent(room, 'player_rejoin', { userid: same.userId || null });
      same.token = token();
      same.left = false;
      same.name = name;
      hostGone(room);
      changed(room);
      return { code, token: same.token };
    }
    // asked to watch, or the game has already started (or is full): watch, and play from the next game
    if (b.watch || room.phase !== 'lobby' || active(room).length >= MAX_PLAYERS) {
      const w = { id: pidGen(), token: token(), name, next: false, userId: uid || undefined };
      room.watchers.push(w);
      claimHouse(room, w);
      if (room.phase === 'game' && room.game && !room.game.over) gameEvent(room, 'watcher_join', { userid: w.userId || null });
      changed(room);
      return { code, token: w.token, watching: true };
    }
    const p = { id: pidGen(), token: token(), name, words: [], userId: uid || undefined };
    room.players.push(p);
    claimHouse(room, p);
    changed(room);
    return { code, token: p.token };
  },

  // the host removes someone (players or watchers, in the lobby or mid-game). They can't come back:
  // signed in, by account; as a guest, by name. Mid-game their words stay on the table, like leaving.
  kick(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    const them = people(room).find((p) => p.id === b.id && !p.left);
    if (!them || them.bot) fail('They’re not in this game.');
    if (them === me) fail('You can’t remove yourself. Leave instead.');
    room.kicked = [...room.kicked, { token: them.token, userId: them.userId || null, name: them.name.toLowerCase() }].slice(-50);
    them.token = token(); // their browser's token stops working
    if (room.phase !== 'game') track('kick', { code: room.code, phase: room.phase });
    removePerson(room, them, isWatcher(room, them.id), true);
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
        room.watchers.push({ id: me.id, token: me.token, name: me.name, next: false, userId: me.userId });
      }
    } else if (watching) me.next = play;
    else fail('You can switch to watching between games.');
    changed(room);
  },

  // the client asks this when its live stream drops, to tell "seat gone" from a network blip
  check(b) { auth(b); },

  settings(b, ctx) {
    const { room, me } = auth(b);
    needHost(room, me);
    if (room.phase !== 'lobby') fail('Settings can only change in the lobby.');
    const pub = !!(b.settings && b.settings.public);
    if (pub && !room.public && !uidOf(ctx)) fail('Sign in to make a game public.', 403);
    room.public = pub;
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
    if (bot.acct) fail('That bot plays at its own level.');
    if (!Object.hasOwn(R.BOT_PROFILES, b.strength)) fail('Bots can be easy, normal or hard.');
    bot.strength = b.strength;
    changed(room);
  },

  // the host removes a bot: in the lobby it goes; mid-game it's like leaving (its words stay, its turn passes on;
  // Vaibhav, 2026-12-04: hosts can remove bots mid-game too)
  removeBot(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    const bot = room.players.find((p) => p.bot && p.id === b.id && !p.left);
    if (!bot) fail('That bot isn’t in this game.');
    removePerson(room, bot, false, true);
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
    try { res = R.resolveClaim(dict, room.settings, room.game, room.players, b.word, selected, { pid: me.id }); }
    catch (e) {
      if (!(e instanceof R.RuleError)) throw e;
      // not in the word list, but otherwise a fine move: log it so the players can accept it
      // turned down only by the word list or the steal rules, but otherwise a fine move: log it in the
      // play by play so the players can accept it
      let rej = null, why = 'list', note;
      if (e.notWord) { try { rej = R.resolveClaim(dict, room.settings, room.game, room.players, b.word, selected, { anyWord: true, ignoreForm: true, pid: me.id }); } catch {} }
      else if (e.form) { rej = e.claim; why = 'form'; note = e.note; }
      if (rej) {
        R.noteRejected(room.game, me.id, me.name, rej, why, note);
        const from = rej.chosen.map((c) => ({ pid: c.pid, text: c.w.text }));
        wordEvent(room, 'word_rejected', me, rej.word, from);
        changed(room);
        fail(e.message + (why === 'form' ? ' If everyone agrees it should count, pause and accept it.' : ' If everyone agrees it’s a word, pause and accept it.'));
      }
      // not a word AND not makeable: say what's really wrong with it (the letters), as if it were a word
      let reason = e.message;
      if (e.notWord) { try { R.resolveClaim(dict, room.settings, room.game, room.players, b.word, selected, { anyWord: true, ignoreForm: true, pid: me.id }); } catch (x) { if (x instanceof R.RuleError) reason = x.message; } }
      noteTry(room.game, me, b.word, reason);
      changed(room);
      fail(e.message);
    }
    const out = R.commit(room.game, room.players, me.id, res);
    wordEvent(room, 'word_played', me, res.word, res.chosen.map((c) => ({ pid: c.pid, text: c.w.text })));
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
    const entry = room.game.log.find((e) => e.id === String(b.id || ''));
    try { R.undoClaim(room.game, room.players, String(b.id || ''), me.name); }
    catch (e) { if (e instanceof R.RuleError) fail(e.message); throw e; }
    (room.game.undone || (room.game.undone = [])).push(entry.wid); // undone words don't count in the game's results
    gameEvent(room, 'word_undo', { userid: me.userId || null, word: entry.word, wordOwner: uidOfPid(room, entry.pid) });
    try { store.undoDebut(entry.word, room.game.id); } catch (e) { console.error('debut undo failed', e.message); }
    changed(room);
  },

  // while paused, count a guess that was turned down by the word list or the steal rules
  accept(b) {
    const { room, me } = player(b);
    needGame(room);
    const entry = room.game.log.find((e) => e.id === String(b.id || ''));
    try { R.acceptWord(room.game, room.players, String(b.id || ''), me.name); }
    catch (e) { if (e instanceof R.RuleError) fail(e.message); throw e; }
    gameEvent(room, 'word_approve', { userid: me.userId || null, word: entry.word, wordOwner: uidOfPid(room, entry.pid) });
    wordEvent(room, 'word_played', room.players.find((p) => p.id === entry.pid), entry.word, entry.stolen.map((x) => ({ pid: x.pid, text: x.text })));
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
    g.endHow = 'manual';
    g.endedBy = me.userId || null;
    g.endNote = '';
    g.log.unshift({ id: 'e' + g.nextWord, t: 'end', at: Date.now(), pid: me.id, name: me.name });
    changed(room);
  },

  lobby(b) {
    const { room, me } = auth(b);
    needHost(room, me);
    abandoned(room);
    room.phase = 'lobby';
    room.game = null;
    room.players = active(room);
    for (const p of room.players) p.words = [];
    for (const w of [...room.watchers]) if (w.next && room.players.length < MAX_PLAYERS) seat(room, w);
    changed(room);
  },

  leave(b) {
    const { room, me, watching } = auth(b);
    if (room.phase !== 'game') track('leave', { code: room.code, uid: me.userId || null, watching });
    removePerson(room, me, watching); // mid-game, their words stay on the table and can still be stolen
  },

  // ── accounts
  me(b, ctx) {
    const u = ctx.user;
    return { google: !!GOOGLE.id, user: u && u.id ? { username: u.username, stats: store.stats(u.id) } : null, pending: !!(u && u.pending) };
  },
  // signed in with Google for the first time: pick the username everyone will see
  username(b, ctx) {
    if (!ctx.user || !ctx.user.pending) fail('Sign in with Google first.', 403);
    const u = String(b.username || '').trim();
    const problem = usernameProblem(u);
    if (problem) fail(problem);
    if (store.usernameTaken(u)) fail('That username is taken. Try another.');
    let user;
    try { user = store.createUser(ctx.user.sub, u); } catch { fail('That username is taken. Try another.'); }
    track('signup', { uid: user.id });
    return { username: u };
  },

  // ── public rooms for the home page: hosts who are here, games not yet over
  // a word's definition (for the word history popup); any word, since it's only shown for words on the table
  define(b) {
    const word = String(b.word || '').toUpperCase();
    if (!/^[A-Z]{2,30}$/.test(word)) fail('That’s not a word.');
    return define(word);
  },

  // react to a word on the table, or take the reaction back (on: false). Players and watchers alike.
  react(b) {
    const { room, me } = auth(b);
    needGame(room);
    const g = room.game;
    if (!REACTS.includes(b.emoji)) fail('Unknown reaction.');
    if (typeof b.wid !== 'string' || !wordInGame(room, b.wid)) fail('That word isn’t in this game.');
    if (!reactLimit(room.code + ':' + me.id)) fail('Easy there! Try again in a moment.', 429);
    const r = ((g.reacts ||= {})[b.wid] ||= {});
    const list = (r[b.emoji] ||= []);
    const on = b.on === undefined ? !list.includes(me.id) : !!b.on;
    const was = list.includes(me.id);
    if (on && !was) list.push(me.id);
    if (!on) r[b.emoji] = list.filter((id) => id !== me.id);
    // the chat's line for it: added in order, gone again if taken back
    if (on && !was) {
      (g.rxLog ||= []).push({ at: Date.now(), pid: me.id, wid: b.wid, emoji: b.emoji, word: (g.origins && g.origins[b.wid] && g.origins[b.wid].word) || '' });
      if (g.rxLog.length > RX_KEEP) g.rxLog.splice(0, g.rxLog.length - RX_KEEP);
    }
    if (!on && was && g.rxLog) g.rxLog = g.rxLog.filter((x) => !(x.pid === me.id && x.wid === b.wid && x.emoji === b.emoji));
    if (!r[b.emoji].length) delete r[b.emoji];
    if (!Object.keys(r).length) delete g.reacts[b.wid];
    changed(room);
    return { ok: true, on };
  },

  // a chat message, from anyone playing or watching, during the game or on its end screen
  chat(b) {
    const { room, me, watching } = auth(b);
    needGame(room);
    const text = String(b.text ?? '').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX);
    if (!text) fail('Type a message first.');
    if (!chatLimit(room.code + ':' + me.id)) fail('Easy there! Try again in a moment.', 429);
    const g = room.game;
    g.nextChat = (g.nextChat || 0) + 1;
    (g.chat ||= []).push({ id: 'c' + g.nextChat, at: Date.now(), pid: me.id, name: me.name, watcher: watching || undefined, text });
    if (g.chat.length > CHAT_KEEP) g.chat.splice(0, g.chat.length - CHAT_KEEP);
    changed(room);
    return { ok: true };
  },

  publicRooms() {
    homeSeen = Date.now();
    houseGames();
    const list = [];
    for (const r of rooms.values()) {
      if (!r.public || (!r.auto && !online(r, r.hostId)) || (r.game && r.game.over)) continue;
      const ps = active(r);
      const host = people(r).find((p) => p.id === r.hostId);
      list.push({
        code: r.code, host: host ? host.name : '', phase: r.phase,
        players: ps.map((p) => p.name), bots: ps.filter((p) => p.bot).length, botNames: ps.filter((p) => p.bot).map((p) => p.name),
        // each player with their rating (Vaibhav, 2026-12-03): signed-in people and bot accounts have one (null
        // until a person's first rated game); guests and unnamed bots don't
        roster: ps.map((p) => ({ name: p.name, bot: !!p.bot, guest: !p.bot && !p.userId, rating: p.userId ? store.ratingOf(p.userId) : null })),
        seats: MAX_PLAYERS, watchers: r.watchers.length, house: !!r.auto,
        open: r.phase === 'lobby' && ps.length < MAX_PLAYERS,
        settings: { bag: r.settings.bag, autoFlip: r.settings.autoFlip },
      });
    }
    list.sort((a, b) => b.open - a.open || a.house - b.house || b.players.length - a.players.length); // people's games before house games
    return { rooms: list.slice(0, 30), ...homeExtras() };
  },

  // A past game (Vaibhav, 2026-12-03; anyone with the link): its end screen for 30 days, then what's kept for
  // good (standings, scores, rating changes, final words). me: the viewer's seat, if they played in it.
  pastGame(b, ctx) {
    const id = String(b.gameid || '');
    if (!/^g[a-z0-9]{6,24}$/.test(id)) fail('We couldn’t find that game.', 404);
    const uid = uidOf(ctx);
    const state = store.archivedGame(id);
    if (state) {
      const me = uid ? Object.keys(state.uids || {}).find((pid) => state.uids[pid] === uid) || null : null;
      delete state.uids;
      return { archived: { ...state, me } };
    }
    const summary = store.gameSummary(id);
    if (!summary) fail('We couldn’t find that game.', 404);
    for (const sx of summary.seats) { sx.me = !!uid && sx.userid === uid; delete sx.userid; }
    return { summary };
  },

  // something went wrong in a browser
  clientError(b, ctx) {
    if (!errorLimit(ctx.ip)) return;
    track('client_error', { msg: String(b.msg || '').slice(0, 300), src: String(b.src || '').slice(0, 200), line: Number(b.line) || null });
  },
};

// ───────────────────────── bot accounts in rooms (Vaibhav, 2026-12-03). The rated bot accounts
// (lib/botaccounts.js) join rooms as players { bot, acct, userId, skill, name: their username }; an account
// is in one room at a time. Two ways in:
//  1. Filling: a person's public lobby with nobody else in it for FILL_MS gets 2 bots near the host's
//     rating, at random times after that (room.fill). Once per room; someone joining stops the rest.
//  2. House games: when someone's on the home screen and no house game is waiting, 2 to 4 public lobbies of
//     2 to 5 bots each appear (ratings spread across HOUSE_RANGE; room.auto, no host). The first person to join
//     or watch one becomes its host (claimHouse) and starts it when they like. Unjoined house games go once nobody
//     has looked at the home screen for HOUSE_GRACE (its list is checked every 4 s).
let homeSeen = Date.now(); // the last time anyone's home screen asked for the open games
// the home screen's Debuts card (Vaibhav, 2026-12-03): the last 5 words played for the first time, and how
// many words have been played in all. Worked out at most once a second, however many home screens ask.
let extras = { at: 0 };
const homeExtras = () => {
  if (Date.now() - extras.at > 1000) {
    try { extras = { at: Date.now(), debuts: store.recentDebuts(5), wordsPlayed: store.wordsPlayed() }; } catch (e) { console.error('debuts failed', e.message); }
  }
  return { debuts: extras.debuts || [], wordsPlayed: extras.wordsPlayed || 0 };
};
const acctsInUse = () => new Set([...rooms.values()].flatMap((r) => r.players.filter((p) => p.acct && !p.left).map((p) => p.userId)));
// n free bot accounts near a rating: the closest few, picked at random so the same two don't always come
function pickBots(target, n, used = acctsInUse()) {
  const free = store.bots().filter((b) => !used.has(b.id)).sort((a, b) => Math.abs(a.rating - target) - Math.abs(b.rating - target));
  const out = [];
  while (out.length < n && free.length) out.push(free.splice(Math.floor(Math.random() * Math.min(3, free.length)), 1)[0]);
  for (const b of out) used.add(b.id);
  return out;
}
const acctPlayer = (b) => ({ id: pidGen(), token: token(), name: b.username, words: [], bot: true, acct: true, userId: b.id, skill: b.skill });

function houseGames() {
  // there are always house games to join, even beside people's games (Vaibhav, 2026-12-03): a new batch once
  // none is left waiting (they're all joined, or gone)
  const open = [...rooms.values()].some((r) => r.auto && r.phase === 'lobby' && active(r).length < MAX_PLAYERS);
  if (open) return;
  const used = acctsInUse();
  const between = ([lo, hi]) => lo + Math.floor(Math.random() * (hi - lo + 1));
  const n = between(HOUSE_GAMES);
  for (let i = 0; i < n; i++) {
    const target = HOUSE_RANGE[0] + ((HOUSE_RANGE[1] - HOUSE_RANGE[0]) * i) / (n - 1) + (Math.random() * 200 - 100);
    const bots = pickBots(target, between(HOUSE_BOTS), used);
    if (bots.length < 2) break;
    const code = makeCode();
    rooms.set(code, { code, hostId: null, auto: true, settings: R.cleanSettings({}), public: true, phase: 'lobby',
      players: bots.map(acctPlayer), watchers: [], kicked: [], game: null, touched: Date.now() });
  }
  persist();
}

// once a clock tick, for rooms in the lobby
function lobbyTick(room, now) {
  if (room.auto) {
    if (!humans(room).length && !room.watchers.length && now - homeSeen > HOUSE_GRACE) { rooms.delete(room.code); persist(); }
    return;
  }
  // filling a person's public lobby
  const alone = room.public && active(room).length === 1 && online(room, room.hostId);
  if (!room.fill) {
    if (alone) room.fill = { due: [now + FILL_MS + Math.random() * FILL_JITTER] };
    return;
  }
  const f = room.fill;
  if (!f.due.length) return;
  if (!room.public || humans(room).length > 1) { f.due = []; return; } // someone came, or it went private
  if (now < f.due[0]) return;
  f.due.shift();
  if (active(room).length >= MAX_PLAYERS || !online(room, room.hostId)) return;
  const host = room.players.find((p) => p.id === room.hostId);
  const st = host && host.userId ? store.stats(host.userId) : null;
  const [b] = pickBots((st && st.rating) || 1200, 1);
  if (!b) return;
  room.players.push(acctPlayer(b));
  if (f.due.length === 0 && !f.second) { f.second = true; f.due.push(now + Math.random() * FILL_JITTER); }
  changed(room);
}

// a bot's settings: its skill (0 to 1, for matchmaking later) if it has one, else its level (easy/normal/hard)
const botProfileOf = (bot) => R.botProfile(typeof bot.skill === 'number' ? bot.skill : bot.strength || 'normal');

// ───────────────────────── bots (ported from the prototype): flip on their turn, call everyday words and steals
const BOT_FLIP_MS = Number(process.env.BOT_FLIP_MS) || 2200; // tests shorten it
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
    const pick = R.botStep(mem, moves, botProfileOf(bot), clock);
    if (pick) ready.push({ bot, mem, move: pick.move });
  }
  if (!ready.length) return false;
  const { bot, mem, move } = ready[Math.floor(Math.random() * ready.length)]; // two bots ready at once: either may win
  R.commit(g, room.players, bot.id, move);
  wordEvent(room, 'word_played', bot, move.word, move.chosen.map((c) => ({ pid: c.pid, text: c.w.text })));
  R.botRest(mem, botProfileOf(bot), clock);
  R.endCheck(dict, room.settings, g, room.players);
  return true;
}

// What's going on right now, for scripts/deploy.sh to wait for a quiet moment. Only counts, no codes or names.
// A game counts while it's being played (paused too) and at least one person in it is connected.
function status() {
  let games = 0, players = 0, lobbies = 0;
  for (const room of rooms.values()) {
    const here = room.players.filter((p) => !isBot(room, p.id) && !p.left && online(room, p.id)).length;
    if (!here) continue;
    if (room.phase === 'game' && room.game && !room.game.over) { games++; players += here; } else lobbies++;
  }
  return { version: APP_VERSION, games, players, lobbies };
}

// ───────────────────────── word list changes made by hand (Vaibhav picks them from the undo/accept lists)
// data/word-overrides.json: { "add": [words], "remove": [words], "allowSteals": ["RAIN>RAINS"], "blockSteals": ["COVE>COVER"] }
R.applyOverrides(dict, R.loadOverrides(path.join(ROOT, 'data', 'word-overrides.json')));

// ───────────────────────── ratings: a bot's fixed rating comes from its skill (or, for games stored before
// skills were, its level); games from before ratings existed are rated on startup, oldest first
const botRating = (skill, level) => R.botElo(typeof skill === 'number' ? skill : level || 'normal');
// the rated bot accounts (lib/botaccounts.js): any that don't exist yet are made, each at the skill its
// starting rating maps to; a bot in a room with a userId and a skill plays as that account
const debutsFilled = store.backfillDebuts(); // once: every word's first play so far, from the play-by-play events
if (debutsFilled) console.log('Found', debutsFilled, 'debuts in the play by play');
const madeBots = store.ensureBots(botSlots().map((b) => ({ ...b, skill: R.skillForElo(b.elo) })), BOT_NAMES, (n) => !usernameProblem(n));
if (madeBots) console.log('Made', madeBots, 'bot accounts');
// a new rating formula (ELO_VERSION) replays every game with it
if (store.needsRating() || store.meta('elo_version') !== ELO_VERSION) {
  console.log('Rated', store.rateAll(botRating), 'finished games with', ELO_VERSION);
  store.setMeta('elo_version', ELO_VERSION);
}

// ───────────────────────── clock: bots, auto-flip, absent flippers, old rooms
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (now - room.touched > ROOM_TTL && !connected(room)) { abandoned(room); rooms.delete(room.code); persist(); continue; }
    // a room with bot accounts and nobody here for a while goes, so the bots are free for other games
    if (room.players.some((p) => p.acct) && !room.auto) {
      if (connected(room)) room.emptySince = null;
      else if (!room.emptySince) room.emptySince = now;
      else if (now - room.emptySince > ORPHAN_MS) { abandoned(room); rooms.delete(room.code); persist(); continue; }
    }
    if (room.phase === 'lobby') { lobbyTick(room, now); continue; }
    const g = room.game;
    if (room.phase !== 'game' || !g || g.over || g.paused) continue;
    if (botTurn(room, now)) { changed(room); continue; }
    if (!g.bag.length) {
      if (now >= endAt(room)) {
        g.over = true;
        g.endHow = 'timer';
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
}, Number(process.env.CLOCK_MS) || 500); // tests speed it up

// keeps proxies from closing quiet streams
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000);

// Live streams (perf audit, 2026-12-04). Gzipped when the browser accepts it (each message flushed at once;
// about 5× less data), and ended by the server after a random 10–14 minutes, before Railway's 15-minute cut,
// so the people in a game don't all drop at the same moment. The page is told to come straight back.
const SSE_CYCLE_MS = Number(process.env.SSE_CYCLE_MS) || 600000;
function openStream(req, res) {
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) });
  let out = res;
  if (gzip) {
    out = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH, level: 6, memLevel: 6, windowBits: 14 });
    out.pipe(res);
    out.on('error', () => res.destroy());
  }
  const c = { write: (s) => { if (!out.writableEnded) out.write(s); }, end: () => { if (!out.writableEnded) out.end(); } };
  c.cycle = setTimeout(() => { c.write('retry: 250\nevent: reconnect\ndata: {}\n\n'); c.end(); }, SSE_CYCLE_MS * (1 + 0.4 * Math.random()));
  return c;
}
function dropLinger(code, pid) {
  const k = lingerKey(code, pid);
  if (linger.has(k)) { clearTimeout(linger.get(k)); linger.delete(k); }
}

// ───────────────────────── http
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function send(res, status, body) {
  const json = typeof body !== 'string';
  res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-App-Version': APP_VERSION });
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
      .replace(`<meta property="og:url" content="${SITE}/">`, `<meta property="og:url" content="${SITE}/${code}">`);
    const body = Buffer.from(html);
    v = { from: index.etag, page: { type: index.type, body, gz: zlib.gzipSync(body, { level: 9 }), etag: etagOf(body) } };
    invitePages.set(code, v);
    if (invitePages.size > 200) invitePages.delete(invitePages.keys().next().value);
  }
  sendStatic(req, res, v.page);
}

// ───────────────────────── sign in with Google (OAuth 2.0 authorization code flow, scope openid only)
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => {
  const i = c.indexOf('=');
  return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
}));
const httpsOf = (req) => (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const originOf = (req) => process.env.PUBLIC_URL || (httpsOf(req) ? 'https' : 'http') + '://' + req.headers.host;
const cookie = (req, name, value, maxAge) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` + (httpsOf(req) ? '; Secure' : '');
const ipOf = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[\w\-/]*$/.test(n) ? n : '/');
function redirect(res, to, setCookies = []) {
  res.writeHead(302, { Location: to, 'Set-Cookie': setCookies, 'Cache-Control': 'no-store' });
  res.end();
}

async function googleStart(req, res, url) {
  if (!GOOGLE.id) return send(res, 404, 'Sign in isn’t set up.');
  const state = crypto.randomBytes(16).toString('hex');
  const next = safeNext(url.searchParams.get('next'));
  const q = new URLSearchParams({ client_id: GOOGLE.id, redirect_uri: originOf(req) + '/auth/google/callback', response_type: 'code', scope: 'openid', state, prompt: 'select_account' });
  redirect(res, GOOGLE.authUrl + '?' + q, [cookie(req, 'sg_oauth', state + ' ' + next, 600)]);
}

async function googleDone(req, res, url) {
  const [state, next] = (cookies(req).sg_oauth || '').split(' ');
  const clear = cookie(req, 'sg_oauth', '', 0);
  if (!GOOGLE.id || !state || url.searchParams.get('state') !== state || !url.searchParams.get('code')) return redirect(res, '/?signin=failed', [clear]);
  let sub = null;
  try {
    const r = await fetch(GOOGLE.tokenUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: url.searchParams.get('code'), client_id: GOOGLE.id, client_secret: GOOGLE.secret, redirect_uri: originOf(req) + '/auth/google/callback', grant_type: 'authorization_code' }),
    });
    const t = await r.json();
    // the ID token comes straight from Google over HTTPS, so its claims can be read without checking the signature
    const claims = JSON.parse(Buffer.from(String(t.id_token).split('.')[1], 'base64url').toString());
    if (claims.aud === GOOGLE.id && /^(https:\/\/)?accounts\.google\.com$/.test(claims.iss) && claims.exp * 1000 > Date.now() && claims.sub) sub = String(claims.sub);
  } catch (e) { console.error('google sign-in failed', e.message); }
  if (!sub) return redirect(res, '/?signin=failed', [clear]);
  const tok = store.newSession(sub);
  const who = store.session(tok);
  track('signin', { uid: who.id || null, new: !!who.pending });
  redirect(res, safeNext(next), [clear, cookie(req, 'sg_session', tok, 180 * 86400)]);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (OLD_HOSTS.has(String(req.headers.host || '').toLowerCase()) && req.method === 'GET' && !/^\/(api\/|events$|healthz$)/.test(p)) {
    res.writeHead(301, { Location: SITE + req.url });
    return res.end();
  }
  try {
    if (p === '/events') {
      const { room, me } = auth({ code: url.searchParams.get('code'), token: url.searchParams.get('token') });
      const c = Object.assign(openStream(req, res), { code: room.code, pid: me.id });
      c.write(`retry: 1500\nevent: hello\ndata: {"v":"${APP_VERSION}"}\n\n`);
      const wasOnline = online(room, me.id); // back within the grace period: nothing changed for anyone else
      dropLinger(room.code, me.id);
      clients.add(c);
      if (wasOnline) sendTo(c, room, JSON.stringify(snapshot(room, isWatcher(room, me.id)))); else changed(room, false);
      req.on('close', () => {
        clients.delete(c);
        clearTimeout(c.cycle);
        c.end();
        if ([...clients].some((x) => x.code === c.code && x.pid === c.pid)) return; // still open in another tab
        dropLinger(c.code, c.pid);
        const k = lingerKey(c.code, c.pid);
        linger.set(k, setTimeout(() => {
          linger.delete(k);
          const r = rooms.get(c.code);
          const pl = r && people(r).find((x) => x.id === c.pid);
          if (pl && !online(r, pl.id)) { pl.offSince = Date.now() - GRACE_MS; changed(r, false); }
        }, GRACE_MS));
      });
      return;
    }
    const m = p.match(/^\/api\/(\w+)$/);
    if (m && req.method === 'POST') {
      if (m[1] === 'logout') {
        store.endSession(cookies(req).sg_session);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': cookie(req, 'sg_session', '', 0), 'Cache-Control': 'no-store' });
        return res.end('{"ok":true}');
      }
      if (!Object.hasOwn(ACTIONS, m[1])) return send(res, 404, { error: 'Unknown action.' });
      const ctx = { user: store.session(cookies(req).sg_session), ip: ipOf(req) };
      const out = ACTIONS[m[1]](await readJson(req), ctx);
      return send(res, 200, out || { ok: true });
    }
    if (p === '/auth/google') return googleStart(req, res, url);
    if (p === '/auth/google/callback') return googleDone(req, res, url);
    if (p === '/admin/report') {
      const key = Buffer.from(String(url.searchParams.get('key') || ''));
      if (!ADMIN_KEY || key.length !== Buffer.byteLength(ADMIN_KEY) || !crypto.timingSafeEqual(key, Buffer.from(ADMIN_KEY))) return send(res, 404, 'Not found');
      return send(res, 200, store.report(Number(url.searchParams.get('days')) || 30));
    }
    if (p === '/healthz') return send(res, 200, 'ok');
    if (p === '/status') return send(res, 200, status());
    // the page itself, at / and at /ABCD invite links
    if (p === '/') return serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
    if (p === '/privacy' || p === '/terms') return serveFile(req, res, path.join(PUBLIC_DIR, p.slice(1) + '.html'));
    if (/^\/game\/g[a-z0-9]{6,24}\/?$/.test(p)) return serveFile(req, res, path.join(PUBLIC_DIR, 'index.html')); // a past game
    const inv = p.match(/^\/([A-Za-z]{4})\/?$/);
    if (inv) return serveInvite(req, res, inv[1].toUpperCase());
    const file = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (file.startsWith(PUBLIC_DIR + path.sep)) return serveFile(req, res, file);
    send(res, 404, 'Not found');
  } catch (e) {
    if (e instanceof GameError) return send(res, e.status || 400, { error: e.message });
    console.error(e);
    track('server_error', { msg: String(e && e.message).slice(0, 300), path: p });
    send(res, 500, { error: 'Something went wrong.' });
  }
});
server.listen(PORT, () => console.log(`Sahanagrams on :${PORT} · state in ${STATE_DIR}`));
