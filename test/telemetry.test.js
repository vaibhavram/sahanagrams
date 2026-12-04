// The game data tables: dim_game_events (what happened), dim_games (one row per game),
// dim_game_players (one row per seat) and dim_users (each signed-in player's stats by lineup).
// Real games on a real server, then the server's database is read directly.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, api, stateOf, fakeGoogle, googleEnv, signIn, sleep } from './helpers.js';
import { findMove, findSteal, findNonWord } from './e2e/browser.js';
import { openStore } from '../lib/store.js';

let server, fake, db, guest, state;
const as = (cookie) => api(server.base, cookie);
before(async () => {
  fake = await fakeGoogle();
  server = await startServer({ ...googleEnv(fake), BOT_FLIP_MS: '50', CLOCK_MS: '60' });
  db = new DatabaseSync(path.join(server.dir, 'sahanagrams.db'));
  guest = as();
  state = stateOf(server.base);
});
after(() => { db.close(); server.stop(); fake.stop(); });

const rows = (sql, ...a) => db.prepare(sql).all(...a);
const row = (sql, ...a) => db.prepare(sql).get(...a);
async function account(username) {
  const cookie = await signIn(server.base, fake, 'g-' + username);
  const me = as(cookie);
  await me('username', { username });
  return { post: me, id: row('SELECT userid FROM dim_users WHERE username = ?', username).userid };
}
// flips (by whichever of these players is up) until check(state) is true; bots flip for themselves
async function until(code, tokens, check) {
  for (let i = 0; i < 600; i++) {
    const s = await state(code, tokens[0]);
    if (await check(s)) return s;
    if (s.game.over || !s.game.bagLeft) return null;
    let flipped = false;
    for (const t of tokens) if ((await guest('flip', { code, token: t })).status === 200) { flipped = true; break; }
    if (!flipped) await sleep(100);
  }
  return null;
}
// flips everything that's left, then ends the game if it hasn't ended by itself; returns how it ended
async function finish(code, tokens) {
  await until(code, tokens, (s) => s.game.over || !s.game.bagLeft);
  const over = (await state(code, tokens[0])).game.over;
  if (!over) assert.equal((await guest('end', { code, token: tokens[0] })).status, 200);
  await sleep(100);
  return over ? 'no_words' : 'manual';
}
const gameIdOf = (code) => row('SELECT gameid FROM dim_games WHERE room_code = ? ORDER BY started_at DESC', code).gameid;

