// Everything that outlives a room, in one SQLite file next to rooms.json (Node's built-in node:sqlite).
// Calls are synchronous; at this scale each takes well under a millisecond.
//
// Game data (Vaibhav, 2026-12-01):
//   dim_game_events   raw log of what happened in each game, kept 30 days
//   dim_games         one row per game (settings, lineup, how it ended, winner), kept
//   dim_game_players  one row per seat per finished game (place, score, words, best steal), kept
//   dim_users         one row per signed-in user: account, plus stats by lineup, worked out from
//                     dim_game_players whenever one of their games ends (rebuildUser)
// Ratings (ELO, Vaibhav 2026-12-03): each finished game rates its signed-in players (rateGame, lib/elo.js):
// every pair is a head-to-head, bots count at their fixed rating, guests don't count, leaving early loses
// to everyone, abandoned games aren't rated. dim_game_players keeps each seat's rating before and after;
// dim_users.elo_rating / elo_games the current one. rateAll replays every game in order (the backfill).
// Also: sessions (only hashes of tokens), and `events` for app-level telemetry (sign ins, rooms, errors; 90 days).
// No names anywhere except dim_users.username.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { rate, kFor, START } from './elo.js';

const SESSION_MS = 180 * 86400e3; // stay signed in for 6 months
const EVENT_DAYS = 90;            // app events
const GAME_EVENT_DAYS = 30;       // dim_game_events
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
export const LINEUPS = ['humans', 'bots', 'mixed'];
const SEG = ['games', 'games_completed', 'wins', 'points', 'best_score', 'total_place', 'words'];
const segCols = LINEUPS.flatMap((l) => SEG.map((c) => `${c}_${l}`));
const GAME_EVENT_TYPES = ['game_start', 'game_end', 'game_abandon', 'claim', 'reject', 'accept', 'undo'];

// What kind of game it was for its players: humans only, one human against bots, or both.
export const lineupOf = (humans, bots) => (bots === 0 ? 'humans' : humans <= 1 ? 'bots' : 'mixed');

