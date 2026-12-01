// Everything that outlives a room: accounts (Sign in with Google, shown only by username),
// sessions, finished games with each signed-in player's result (for stats, and ELO later),
// and telemetry events. One SQLite file next to rooms.json, using Node's built-in node:sqlite.
// Calls are synchronous; at this scale each takes well under a millisecond.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

const SESSION_MS = 180 * 86400e3; // stay signed in for 6 months
const EVENT_DAYS = 90;            // telemetry is kept this long
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex'); // only hashes of session tokens are stored

export function openStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, google_sub TEXT UNIQUE NOT NULL,
      username TEXT NOT NULL, username_lc TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL);
    -- a session belongs to a Google account; user_id stays empty until they pick a username
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, google_sub TEXT NOT NULL, user_id INTEGER,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY, code TEXT, started_at INTEGER, ended_at INTEGER, how TEXT,
      public INTEGER, humans INTEGER, bots TEXT, settings TEXT);
    CREATE TABLE IF NOT EXISTS results (
      game_id INTEGER NOT NULL, user_id INTEGER NOT NULL, place INTEGER, players INTEGER,
      score INTEGER, words INTEGER, steals INTEGER, longest TEXT, PRIMARY KEY (game_id, user_id));
    CREATE INDEX IF NOT EXISTS results_user ON results (user_id);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, code TEXT, uid INTEGER, data TEXT);
    CREATE INDEX IF NOT EXISTS events_type_at ON events (type, at);
  `);
  const q = (sql) => db.prepare(sql);
  const s = {
    userBySub: q('SELECT id, username FROM users WHERE google_sub = ?'),
    userByName: q('SELECT id FROM users WHERE username_lc = ?'),
    addUser: q('INSERT INTO users (google_sub, username, username_lc, created_at) VALUES (?, ?, ?, ?)'),
    session: q(`SELECT s.google_sub AS sub, s.expires_at AS exp, u.id, u.username
                FROM sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`),
    addSession: q('INSERT INTO sessions (token_hash, google_sub, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'),
    linkSessions: q('UPDATE sessions SET user_id = ? WHERE google_sub = ?'),
    endSession: q('DELETE FROM sessions WHERE token_hash = ?'),
    oldSessions: q('DELETE FROM sessions WHERE expires_at < ?'),
    event: q('INSERT INTO events (at, type, code, uid, data) VALUES (?, ?, ?, ?, ?)'),
    oldEvents: q('DELETE FROM events WHERE at < ?'),
    game: q('INSERT INTO games (code, started_at, ended_at, how, public, humans, bots, settings) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    result: q('INSERT INTO results (game_id, user_id, place, players, score, words, steals, longest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    stats: q(`SELECT COUNT(*) AS games, COALESCE(SUM(place = 1), 0) AS wins, COALESCE(SUM(score), 0) AS points,
                     COALESCE(SUM(words), 0) AS words, COALESCE(SUM(steals), 0) AS steals
              FROM results WHERE user_id = ?`),
    longest: q('SELECT longest FROM results WHERE user_id = ? AND longest IS NOT NULL ORDER BY LENGTH(longest) DESC, game_id LIMIT 1'),
  };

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

    // ── telemetry
    track(type, { code = null, uid = null, ...data } = {}) {
      s.event.run(Date.now(), type, code, uid, Object.keys(data).length ? JSON.stringify(data) : null);
    },
    prune(now = Date.now()) {
      s.oldEvents.run(now - EVENT_DAYS * 86400e3);
      s.oldSessions.run(now);
    },

    // ── finished games, for stats. results: one per signed-in player
    recordGame(game, results) {
      db.exec('BEGIN');
      try {
        const r = s.game.run(game.code, game.startedAt, game.endedAt, game.how, game.public ? 1 : 0, game.humans, JSON.stringify(game.bots), JSON.stringify(game.settings));
        for (const x of results) s.result.run(r.lastInsertRowid, x.userId, x.place, x.players, x.score, x.words, x.steals, x.longest || null);
        db.exec('COMMIT');
        return Number(r.lastInsertRowid);
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    stats(userId) {
      const t = s.stats.get(userId);
      const l = s.longest.get(userId);
      return { games: t.games, wins: t.wins, points: t.points, words: t.words, steals: t.steals, longest: l ? l.longest : null };
    },

    // ── a summary for the admin report: what people do, and what the word list gets wrong
    report(days = 30) {
      const since = Date.now() - days * 86400e3;
      const words = (type) => q(`SELECT json_extract(data, '$.word') AS word, COUNT(*) AS n FROM events
                                 WHERE type = ? AND at >= ? GROUP BY word ORDER BY n DESC, word LIMIT 50`).all(type, since);
      return {
        days,
        counts: Object.fromEntries(q('SELECT type, COUNT(*) AS n FROM events WHERE at >= ? GROUP BY type ORDER BY n DESC').all(since).map((r) => [r.type, r.n])),
        gamesByDay: q(`SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM events WHERE type = 'game_end' AND at >= ?
                       GROUP BY day ORDER BY day`).all(since),
        endedBy: q(`SELECT json_extract(data, '$.how') AS how, COUNT(*) AS n FROM events WHERE type = 'game_end' AND at >= ?
                    GROUP BY how ORDER BY n DESC`).all(since),
        rejected: words('reject'), accepted: words('accept'), undone: words('undo'),
        users: q('SELECT COUNT(*) AS n FROM users').get().n,
        errors: q(`SELECT type, json_extract(data, '$.msg') AS msg, COUNT(*) AS n FROM events WHERE type IN ('client_error', 'server_error')
                   AND at >= ? GROUP BY type, msg ORDER BY n DESC LIMIT 20`).all(since),
      };
    },
    close() { db.close(); },
  };
  return store;
}