test('a humans game: every word played, a steal, reject → approve → undo, someone leaving, and the end', async () => {
  const ada = await account('Ada'), bea = await account('Bea'), cy = await account('Cyd');
  const c = await ada.post('create', { settings: { bag: 'half' } });
  const code = c.code;
  const tb = (await bea.post('join', { code })).token, tc = (await cy.post('join', { code })).token, tg = (await guest('join', { name: 'Gus', code })).token;
  await ada.post('start', { code, token: c.token });
  const tokens = [c.token, tb, tc, tg];
  const gameid = gameIdOf(code);

  // early on: the guest tries a made-up word; Bea approves it (paused), then Ada undoes it
  let s = await until(code, tokens, (x) => x.game.pool.length >= 4 && findNonWord(x));
  const nonWord = findNonWord(s);
  assert.equal((await guest('claim', { code, token: tg, word: nonWord, selected: [] })).status, 400);
  await ada.post('pause', { code, token: c.token });
  s = await state(code, c.token);
  const rej = s.game.log.find((e) => e.t === 'rejected' && e.word === nonWord);
  assert.ok(rej, 'the made-up word was turned down as not a word');
  assert.equal((await bea.post('accept', { code, token: tb, id: rej.id })).status, 200);
  s = await state(code, c.token);
  const made = s.game.log.find((e) => e.t === 'claim' && e.word === nonWord);
  assert.equal((await ada.post('undo', { code, token: c.token, id: made.id })).status, 200);
  await ada.post('resume', { code, token: c.token });
  // Cyd leaves mid-game
  await cy.post('leave', { code, token: tc });
  const playing = [c.token, tb, tg];

  // Ada makes a word from the middle; Bea steals it
  let m = null;
  await until(code, playing, (x) => (m = findMove(x, { poolOnly: true })));
  assert.ok(m, 'a word turned up');
  assert.equal((await ada.post('claim', { code, token: c.token, word: m.word, selected: [] })).status, 200);
  let st = null;
  await until(code, playing, (x) => { const w = x.players.find((p) => p.name === 'Ada').words[0]; return w && (st = findSteal(x, w)); });
  assert.ok(st, 'a steal turned up');
  assert.equal((await bea.post('claim', { code, token: tb, word: st.word, selected: st.selected })).status, 200);

  const how = await finish(code, playing);

  // ── dim_game_events
  const ev = rows('SELECT * FROM dim_game_events WHERE gameid = ? ORDER BY event_ts, rowid', gameid);
  assert.ok(ev.every((e) => e.room_code === code));
  const one = (name, word) => ev.filter((e) => e.event_name === name && (word === undefined || e.word === word));
  assert.equal(one('game_start')[0].userid, ada.id);
  const [fromMiddle] = one('word_played', m.word);
  assert.deepEqual([fromMiddle.userid, fromMiddle.is_bot, fromMiddle.source, fromMiddle.source_word, fromMiddle.source_word_owner], [ada.id, 0, 'center_pool', null, null]);
  const [steal] = one('word_played', st.word);
  assert.deepEqual([steal.userid, steal.source, JSON.parse(steal.source_word), JSON.parse(steal.source_word_owner)], [bea.id, 'steal', [m.word], [ada.id]]);
  const [rejected] = one('word_rejected', nonWord);
  assert.deepEqual([rejected.userid, rejected.is_bot, rejected.source], [null, 0, 'center_pool']); // a guest: no userid
  const [approve] = one('word_approve', nonWord);
  assert.deepEqual([approve.userid, approve.word_owner], [bea.id, null]);
  const approved = one('word_played', nonWord);
  assert.equal(approved.length, 1);
  assert.equal(approved[0].userid, null);
  const [undo] = one('word_undo', nonWord);
  assert.deepEqual([undo.userid, undo.word_owner], [ada.id, null]);
  assert.equal(one('player_leave')[0].userid, cy.id);
  const end = one('game_end');
  assert.equal(end.length, 1);
  assert.equal(end[0].userid, how === 'manual' ? ada.id : null);
  assert.deepEqual(rows('SELECT DISTINCT gameid FROM dim_game_events WHERE room_code = ?', code).map((r) => r.gameid), [gameid]);

  // ── dim_games
  const g = row('SELECT * FROM dim_games WHERE gameid = ?', gameid);
  assert.deepEqual(
    [g.lineup, g.end_reason, g.is_public, g.host_userid, g.word_list, g.min_word_length, g.bag, g.num_players, g.num_signed_in, g.num_guests, g.num_bots, g.words_played],
    ['humans', how, 0, ada.id, 'everyday', 3, 'half', 4, 3, 1, 0, 2], // the approved word was undone, so 2 words count
  );
  assert.ok(g.ended_at >= g.started_at);

  // ── dim_game_players
  const seats = rows('SELECT * FROM dim_game_players WHERE gameid = ? ORDER BY seat', gameid);
  // ratings: every signed-in seat rated (they played each other), the guest isn't
  assert.ok(seats.filter((x) => x.userid).every((x) => x.elo_before != null && x.elo_after != null), JSON.stringify(seats));
  assert.equal(seats.find((x) => !x.userid).elo_after, null);
  assert.ok(row('SELECT elo_games FROM dim_users WHERE userid = ?', ada.id).elo_games >= 1);
  assert.deepEqual(seats.map((x) => x.userid), [ada.id, bea.id, cy.id, null]);
  const [pa, pb, pc, pg] = seats;
  assert.deepEqual([pa.words_played, pa.score, pa.best_steal_word], [1, 0, null]); // her word was stolen
  const swing = (st.word.length - 2) + (m.word.length - 2);
  assert.deepEqual([pb.words_played, pb.score, pb.place, pb.best_steal_word, JSON.parse(pb.best_steal_from), pb.best_steal_swing], [1, st.word.length - 2, 1, st.word, [m.word], swing]);
  assert.deepEqual([pc.left_early, pg.left_early, pg.words_played], [1, 0, 0]);
  // for the results popup: each seat's name in that game (the guest's too) and the words left on their table
  assert.deepEqual(seats.map((x) => x.name), ['Ada', 'Bea', 'Cyd', 'Gus']);
  assert.deepEqual([JSON.parse(pa.final_words), JSON.parse(pb.final_words), JSON.parse(pg.final_words)], [[], [st.word], []]);
  assert.equal(g.winner_userid, bea.id);
  assert.equal(g.is_tie, 0);

  // ── dim_users
  const ub = row('SELECT * FROM dim_users WHERE userid = ?', bea.id);
  assert.deepEqual([ub.games_humans, ub.games_completed_humans, ub.wins_humans, ub.words_humans, ub.points_humans, ub.games_bots, ub.games_mixed],
    [1, 1, 1, 1, st.word.length - 2, 0, 0]);
  assert.deepEqual([ub.best_steal_word, ub.best_steal_swing, ub.best_steal_gameid, JSON.parse(ub.best_steal_from)], [st.word, swing, gameid, [m.word]]);
  const uc = row('SELECT * FROM dim_users WHERE userid = ?', cy.id);
  assert.deepEqual([uc.games_humans, uc.games_completed_humans], [1, 0]); // left early: played, not completed
  // the app's view of the stats
  const stats = (await bea.post('me', {})).user.stats;
  assert.deepEqual([stats.overall.games, stats.humans.wins, stats.best_steal.word, stats.best_steal.swing], [1, 1, st.word, swing]);
});

