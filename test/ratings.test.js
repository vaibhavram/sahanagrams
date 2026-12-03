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
  assert.ok(Math.abs(out[0] - 1216) < 1e-9);
  const left = E.rate([{ rating: 1200, score: -Infinity, k: 32 }, { rating: 1200, score: 0, k: 32 }]);
  assert.ok(left[0] < 1200 && left[1] > 1200);
  assert.equal(E.kFor(0), 48);
  assert.equal(E.kFor(E.PROVISIONAL), 24);
});

test('finished games rate signed-in players; guests and abandoned games don’t count; a replay gives the same ratings', () => {
  const store = fresh();
  const a = store.createUser('g-a', 'Ada').id, b = store.createUser('g-b', 'Bea').id;
  // Ada beats a Normal bot: up from 1200 by 48 × (1 − 0.5)
  game(store, [{ userid: a, score: 10 }, { is_bot: 1, bot_level: 'normal', bot_skill: 0.5, score: 3 }]);
  assert.equal(store.stats(a).rating, 1224);
  assert.equal(store.stats(a).rated_games, 1);
  // a guest doesn't count: Ada vs Bea only (Bea new at 1200, Ada 1224); Bea wins
  game(store, [{ userid: a, score: 2 }, { userid: b, score: 9 }, { score: 20 }]);
  const ra = store.stats(a).rating, rb = store.stats(b).rating;
  assert.ok(rb > 1200 && ra < 1224, `${ra} ${rb}`);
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
  assert.equal(store.stats(a).rating, 1176); // lost to a Normal bot (no skill stored: rated by its level, 1200)
});
