// People's ratings (ELO): each finished game rates its signed-in players against each other and the bots.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../lib/store.js';
import * as E from '../lib/elo.js';

// a stand-in for botElo: skill 0 → 400, 0.5 → 1200, 1 → 2000 (by level when no skill was stored)
const botRating = (skill, level) => (typeof skill === 'number' ? 400 + skill * 1600 : { easy: 424, normal: 1200, hard: 2401 }[level]);
let n = 0;
const game = (store, seats, extra = {}) => {
  const gameid = 'g' + ++n;
  store.gameFinished({ gameid, room_code: 'ABCD', started_at: n * 1000, ended_at: n * 1000 + 500, end_reason: 'no_words', lineup: 'mixed', ...extra },
    seats.map((x, i) => ({ seat: i + 1, userid: null, is_bot: 0, bot_level: null, place: 1, score: 0, words_played: 0, longest_word: null, left_early: 0, ...x })), botRating);
  return gameid;
};
const fresh = () => openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sg-elo-')), 'db.sqlite'));

test('rating maths: bots never move, leaving early loses to everyone, newcomers move faster', () => {
  const out = E.rate([{ rating: 1200, score: 10, k: 32 }, { rating: 1200, score: 4, fixed: true }]);
  assert.equal(out[1], 1200);
  assert.ok(Math.abs(out[0] - (1200 + 16 * E.margin(10, 4, 0))) < 1e-9);
  // margin of victory: narrow wins count less than decisive ones; favourites winning big are damped; draws and leavers count 1
  assert.ok(E.margin(12, 11, 0) < 0.4 && E.margin(31, 11, 0) > 1.1 && E.margin(31, 3, 0) > E.margin(31, 11, 0));
  assert.ok(E.margin(31, 3, 800) < E.margin(31, 3, 0) * 0.75);
  assert.equal(E.margin(31, 3, -800), E.margin(31, 3, 0)); // an upset isn't damped
  assert.equal(E.margin(5, 5, 0), 1);
  assert.equal(E.margin(5, -Infinity, 0), 1);
  const left = E.rate([{ rating: 1200, score: -Infinity, k: 32 }, { rating: 1200, score: 0, k: 32 }]);
  assert.ok(left[0] < 1200 && left[1] > 1200);
  assert.equal(E.kFor(0), 128);
  assert.equal(E.kFor(E.PROVISIONAL), 32);
  assert.equal(E.kForBot(0), 48);
  assert.equal(E.kForBot(E.PROVISIONAL), 24);
});

test('finished games rate signed-in players; guests and abandoned games don’t count; a replay gives the same ratings', () => {
  const store = fresh();
  const a = store.createUser('g-a', 'Ada').id, b = store.createUser('g-b', 'Bea').id;
  // Ada beats a Normal bot 10–3: up from 1200 by 128 × (1 − 0.5) × the margin factor
  game(store, [{ userid: a, score: 10 }, { is_bot: 1, bot_level: 'normal', bot_skill: 0.5, score: 3 }]);
  const won = Math.round(1200 + 64 * E.margin(10, 3, 0));
  assert.equal(store.stats(a).rating, won);
  assert.equal(store.stats(a).rated_games, 1);
  // a guest doesn't count: Ada vs Bea only (Bea new at 1200, Ada 1224); Bea wins
  game(store, [{ userid: a, score: 2 }, { userid: b, score: 9 }, { score: 20 }]);
  const ra = store.stats(a).rating, rb = store.stats(b).rating;
  assert.ok(rb > 1200 && ra < won, `${ra} ${rb}`);
  // a game with only a guest and one person: not rated
  game(store, [{ userid: a, score: 5 }, { score: 1 }]);
  assert.equal(store.stats(a).rated_games, 2);
  // an abandoned game isn't rated, even by a replay (it's stored without seats, as the server does)
  store.gameAbandoned({ gameid: 'gx', room_code: 'ABCD', started_at: 99000, ended_at: 99500, lineup: 'humans' });
  // Bea leaves early with the higher score: still a loss
  game(store, [{ userid: a, score: 1 }, { userid: b, score: 30, left_early: 1 }]);
  assert.ok(store.stats(a).rating > ra);
  // a replay from scratch gives the same ratings
  const before = { a: store.stats(a).rating, b: store.stats(b).rating };
  assert.equal(store.rateAll(botRating), 3);
  assert.deepEqual({ a: store.stats(a).rating, b: store.stats(b).rating }, before);
  assert.equal(store.needsRating(), false);
  const rep = store.report(30);
  assert.deepEqual(rep.ratings.map((r) => r.username), before.a >= before.b ? ['Ada', 'Bea'] : ['Bea', 'Ada']);
});

