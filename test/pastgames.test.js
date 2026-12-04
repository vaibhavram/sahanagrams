// Past games and the stats card's data (Vaibhav, 2026-12-03): every finished game's end screen is kept for 30
// days at /game/<gameid> (anyone with the link), then falls back to the standings kept for good; `me` carries
// the rating history and the last 5 games.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, api, fakeGoogle, googleEnv, signIn, flipAll, stateOf } from './helpers.js';
import { findMove } from './e2e/browser.js';
import { openStore } from '../lib/store.js';

test('a finished game: in both players’ stats, its end screen at /game/<id>, then its standings once that’s gone', async () => {
  const fake = await fakeGoogle();
  const server = await startServer({ ...googleEnv(fake), CLOCK_MS: '100' });
  try {
    const account = async (u) => { const c = await signIn(server.base, fake, 'g-' + u); await api(server.base, c)('username', { username: u }); return api(server.base, c); };
    const ada = await account('Ada'), bea = await account('Bea');
    const anon = api(server.base);
    // a new account: no games, starting at 1200
    let me = (await ada('me', {})).user.stats;
    assert.deepEqual([me.overall.games, me.rating_history, me.recent], [0, [1200], []]);

    const a = await ada('create', { settings: { bag: 'half' } });
    const b = await bea('join', { code: a.code });
    await ada('start', { code: a.code, token: a.token });
    await flipAll(ada, a.code, [a.token, b.token]);
    const move = findMove(await stateOf(server.base)(a.code, a.token), { poolOnly: true });
    assert.ok(move, 'a word to claim');
    assert.equal((await ada('claim', { code: a.code, token: a.token, word: move.word })).status, 200);
    assert.equal((await bea('end', { code: a.code, token: b.token })).status, 200);

    // the home screen's Debuts: the word Ada just made (from the middle), and the words played in all
    const home = await anon('publicRooms', {});
    assert.deepEqual(home.debuts[0], { word: move.word, at: home.debuts[0].at, from: null });
    assert.equal(home.wordsPlayed, 1);

    // the stats card's data
    me = (await ada('me', {})).user.stats;
    assert.equal(me.overall.games, 1);
    assert.equal(me.recent.length, 1);
    const [r] = me.recent;
    assert.deepEqual([r.place, r.players, r.score], [1, 2, move.word.length - 2]);
    assert.ok(r.rating_change > 0, JSON.stringify(r));
    assert.equal(me.rating_history.length, 2);
    assert.equal(me.rating_history[1] - me.rating_history[0], r.rating_change);
    assert.ok((await bea('me', {})).user.stats.recent[0].rating_change < 0);

    // its end screen, as watchers saw it; "me" is the viewer's seat if they played
    let p = await ada('pastGame', { gameid: r.gameid });
    assert.equal(p.status, 200);
    const s = p.archived;
    assert.ok(s.game.over);
    assert.equal(s.gameid, r.gameid);
    assert.equal(s.players.find((x) => x.id === s.me).name, 'Ada');
    assert.ok(s.players.find((x) => x.name === 'Ada').words.some((w) => w.text === move.word));
    assert.ok(Object.keys(s.game.origins).length >= 1);
    assert.equal(s.uids, undefined); // who's who stays on the server
    assert.ok(s.endedAt >= s.startedAt);
    p = await anon('pastGame', { gameid: r.gameid }); // anyone with the link
    assert.equal(p.archived.me, null);
    assert.equal((await anon('pastGame', { gameid: 'gnope000' })).status, 404);
    assert.equal((await anon('pastGame', { gameid: '../etc' })).status, 404);
    // the page itself
    const page = await fetch(server.base + '/game/' + r.gameid);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<script type="module" src="\/app.js">/);

    // after 30 days the end screen is gone: the standings kept for good instead
    const db = new DatabaseSync(path.join(server.dir, 'sahanagrams.db'));
    db.prepare('DELETE FROM game_archive WHERE gameid = ?').run(r.gameid);
    db.close();
    p = await bea('pastGame', { gameid: r.gameid });
    assert.equal(p.archived, undefined);
    const sum = p.summary;
    assert.deepEqual(sum.seats.map((x) => [x.name, x.place, x.me, x.final_words]), [['Ada', 1, false, [move.word]], ['Bea', 2, true, []]]);
    assert.ok(sum.seats[0].rating_change > 0 && sum.seats[1].rating_change < 0);
    assert.equal(sum.end_reason, 'manual');
    assert.equal(sum.seats[0].userid, undefined);
  } finally { server.stop(); fake.stop(); }
});

