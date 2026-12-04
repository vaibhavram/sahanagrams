// Rated bot accounts in rooms: filling a lonely public lobby, and house games on an empty home screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, api, fakeGoogle, googleEnv, signIn, stayConnected, stateOf, sleep } from './helpers.js';

const FAST = { CLOCK_MS: '100', BOT_FLIP_MS: '300' };
// a bot account's starting rating, from the server's own database
const startOf = (dir) => {
  const db = new DatabaseSync(path.join(dir, 'sahanagrams.db'), { readOnly: true });
  const q = db.prepare('SELECT bot_start_elo AS e FROM dim_users WHERE is_bot = 1 AND username = ?');
  return (name) => q.get(name).e;
};

test('a public lobby alone for a while gets 2 bots near the host’s rating; not if someone joins, or if it’s private', async () => {
  const fake = await fakeGoogle();
  const server = await startServer({ ...googleEnv(fake), ...FAST, FILL_MS: '400' });
  try {
    const account = async (u) => { const c = await signIn(server.base, fake, 'g-' + u); await api(server.base, c)('username', { username: u }); return api(server.base, c); };
    const mira = await account('Mira');
    const state = stateOf(server.base);
    const lone = await mira('create', { settings: { public: true } });
    const busy = await mira('create', { settings: { public: true } });
    const priv = await mira('create', { settings: {} });
    const byes = [lone, busy, priv].map((r) => stayConnected(server.base, r.code, r.token));
    assert.equal((await api(server.base)('join', { name: 'Ana', code: busy.code })).status, 200); // someone came
    await sleep(1600); // 400 ms + up to 200 + up to 200, plus clock ticks
    const s = await state(lone.code, lone.token);
    const bots = s.players.filter((p) => p.bot);
    assert.equal(bots.length, 2, JSON.stringify(s.players));
    assert.ok(bots.every((b) => b.acct && !b.strength));
    const start = startOf(server.dir);
    for (const b of bots) assert.ok(Math.abs(start(b.name) - 1200) <= 100, b.name + ' ' + start(b.name)); // Mira is new: 1200
    assert.equal((await state(busy.code, busy.token)).players.filter((p) => p.bot).length, 0);
    assert.equal((await state(priv.code, priv.token)).players.filter((p) => p.bot).length, 0);
    // they can't be set to a level, but the host can remove them
    assert.equal((await mira('botStrength', { code: lone.code, token: lone.token, id: bots[0].id, strength: 'hard' })).status, 400);
    assert.equal((await mira('removeBot', { code: lone.code, token: lone.token, id: bots[0].id })).status, 200);
    byes.forEach((f) => f());
  } finally { server.stop(); fake.stop(); }
});

test('house games: 3 bot lobbies when nothing’s open, gone once nobody’s looking, and a person joining starts one', async () => {
  const fake = await fakeGoogle();
  const server = await startServer({ ...googleEnv(fake), ...FAST, FILL_MS: '600000', HOUSE_GRACE_MS: '800', HOUSE_START_MS: '500' });
  try {
    const guest = api(server.base);
    const state = stateOf(server.base);
    let list = (await guest('publicRooms', {})).rooms;
    // 2 to 4 games of 2 to 5 bots, at random
    assert.ok(list.length >= 2 && list.length <= 4, JSON.stringify(list));
    assert.ok(list.every((r) => r.house && r.open && r.phase === 'lobby' && r.players.length >= 2 && r.players.length <= 5 && r.botNames.length === r.players.length));
    // the roster carries each bot's rating
    assert.ok(list.every((r) => r.roster.length === r.players.length && r.roster.every((p) => p.bot && !p.guest && Number.isInteger(p.rating))));
    const names = list.flatMap((r) => r.players);
    assert.equal(new Set(names).size, names.length); // a bot is in one game at a time
    // spread from about 800 to about 1600: the weakest game's bots near the bottom, the strongest's near the top
    const start = startOf(server.dir);
    const levels = list.map((r) => r.players.map(start).reduce((a, b) => a + b) / r.players.length).sort((a, b) => a - b);
    assert.ok(levels[0] <= 1000 && levels.at(-1) >= 1400, levels.join());
    // looking again doesn't make more
    assert.deepEqual((await guest('publicRooms', {})).rooms.map((r) => r.code).sort(), list.map((r) => r.code).sort());

    // nobody looks for a while: they go
    const old = list.map((r) => r.code);
    await sleep(1300);
    for (const code of old) assert.equal((await guest('join', { name: 'Ana', code })).status, 404, code);

    // fresh ones; Ana joins one, and it starts by itself with her as host
    list = (await guest('publicRooms', {})).rooms;
    const pick = list[0];
    const j = await guest('join', { name: 'Ana', code: pick.code, via: 'public' });
    const bye = stayConnected(server.base, pick.code, j.token);
    await sleep(250);
    let s = await state(pick.code, j.token);
    assert.equal(s.phase, 'lobby');
    assert.equal(s.auto, true);
    assert.ok(s.startsIn > 0 && s.startsIn <= 500, String(s.startsIn));
    assert.equal(s.hostId, null);
    await sleep(700);
    s = await state(pick.code, j.token);
    assert.equal(s.phase, 'game');
    assert.equal(s.auto, false);
    assert.equal(s.hostId, s.me);
    // the others go when nobody's looking; the one being played stays
    await sleep(1300);
    for (const r of list.slice(1)) assert.equal((await guest('join', { name: 'Ben', code: r.code })).status, 404);
    assert.equal((await state(pick.code, j.token)).phase, 'game');

    // a person's open public lobby: listed first, with house games still there to join (made fresh: none was waiting)
    const c = await signIn(server.base, fake, 'g-Mira');
    const mira = api(server.base, c);
    await mira('username', { username: 'Mira' });
    const pub = await mira('create', { settings: { public: true } });
    const bye2 = stayConnected(server.base, pub.code, pub.token);
    await sleep(200);
    list = (await guest('publicRooms', {})).rooms;
    const lobbies = list.filter((r) => r.phase === 'lobby');
    assert.deepEqual([lobbies[0].code, lobbies[0].house], [pub.code, false]);
    assert.ok(lobbies.length >= 3 && lobbies.slice(1).every((r) => r.house), JSON.stringify(lobbies));
    bye(); bye2();
  } finally { server.stop(); fake.stop(); }
});