test('a database from before ratings gets the new columns, and its old games are rated by a replay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-elo-old-'));
  const file = path.join(dir, 'db.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE dim_game_players (gameid TEXT NOT NULL, seat INTEGER NOT NULL, userid INTEGER, is_bot INTEGER NOT NULL, bot_level TEXT,
    place INTEGER, score INTEGER, words_played INTEGER, longest_word TEXT, left_early INTEGER,
    best_steal_from TEXT, best_steal_word TEXT, best_steal_swing INTEGER, PRIMARY KEY (gameid, seat))`);
  old.close();
  const store = openStore(file);
  const a = store.createUser('g-a', 'Ada').id;
  const db = new DatabaseSync(file);
  db.exec(`INSERT INTO dim_games (gameid, room_code, started_at, ended_at, end_reason, lineup) VALUES ('old1', 'ABCD', 1, 2, 'timer', 'bots')`);
  db.exec(`INSERT INTO dim_game_players (gameid, seat, userid, is_bot, bot_level, score, left_early) VALUES ('old1', 1, ${a}, 0, NULL, 9, 0), ('old1', 2, NULL, 1, 'normal', 12, 0)`);
  db.close();
  assert.equal(store.needsRating(), true);
  assert.equal(store.rateAll(botRating), 1);
  assert.equal(store.stats(a).rating, Math.round(1200 - 64 * E.margin(12, 9, 0))); // lost 9–12 to a Normal bot (no skill stored: rated by its level, 1200)
});

test('bot accounts: 2 at every 100 from 400 to 2400, made once, rated only against people', async () => {
  const { botSlots, BOT_NAMES, botSub } = await import('../lib/botaccounts.js');
  const { usernameProblem } = await import('../lib/names.js');
  const store = fresh();
  // a person already holds the first bot name: that bot takes the next one
  const a = store.createUser('g-a', BOT_NAMES[0]).id;
  const slots = botSlots().map((b) => ({ ...b, skill: (b.elo - 400) / 2000 }));
  assert.equal(slots.length, 42);
  assert.equal(store.ensureBots(slots, BOT_NAMES, (x) => !usernameProblem(x)), 42);
  assert.equal(store.ensureBots(slots, BOT_NAMES), 0); // idempotent
  const bots = store.bots();
  assert.equal(bots.length, 42);
  assert.deepEqual([...new Set(bots.map((b) => b.start))], Array.from({ length: 21 }, (_, i) => 400 + 100 * i));
  assert.equal(new Set(bots.map((b) => b.username.toLowerCase())).size, 42);
  assert.ok(!bots.some((b) => b.username === BOT_NAMES[0]));
  for (const b of bots) { assert.equal(b.rating, b.start); assert.equal(b.games, 0); assert.equal(usernameProblem(b.username), ''); }
  for (const n of BOT_NAMES) assert.equal(usernameProblem(n), '', n);
  assert.equal(store.usernameTaken(bots[5].username), true); // nobody can sign up as one
  assert.equal(store.report(30).users, 1); // bots aren't counted as users

  const at = (elo, i = 0) => bots.filter((b) => b.start === elo)[i];
  const rated = (id) => store.bots().find((b) => b.id === id);
  // Ada (1200) beats the 1200 bot account: she moves by her K (128), the bot by its smaller one (48)
  const b12 = at(1200);
  game(store, [{ userid: a, score: 10 }, { userid: b12.id, is_bot: 1, bot_skill: b12.skill, score: 4 }]);
  assert.equal(store.stats(a).rating, Math.round(1200 + 64 * E.margin(10, 4, 0)));
  assert.ok(Math.abs(rated(b12.id).rating - (1200 - 24 * E.margin(10, 4, 0))) < 1e-9);
  assert.equal(rated(b12.id).games, 1);
  // bot account vs bot account, and vs an unnamed bot: nothing moves, but the games are looked at
  const b20 = at(2000), b4 = at(400);
  game(store, [{ userid: b20.id, is_bot: 1, bot_skill: b20.skill, score: 1 }, { userid: b4.id, is_bot: 1, bot_skill: b4.skill, score: 30 },
    { is_bot: 1, bot_level: 'normal', bot_skill: 0.5, score: 50 }], { lineup: 'bots' });
  assert.equal(rated(b20.id).rating, 2000);
  assert.equal(rated(b4.id).rating, 400);
  assert.equal(store.needsRating(), false);
  // Ada with two bot accounts: each bot's K goes on Ada alone, not on the other bot
  const r0 = store.stats(a).rating;
  game(store, [{ userid: a, score: 0 }, { userid: b20.id, is_bot: 1, bot_skill: b20.skill, score: 9 }, { userid: b4.id, is_bot: 1, bot_skill: b4.skill, score: 5 }]);
  const e20 = E.expected(2000, r0), e4 = E.expected(400, r0);
  assert.ok(Math.abs(rated(b20.id).rating - (2000 + 48 * E.margin(9, 0, 2000 - r0) * (1 - e20))) <= 1);
  assert.ok(Math.abs(rated(b4.id).rating - (400 + 48 * E.margin(5, 0, 400 - r0) * (1 - e4))) <= 1);
  assert.ok(store.stats(a).rating < r0);
  // a replay starts bots from their starting rating again and gets the same answer
  const snap = store.bots().map((b) => [b.username, b.rating]);
  store.rateAll(botRating);
  assert.deepEqual(store.bots().map((b) => [b.username, b.rating]), snap);
  assert.deepEqual(store.report(30).bots.map((b) => b.username).sort(), [b4.username, b12.username, b20.username].sort());
  assert.ok(!store.report(30).ratings.some((r) => bots.some((b) => b.username === r.username)));
  assert.equal(botSub('1100a'), 'bot:1100a');
});

test('bot accounts’ seats from before have their stray level cleared on startup', async () => {
  const { botSlots, BOT_NAMES } = await import('../lib/botaccounts.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-lvl-'));
  const file = path.join(dir, 'db.sqlite');
  let store = openStore(file);
  store.ensureBots(botSlots().slice(0, 1).map((b) => ({ ...b, skill: 0.2 })), BOT_NAMES);
  const bot = store.bots()[0];
  const a = store.createUser('g-a', 'Ada').id;
  const id = game(store, [{ userid: a, score: 5 }, { userid: bot.id, is_bot: 1, bot_level: 'normal', bot_skill: 0.2, score: 2 },
    { is_bot: 1, bot_level: 'hard', bot_skill: 0.75, score: 9 }]);
  store.close();
  store = openStore(file);
  const levels = store.db.prepare('SELECT bot_level FROM dim_game_players WHERE gameid = ? ORDER BY seat').all(id).map((r) => r.bot_level);
  assert.deepEqual(levels, [null, null, 'hard']); // an unnamed bot keeps its level
});

test('the rating formula’s version is kept with the data, so a new one can be replayed', () => {
  const store = fresh();
  assert.equal(store.meta('elo_version'), null);
  store.setMeta('elo_version', E.ELO_VERSION);
  store.setMeta('elo_version', E.ELO_VERSION);
  assert.equal(store.meta('elo_version'), E.ELO_VERSION);
});