test('end screens are kept 30 days; a game from before names were kept shows Guest and Bot', () => {
  const store = openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sg-past-')), 'db.sqlite'));
  const day = 86400e3;
  store.archiveGame('gold0001', Date.now() - 31 * day, { game: { over: true } });
  store.archiveGame('gnew0001', Date.now() - 29 * day, { game: { over: true }, x: 'é' });
  store.prune();
  assert.equal(store.archivedGame('gold0001'), null);
  assert.deepEqual(store.archivedGame('gnew0001'), { game: { over: true }, x: 'é' });
  // an older game: no names or final words stored
  const a = store.createUser('g-a', 'Ada').id;
  store.gameFinished({ gameid: 'gold0002', room_code: 'ABCD', started_at: 1000, ended_at: 2000, end_reason: 'timer', lineup: 'mixed', num_players: 3 },
    [{ seat: 1, userid: a, is_bot: 0, place: 1, score: 9, words_played: 4, left_early: 0 },
      { seat: 2, userid: null, is_bot: 0, place: 2, score: 5, words_played: 2, left_early: 0 },
      { seat: 3, userid: null, is_bot: 1, bot_level: 'normal', place: 3, score: 1, words_played: 1, left_early: 0 }]);
  const sum = store.gameSummary('gold0002');
  assert.deepEqual(sum.seats.map((x) => [x.name, x.bot, x.final_words, x.words_played]), [['Ada', false, null, 4], ['Guest', false, null, 2], ['Bot', true, null, 1]]);
  assert.equal(store.gameSummary('gmissing'), null);
});