test('lineups: abandoned games don’t count; one human vs bots, a mix, and a tie between humans', async () => {
  const dee = await account('Dee'), eve = await account('Eve');
  // against a bot, restarted straight away: the first game is abandoned
  const c = await dee.post('create', { settings: { bag: 'half' } });
  await dee.post('addBot', { code: c.code, token: c.token });
  await dee.post('start', { code: c.code, token: c.token });
  const first = gameIdOf(c.code);
  await sleep(5);
  await dee.post('restart', { code: c.code, token: c.token });
  const second = gameIdOf(c.code);
  assert.notEqual(first, second);
  const a = row('SELECT * FROM dim_games WHERE gameid = ?', first);
  assert.equal(a.end_reason, 'abandoned');
  assert.ok(a.ended_at);
  assert.equal(row('SELECT COUNT(*) AS n FROM dim_game_players WHERE gameid = ?', first).n, 0);
  assert.equal(rows("SELECT * FROM dim_game_events WHERE gameid = ? AND event_name = 'game_end'", first).length, 1);
  await finish(c.code, [c.token]);
  assert.equal(row('SELECT lineup FROM dim_games WHERE gameid = ?', second).lineup, 'bots');
  const botSeat = row('SELECT * FROM dim_game_players WHERE gameid = ? AND is_bot = 1', second);
  assert.deepEqual([botSeat.userid, botSeat.bot_level], [null, 'normal']);

  // two people and a bot
  const m = await dee.post('create', { settings: { bag: 'half' } });
  const te = (await eve.post('join', { code: m.code })).token;
  await dee.post('addBot', { code: m.code, token: m.token });
  await dee.post('start', { code: m.code, token: m.token });
  await finish(m.code, [m.token, te]);
  assert.equal(row('SELECT lineup FROM dim_games WHERE gameid = ?', gameIdOf(m.code)).lineup, 'mixed');

  // two people, nobody makes a word: a tie for first
  const h = await dee.post('create', { settings: { bag: 'half' } });
  const th = (await eve.post('join', { code: h.code })).token;
  await dee.post('start', { code: h.code, token: h.token });
  await finish(h.code, [h.token, th]);
  const tg = row('SELECT * FROM dim_games WHERE gameid = ?', gameIdOf(h.code));
  assert.deepEqual([tg.lineup, tg.is_tie, tg.winner_userid], ['humans', 1, null]);
  assert.deepEqual(rows('SELECT place FROM dim_game_players WHERE gameid = ?', tg.gameid).map((r) => r.place), [1, 1]);

  // Dee: one game of each lineup (the abandoned one doesn't count)
  const u = row('SELECT * FROM dim_users WHERE userid = ?', dee.id);
  assert.deepEqual([u.games_bots, u.games_mixed, u.games_humans, u.wins_humans], [1, 1, 1, 1]);
  assert.equal((await dee.post('me', {})).user.stats.overall.games, 3);
  // and working the stats out again from the games gives the same row
  const store = openStore(path.join(server.dir, 'sahanagrams.db'));
  try { assert.deepEqual(store.rebuildUser(dee.id), u); } finally { store.close(); }
});

test('the store: old users carry over with their sessions; game events go after 30 days', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-store-'));
  const file = path.join(dir, 'sahanagrams.db');
  // the first version's tables
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, google_sub TEXT UNIQUE NOT NULL, username TEXT NOT NULL, username_lc TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL);
            CREATE TABLE games (id INTEGER PRIMARY KEY); CREATE TABLE results (game_id INTEGER);
            CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, code TEXT, uid INTEGER, data TEXT);
            INSERT INTO users VALUES (7, 'sub-7', 'Vaibhav', 'vaibhav', 1);
            INSERT INTO events (at, type) VALUES (${Date.now()}, 'claim'), (${Date.now()}, 'signin');`);
  old.close();
  const store = openStore(file);
  try {
    const tok = store.newSession('sub-7');
    assert.deepEqual(store.session(tok), { id: 7, username: 'Vaibhav', sub: 'sub-7' });
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const t of ['users', 'games', 'results']) assert.ok(!tables.includes(t), t);
    assert.deepEqual(store.db.prepare('SELECT type FROM events').all().map((r) => r.type), ['signin']);
    // 30 days for game events
    const day = 86400e3;
    store.gameEvent({ ts: Date.now() - 31 * day, gameid: 'gold', name: 'word_played', word: 'OLD' });
    store.gameEvent({ ts: Date.now() - 29 * day, gameid: 'gnew', name: 'word_played', word: 'NEW' });
    store.prune();
    assert.deepEqual(store.db.prepare('SELECT word FROM dim_game_events').all().map((r) => r.word), ['NEW']);
  } finally { store.close(); }
});