export function openStore(file) {
  const db = new DatabaseSync(file);
  const has = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS dim_users (
      userid INTEGER PRIMARY KEY, username TEXT NOT NULL, username_lc TEXT UNIQUE NOT NULL,
      google_sub TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL,
      ${segCols.map((c) => `${c} INTEGER NOT NULL DEFAULT 0`).join(', ')},
      longest_word TEXT, first_game_at INTEGER, last_game_at INTEGER,
      best_steal_from TEXT, best_steal_word TEXT, best_steal_swing INTEGER, best_steal_gameid TEXT,
      elo_rating REAL, elo_games INTEGER);
    -- a session belongs to a Google account; user_id stays empty until they pick a username
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, google_sub TEXT NOT NULL, user_id INTEGER,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, code TEXT, uid INTEGER, data TEXT);
    CREATE INDEX IF NOT EXISTS events_type_at ON events (type, at);
    CREATE TABLE IF NOT EXISTS dim_game_events (
      event_ts INTEGER NOT NULL, gameid TEXT NOT NULL, room_code TEXT, event_name TEXT NOT NULL,
      userid INTEGER, is_bot INTEGER NOT NULL DEFAULT 0, word TEXT, source TEXT,
      source_word TEXT, source_word_owner TEXT, word_owner INTEGER);
    CREATE INDEX IF NOT EXISTS dge_game ON dim_game_events (gameid, event_ts);
    CREATE INDEX IF NOT EXISTS dge_user ON dim_game_events (userid, event_ts);
    CREATE INDEX IF NOT EXISTS dge_name ON dim_game_events (event_name, event_ts);
    CREATE TABLE IF NOT EXISTS dim_games (
      gameid TEXT PRIMARY KEY, room_code TEXT, started_at INTEGER, ended_at INTEGER, end_reason TEXT,
      lineup TEXT, is_public INTEGER, host_userid INTEGER,
      word_list TEXT, min_word_length INTEGER, block_plurals_tenses INTEGER, block_related_forms INTEGER,
      bag TEXT, auto_flip_s INTEGER, end_after_s INTEGER,
      num_players INTEGER, num_signed_in INTEGER, num_guests INTEGER, num_bots INTEGER,
      winner_userid INTEGER, is_tie INTEGER, words_played INTEGER, longest_word TEXT);
    CREATE INDEX IF NOT EXISTS dg_ended ON dim_games (ended_at);
    CREATE TABLE IF NOT EXISTS dim_game_players (
      gameid TEXT NOT NULL, seat INTEGER NOT NULL, userid INTEGER, is_bot INTEGER NOT NULL, bot_level TEXT,
      place INTEGER, score INTEGER, words_played INTEGER, longest_word TEXT, left_early INTEGER,
      best_steal_from TEXT, best_steal_word TEXT, best_steal_swing INTEGER,
      bot_skill REAL, elo_before REAL, elo_after REAL, PRIMARY KEY (gameid, seat));
    CREATE INDEX IF NOT EXISTS dgp_user ON dim_game_players (userid);
  `);

  // ── ratings (2026-12-03): seats get the bot's exact skill and each player's rating before and after
  const seatCols = new Set(db.prepare('PRAGMA table_info(dim_game_players)').all().map((c) => c.name));
  for (const [c, t] of [['bot_skill', 'REAL'], ['elo_before', 'REAL'], ['elo_after', 'REAL']])
    if (!seatCols.has(c)) db.exec(`ALTER TABLE dim_game_players ADD COLUMN ${c} ${t}`);

  // ── migration from the first version (2026-12-01): users → dim_users (same ids, so sessions stay
  // valid); games/results dropped (a day of mostly test data); game events leave `events`
  if (has('users')) {
    db.exec(`INSERT OR IGNORE INTO dim_users (userid, username, username_lc, google_sub, created_at)
             SELECT id, username, username_lc, google_sub, created_at FROM users; DROP TABLE users;`);
  }
  db.exec('DROP TABLE IF EXISTS results; DROP TABLE IF EXISTS games;');
  db.prepare(`DELETE FROM events WHERE type IN (${GAME_EVENT_TYPES.map(() => '?').join(',')})`).run(...GAME_EVENT_TYPES);

  const q = (sql) => db.prepare(sql);
  const s = {
    userBySub: q('SELECT userid AS id, username FROM dim_users WHERE google_sub = ?'),
    userByName: q('SELECT userid FROM dim_users WHERE username_lc = ?'),
    addUser: q('INSERT INTO dim_users (google_sub, username, username_lc, created_at) VALUES (?, ?, ?, ?)'),
    session: q(`SELECT s.google_sub AS sub, s.expires_at AS exp, u.userid AS id, u.username
                FROM sessions s LEFT JOIN dim_users u ON u.userid = s.user_id WHERE s.token_hash = ?`),
    addSession: q('INSERT INTO sessions (token_hash, google_sub, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'),
    linkSessions: q('UPDATE sessions SET user_id = ? WHERE google_sub = ?'),
    endSession: q('DELETE FROM sessions WHERE token_hash = ?'),
    oldSessions: q('DELETE FROM sessions WHERE expires_at < ?'),
    event: q('INSERT INTO events (at, type, code, uid, data) VALUES (?, ?, ?, ?, ?)'),
    oldEvents: q('DELETE FROM events WHERE at < ?'),
    gameEvent: q(`INSERT INTO dim_game_events (event_ts, gameid, room_code, event_name, userid, is_bot, word, source, source_word, source_word_owner, word_owner)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    oldGameEvents: q('DELETE FROM dim_game_events WHERE event_ts < ?'),
    gameUpsert: q(`INSERT INTO dim_games (gameid, room_code, started_at, ended_at, end_reason, lineup, is_public, host_userid,
                     word_list, min_word_length, block_plurals_tenses, block_related_forms, bag, auto_flip_s, end_after_s,
                     num_players, num_signed_in, num_guests, num_bots, winner_userid, is_tie, words_played, longest_word)
                   VALUES (:gameid, :room_code, :started_at, :ended_at, :end_reason, :lineup, :is_public, :host_userid,
                     :word_list, :min_word_length, :block_plurals_tenses, :block_related_forms, :bag, :auto_flip_s, :end_after_s,
                     :num_players, :num_signed_in, :num_guests, :num_bots, :winner_userid, :is_tie, :words_played, :longest_word)
                   ON CONFLICT (gameid) DO UPDATE SET ended_at = excluded.ended_at, end_reason = excluded.end_reason,
                     winner_userid = excluded.winner_userid, is_tie = excluded.is_tie,
                     words_played = excluded.words_played, longest_word = excluded.longest_word`),
    player: q(`INSERT OR REPLACE INTO dim_game_players (gameid, seat, userid, is_bot, bot_level, bot_skill, place, score, words_played, longest_word, left_early,
                 best_steal_from, best_steal_word, best_steal_swing)
               VALUES (:gameid, :seat, :userid, :is_bot, :bot_level, :bot_skill, :place, :score, :words_played, :longest_word, :left_early,
                 :best_steal_from, :best_steal_word, :best_steal_swing)`),
    seatsOf: q('SELECT seat, userid, is_bot, bot_level, bot_skill, score, left_early FROM dim_game_players WHERE gameid = ? ORDER BY seat'),
    seatElo: q('UPDATE dim_game_players SET elo_before = ?, elo_after = ? WHERE gameid = ? AND seat = ?'),
    userElo: q('UPDATE dim_users SET elo_rating = ?, elo_games = ? WHERE userid = ?'),
    finishedGames: q(`SELECT gameid FROM dim_games WHERE ended_at IS NOT NULL AND end_reason != 'abandoned' ORDER BY ended_at, gameid`),
    unrated: q(`SELECT COUNT(*) AS n FROM dim_game_players p JOIN dim_games g ON g.gameid = p.gameid
                WHERE p.userid IS NOT NULL AND p.elo_after IS NULL AND g.end_reason != 'abandoned'`),
    // a user's stats, worked out from their finished games (abandoned games have no player rows)
    segs: q(`SELECT g.lineup, COUNT(*) AS games, SUM(1 - p.left_early) AS games_completed, SUM(p.place = 1) AS wins,
                    SUM(p.score) AS points, MAX(p.score) AS best_score, SUM(p.place) AS total_place, SUM(p.words_played) AS words,
                    MIN(g.started_at) AS first, MAX(g.ended_at) AS last
             FROM dim_game_players p JOIN dim_games g USING (gameid) WHERE p.userid = ? GROUP BY g.lineup`),
    longest: q(`SELECT p.longest_word AS w FROM dim_game_players p JOIN dim_games g USING (gameid)
                WHERE p.userid = ? AND p.longest_word IS NOT NULL ORDER BY LENGTH(p.longest_word) DESC, g.ended_at LIMIT 1`),
    bestSteal: q(`SELECT p.gameid, p.best_steal_from AS f, p.best_steal_word AS w, p.best_steal_swing AS sw
                  FROM dim_game_players p JOIN dim_games g USING (gameid)
                  WHERE p.userid = ? AND p.best_steal_swing IS NOT NULL ORDER BY p.best_steal_swing DESC, g.ended_at LIMIT 1`),
    userRow: q('SELECT * FROM dim_users WHERE userid = ?'),
  };
  const setUser = q(`UPDATE dim_users SET ${segCols.map((c) => `${c} = :${c}`).join(', ')}, longest_word = :longest_word,
    first_game_at = :first_game_at, last_game_at = :last_game_at, best_steal_from = :best_steal_from,
    best_steal_word = :best_steal_word, best_steal_swing = :best_steal_swing, best_steal_gameid = :best_steal_gameid WHERE userid = :userid`);

  const tx = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  const store = {
    db,
    // ── accounts
    // the signed-in person for a session token: { id, username } or { pending: true } (signed in with
    // Google but no username yet), or null
    session(token) {
      if (!token) return null;
      const r = s.session.get(hash(token));
      if (!r || r.exp < Date.now()) return null;
      return r.id ? { id: r.id, username: r.username, sub: r.sub } : { pending: true, sub: r.sub };
    },
    newSession(sub) {
      const token = crypto.randomBytes(24).toString('base64url');
      const u = s.userBySub.get(sub);
      s.addSession.run(hash(token), sub, u ? u.id : null, Date.now(), Date.now() + SESSION_MS);
      return token;
    },
    endSession(token) { if (token) s.endSession.run(hash(token)); },
    usernameTaken(name) { return !!s.userByName.get(String(name).toLowerCase()); },
    // a Google account picks its username (once); every session it has gets linked to the new user
    createUser(sub, username) {
      if (s.userBySub.get(sub)) throw new Error('exists');
      const r = s.addUser.run(sub, username, username.toLowerCase(), Date.now());
      s.linkSessions.run(r.lastInsertRowid, sub);
      return { id: Number(r.lastInsertRowid), username };
    },

    // ── app telemetry (sign ins, rooms, errors)
    track(type, { code = null, uid = null, ...data } = {}) {
      s.event.run(Date.now(), type, code, uid, Object.keys(data).length ? JSON.stringify(data) : null);
    },
    prune(now = Date.now()) {
      s.oldEvents.run(now - EVENT_DAYS * 86400e3);
      s.oldGameEvents.run(now - GAME_EVENT_DAYS * 86400e3);
      s.oldSessions.run(now);
    },

    // ── game data
    // e = { ts, gameid, code, name, userid, isBot, word, source, sourceWords, sourceOwners, wordOwner }
    gameEvent(e) {
      s.gameEvent.run(e.ts || Date.now(), e.gameid, e.code ?? null, e.name, e.userid ?? null, e.isBot ? 1 : 0, e.word ?? null, e.source ?? null,
        e.sourceWords ? JSON.stringify(e.sourceWords) : null, e.sourceOwners ? JSON.stringify(e.sourceOwners) : null, e.wordOwner ?? null);
    },
    // game: every dim_games column (ended_at etc. null at the start)
    gameStarted(game) { s.gameUpsert.run(gameRow(game)); },
    gameAbandoned(game) { s.gameUpsert.run(gameRow({ ...game, end_reason: 'abandoned' })); },
    // a finished game: its row, one row per seat, and the signed-in players' stats, all at once
    // botRating(skill, level): a bot's fixed rating (lib/rules.js botElo)
    gameFinished(game, players, botRating) {
      tx(() => {
        s.gameUpsert.run(gameRow(game));
        for (const p of players) s.player.run({ gameid: game.gameid, bot_skill: null, best_steal_from: null, best_steal_word: null, best_steal_swing: null, ...p });
        for (const p of players) if (p.userid) store.rebuildUser(p.userid);
        if (botRating) store.rateGame(game.gameid, botRating);
      });
    },
    // Rates one finished game's signed-in players from their current ratings. Needs at least one of them and
    // someone to play against (another signed-in player or a bot); guests are left out of the head-to-heads.
    rateGame(gameid, botRating) {
      const seats = s.seatsOf.all(gameid);
      const table = [];
      for (const p of seats) {
        if (p.is_bot) table.push({ p, rating: botRating(p.bot_skill, p.bot_level), fixed: true });
        else if (p.userid) {
          const u = s.userRow.get(p.userid);
          if (!u) continue;
          table.push({ p, u, rating: u.elo_rating ?? START, k: kFor(u.elo_games || 0) });
        }
      }
      if (!table.some((x) => x.u) || table.length < 2) {
        // nothing to rate against (a person and guests): their rating stands, and the game is marked as looked at
        for (const x of table) if (x.u) s.seatElo.run(x.rating, x.rating, gameid, x.p.seat);
        return false;
      }
      for (const x of table) x.score = x.p.left_early ? -Infinity : x.p.score;
      const after = rate(table);
      table.forEach((x, i) => {
        s.seatElo.run(x.rating, after[i], gameid, x.p.seat);
        if (x.u) s.userElo.run(after[i], (x.u.elo_games || 0) + 1, x.u.userid);
      });
      return true;
    },
    // Every rating from scratch: everyone back to unrated, then every finished game in the order it ended.
    rateAll(botRating) {
      return tx(() => {
        db.exec('UPDATE dim_users SET elo_rating = NULL, elo_games = 0; UPDATE dim_game_players SET elo_before = NULL, elo_after = NULL');
        let n = 0;
        for (const { gameid } of s.finishedGames.all()) if (store.rateGame(gameid, botRating)) n++;
        return n;
      });
    },
    // whether some finished game with a signed-in player hasn't been rated yet (games from before ratings)
    needsRating: () => s.unrated.get().n > 0,
    // works a user's stats out again from their games, and saves them; returns the row
    rebuildUser(userid) {
      const row = Object.fromEntries(segCols.map((c) => [c, 0]));
      let first = null, last = null;
      for (const r of s.segs.all(userid)) {
        for (const c of SEG) row[`${c}_${r.lineup}`] = r[c] || 0;
        first = first == null ? r.first : Math.min(first, r.first);
        last = last == null ? r.last : Math.max(last, r.last);
      }
      const l = s.longest.get(userid);
      const b = s.bestSteal.get(userid);
      Object.assign(row, {
        userid, longest_word: l ? l.w : null, first_game_at: first, last_game_at: last,
        best_steal_from: b ? b.f : null, best_steal_word: b ? b.w : null, best_steal_swing: b ? b.sw : null, best_steal_gameid: b ? b.gameid : null,
      });
      setUser.run(row);
      return s.userRow.get(userid);
    },
    // a user's stats for the app: by lineup and overall
    stats(userid) {
      const u = s.userRow.get(userid);
      if (!u) return null;
      const seg = (l) => ({ games: u[`games_${l}`], games_completed: u[`games_completed_${l}`], wins: u[`wins_${l}`], points: u[`points_${l}`],
        best_score: u[`best_score_${l}`], total_place: u[`total_place_${l}`], words: u[`words_${l}`] });
      const by = Object.fromEntries(LINEUPS.map((l) => [l, seg(l)]));
      const overall = Object.fromEntries(SEG.map((c) => [c, c === 'best_score' ? Math.max(...LINEUPS.map((l) => by[l][c])) : LINEUPS.reduce((n, l) => n + by[l][c], 0)]));
      return {
        overall, ...by, longest_word: u.longest_word, rating: u.elo_rating == null ? null : Math.round(u.elo_rating), rated_games: u.elo_games || 0,
        best_steal: u.best_steal_word ? { from: JSON.parse(u.best_steal_from), word: u.best_steal_word, swing: u.best_steal_swing } : null,
      };
    },

    // ── a summary for the admin report: what people do, and what the word list gets wrong
    report(days = 30) {
      const since = Date.now() - days * 86400e3;
      const words = (name) => q(`SELECT word, COUNT(*) AS n FROM dim_game_events WHERE event_name = ? AND event_ts >= ?
                                 GROUP BY word ORDER BY n DESC, word LIMIT 50`).all(name, since);
      return {
        days,
        appEvents: Object.fromEntries(q('SELECT type, COUNT(*) AS n FROM events WHERE at >= ? GROUP BY type ORDER BY n DESC').all(since).map((r) => [r.type, r.n])),
        gameEvents: Object.fromEntries(q('SELECT event_name, COUNT(*) AS n FROM dim_game_events WHERE event_ts >= ? GROUP BY event_name ORDER BY n DESC').all(since).map((r) => [r.event_name, r.n])),
        gamesByDay: q(`SELECT date(ended_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM dim_games
                       WHERE ended_at >= ? AND end_reason != 'abandoned' GROUP BY day ORDER BY day`).all(since),
        endedBy: q('SELECT end_reason AS how, COUNT(*) AS n FROM dim_games WHERE ended_at >= ? GROUP BY how ORDER BY n DESC').all(since),
        lineups: q(`SELECT lineup, COUNT(*) AS n FROM dim_games WHERE ended_at >= ? AND end_reason != 'abandoned' GROUP BY lineup ORDER BY n DESC`).all(since),
        rejected: words('word_rejected'), approved: words('word_approve'), undone: words('word_undo'),
        users: q('SELECT COUNT(*) AS n FROM dim_users').get().n,
        ratings: q(`SELECT username, ROUND(elo_rating) AS rating, elo_games AS games FROM dim_users WHERE elo_rating IS NOT NULL
                    ORDER BY elo_rating DESC LIMIT 50`).all(),
        errors: q(`SELECT type, json_extract(data, '$.msg') AS msg, COUNT(*) AS n FROM events WHERE type IN ('client_error', 'server_error')
                   AND at >= ? GROUP BY type, msg ORDER BY n DESC LIMIT 20`).all(since),
      };
    },
    close() { db.close(); },
  };
  return store;
}

// every dim_games column, with nulls for what isn't known yet
const GAME_COLS = ['gameid', 'room_code', 'started_at', 'ended_at', 'end_reason', 'lineup', 'is_public', 'host_userid', 'word_list', 'min_word_length',
  'block_plurals_tenses', 'block_related_forms', 'bag', 'auto_flip_s', 'end_after_s', 'num_players', 'num_signed_in', 'num_guests', 'num_bots',
  'winner_userid', 'is_tie', 'words_played', 'longest_word'];
const gameRow = (g) => Object.fromEntries(GAME_COLS.map((c) => [c, g[c] ?? null]));