test('debuts: each word’s first standing play by a person, filled once from the play by play, and kept up as words are played and undone', () => {
  const store = openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sg-debut-')), 'db.sqlite'));
  const ev = (ts, gameid, name, word, extra = {}) => store.gameEvent({ ts, gameid, name, word, ...extra });
  ev(1000, 'g1', 'word_played', 'CAT');                                        // a guest, from the middle
  ev(1100, 'g1', 'word_played', 'RAIN', { isBot: true });                      // a bot first: doesn't count…
  ev(1200, 'g2', 'word_played', 'RAIN');                                        // …so this is RAIN's debut
  ev(1300, 'g2', 'word_played', 'GRAIN', { source: 'steal', sourceWords: ['RAIN'] });
  ev(1400, 'g2', 'word_played', 'OCEAN');
  ev(1500, 'g2', 'word_undo', 'OCEAN');                                         // undone: not a debut
  ev(1600, 'g3', 'word_played', 'CAT');                                         // CAT again: not a debut
  assert.equal(store.backfillDebuts(), 3);
  assert.equal(store.backfillDebuts(), 0); // once
  assert.deepEqual(store.recentDebuts(5), [
    { word: 'GRAIN', at: 1300, from: ['RAIN'] }, { word: 'RAIN', at: 1200, from: null }, { word: 'CAT', at: 1000, from: null },
  ]);
  // new plays: a first is a debut, a repeat isn't
  assert.equal(store.noteDebut('OCEAN', 2000, 'g4', []), true);
  assert.equal(store.noteDebut('OCEAN', 2100, 'g5', []), false);
  assert.equal(store.noteDebut('GRAINS', 2200, 'g4', ['GRAIN']), true);
  assert.deepEqual(store.recentDebuts(2).map((d) => d.word), ['GRAINS', 'OCEAN']);
  // undoing a debut hands it to the next play that still stands (here, none in the events: gone)
  ev(2300, 'g4', 'word_undo', 'GRAINS');
  store.undoDebut('GRAINS', 'g4');
  assert.ok(!store.recentDebuts(10).some((d) => d.word === 'GRAINS'));
  // …or to a later standing play
  ev(2400, 'g6', 'word_played', 'TOAD');
  store.noteDebut('TOAD', 2400, 'g6', []);
  ev(2500, 'g7', 'word_played', 'TOAD');
  store.noteDebut('TOAD', 2500, 'g7', []);
  ev(2600, 'g6', 'word_undo', 'TOAD');
  store.undoDebut('TOAD', 'g6');
  assert.deepEqual(store.recentDebuts(10).find((d) => d.word === 'TOAD'), { word: 'TOAD', at: 2500, from: null });
  // undoing a play that wasn't the debut changes nothing
  store.undoDebut('CAT', 'g3');
  assert.equal(store.recentDebuts(10).find((d) => d.word === 'CAT').at, 1000);
  // words played in all: finished games' words
  store.gameFinished({ gameid: 'gw1', room_code: 'ABCD', started_at: 1, ended_at: 2, end_reason: 'timer', lineup: 'humans', words_played: 12 }, []);
  assert.equal(store.wordsPlayed(), 12); // worked out once, then kept until the next game ends
  store.gameFinished({ gameid: 'gw2', room_code: 'ABCD', started_at: 3, ended_at: 4, end_reason: 'no_words', lineup: 'bots', words_played: 30 }, []);
  store.gameAbandoned({ gameid: 'gw3', room_code: 'ABCD', started_at: 5, lineup: 'humans', words_played: 99 });
  assert.equal(store.wordsPlayed(), 42);
});

test('words debuted: each debut keeps who played it, the stats count them, and older databases get theirs filled in', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sg-debuts-by-')), 'db.sqlite');
  let store = openStore(file);
  const ada = store.createUser('s-ada', 'Ada').id, bea = store.createUser('s-bea', 'Bea').id;
  const ev = (ts, gameid, name, word, extra = {}) => store.gameEvent({ ts, gameid, name, word, ...extra });
  // from the play-by-play events (the backfill): Ada's CAT, a guest's DOG, Bea's GRAIN
  ev(1000, 'g1', 'word_played', 'CAT', { userid: ada });
  ev(1100, 'g1', 'word_played', 'DOG');
  ev(1200, 'g1', 'word_played', 'GRAIN', { userid: bea });
  store.backfillDebuts();
  // as games are played: Ada's RAIN, Bea's repeat of CAT (not a debut)
  ev(2000, 'g2', 'word_played', 'RAIN', { userid: ada });
  store.noteDebut('RAIN', 2000, 'g2', [], ada);
  ev(2100, 'g2', 'word_played', 'CAT', { userid: bea });
  store.noteDebut('CAT', 2100, 'g2', [], bea);
  assert.equal(store.stats(ada).debuts, 2);
  assert.equal(store.stats(bea).debuts, 1);
  // undoing Bea's GRAIN hands the debut to Ada's later play of it
  ev(2200, 'g3', 'word_played', 'GRAIN', { userid: ada });
  ev(2300, 'g1', 'word_undo', 'GRAIN');
  store.undoDebut('GRAIN', 'g1');
  assert.deepEqual([store.stats(ada).debuts, store.stats(bea).debuts], [3, 0]);
  store.close();

  // a database from before debuts kept who played them: filled in from the events on startup
  const db = new DatabaseSync(file);
  db.exec('DROP INDEX wd_user; ALTER TABLE word_debuts DROP COLUMN userid');
  db.close();
  store = openStore(file);
  assert.deepEqual([store.stats(ada).debuts, store.stats(bea).debuts], [3, 0]);
  store.close();
});
