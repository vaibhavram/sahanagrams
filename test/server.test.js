// Starts the real server and plays through it over HTTP as two players.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, stateOf, flipAll as flipAllWith } from './helpers.js';
import * as R from '../lib/rules.js';

let server, post, state, BASE;
test.before(async () => {
  server = await startServer({ BOT_FLIP_MS: '300', CLOCK_MS: '100' }); // quicker bots and clock
  BASE = server.base;
  post = api(BASE);
  state = stateOf(BASE);
});
test.after(() => server && server.stop());
const flipAll = (code, tokens) => flipAllWith(post, code, tokens);

test('create, join, play, and a race for the same tiles', async () => {
  const a = await post('create', { name: 'Vaibhav', settings: { bag: 'half' } });
  assert.match(a.code, /^[A-Z]{4}$/);
  assert.equal((await post('start', { code: a.code, token: a.token })).status, 400); // alone
  const b = await post('join', { name: 'Sahana', code: a.code.toLowerCase() });
  assert.ok(b.token);
  assert.equal((await post('join', { name: 'Nobody', code: 'ZZZZ' })).status, 404);
  assert.equal((await post('start', { code: a.code, token: b.token })).status, 400); // not host
  assert.equal((await post('start', { code: a.code, token: a.token })).status, 200);

  let s = await state(a.code, a.token);
  assert.equal(s.phase, 'game');
  assert.equal(s.game.bagLeft, 79);
  assert.equal(s.game.bag, undefined); // the letters are never sent
  assert.equal(s.layout.seed, s.game.seed); // the tile layout comes once, before the state
  assert.equal(s.layout.spots.length, 79);
  assert.ok(s.game.log.every((e) => !('took' in e))); // undo details stay on the server
  assert.equal(s.game.flipper, s.me);

  // only the flipper may flip; turns rotate
  assert.equal((await post('flip', { code: a.code, token: b.token })).status, 400);
  const toks = { [s.me]: a.token };
  const sb = await state(a.code, b.token);
  toks[sb.me] = b.token;
  // flip until the pool holds a 3-letter word, then both claim it at once
  let word = null;
  for (let i = 0; i < 79 && !word; i++) {
    s = await state(a.code, a.token);
    const r = await post('flip', { code: a.code, token: toks[s.game.flipper] });
    assert.equal(r.status, 200, r.error);
    s = await state(a.code, a.token);
    const pool = s.game.pool.map((t) => t.ch).join('');
    for (const w of ['THE', 'AND', 'TEA', 'EAT', 'ATE', 'NET', 'TEN', 'RAN', 'NOT', 'TON', 'ONE', 'EON', 'TOE', 'SEA', 'RAT', 'TAR', 'ART', 'OAR', 'ERA', 'EAR', 'ARE', 'NOR', 'ION', 'TIN', 'SIT', 'ITS', 'SET']) {
      const need = {}; for (const c of w) need[c] = (need[c] || 0) + 1;
      if (Object.keys(need).every((c) => pool.split(c).length - 1 >= need[c])) { word = w; break; }
    }
  }
  assert.ok(word, 'pool never made a word');
  const before = s.game.pool.length;
  const [r1, r2] = await Promise.all([
    post('claim', { code: a.code, token: a.token, word }),
    post('claim', { code: a.code, token: b.token, word }),
  ]);
  const wins = [r1, r2].filter((r) => r.status === 200);
  // the first claim takes the tiles; the second only succeeds if the pool had a second copy of every letter
  s = await state(a.code, a.token);
  const claimed = s.players.flatMap((p) => p.words);
  assert.equal(claimed.length, wins.length);
  assert.equal(s.game.pool.length, before - 3 * wins.length);
  assert.ok(wins.length >= 1);
  assert.equal(s.game.log.length, wins.length);

  // pause: the middle goes face down and nothing moves until someone resumes
  const poolBefore = s.game.pool.map((t) => t.ch).join('');
  assert.equal((await post('pause', { code: a.code, token: b.token })).status, 200);
  s = await state(a.code, a.token);
  assert.equal(s.game.paused.name, 'Sahana');
  assert.ok(s.game.pool.every((t) => t.ch === ''));
  assert.equal((await post('flip', { code: a.code, token: toks[s.game.flipper] })).status, 400);
  assert.equal((await post('claim', { code: a.code, token: a.token, word })).status, 400);
  assert.equal((await post('resume', { code: a.code, token: a.token })).status, 200);
  s = await state(a.code, a.token);
  assert.equal(s.game.paused, null);
  assert.equal(s.game.pool.map((t) => t.ch).join(''), poolBefore);

  // the server rejects a steal of a word that isn't on the table (steal rules themselves are in rules.test.js)
  const bad = await post('claim', { code: a.code, token: b.token, word: word + 'S', selected: ['nope'] });
  assert.equal(bad.status, 400);

  // same name rejoins while the seat is offline → same seat back
  const again = await post('join', { name: 'sahana', code: a.code });
  assert.equal(again.status, 200);
  const s2 = await state(a.code, again.token);
  assert.equal(s2.me, sb.me);
  assert.equal((await post('check', { code: a.code, token: b.token })).status, 403); // old token retired

  // host returns everyone to the lobby
  assert.equal((await post('lobby', { code: a.code, token: a.token })).status, 200);
  s = await state(a.code, a.token);
  assert.equal(s.phase, 'lobby');
  assert.equal(s.game, null);
});

test('the host can add bots, which flip and call words by themselves', async () => {
  const a = await post('create', { name: 'Solo' });
  const g = await post('join', { name: 'Guest', code: a.code });
  assert.equal((await post('addBot', { code: a.code, token: g.token })).status, 400); // host only
  assert.equal((await post('addBot', { code: a.code, token: a.token })).status, 200);
  assert.equal((await post('addBot', { code: a.code, token: a.token })).status, 200);
  let s = await state(a.code, a.token);
  const bots = s.players.filter((p) => p.bot);
  assert.deepEqual(bots.map((p) => p.name), ['Bot 1', 'Bot 2']);
  assert.ok(bots.every((p) => p.online));
  assert.ok(bots.every((p) => p.strength === 'normal'));              // bots start at normal strength
  assert.equal((await post('botStrength', { code: a.code, token: g.token, id: bots[0].id, strength: 'hard' })).status, 400); // host only
  assert.equal((await post('botStrength', { code: a.code, token: a.token, id: bots[0].id, strength: 'silly' })).status, 400);
  assert.equal((await post('botStrength', { code: a.code, token: a.token, id: bots[0].id, strength: 'hard' })).status, 200);
  s = await state(a.code, a.token);
  assert.equal(s.players.find((p) => p.id === bots[0].id).strength, 'hard');
  await post('removeBot', { code: a.code, token: a.token, id: bots[1].id });
  await post('leave', { code: a.code, token: g.token });
  s = await state(a.code, a.token);
  assert.deepEqual(s.players.map((p) => p.name), ['Solo', 'Bot 1']);

  // one human + one bot is enough to start
  assert.equal((await post('start', { code: a.code, token: a.token })).status, 200);
  const t0 = Date.now();
  let myFlips = 0, botFlipped = false, botClaimed = false;
  while (Date.now() - t0 < 40000 && !(botFlipped && botClaimed)) {
    s = await state(a.code, a.token);
    // stop flipping once there's plenty in the middle: bots only call words after 1.2 s of quiet
    if (s.game.flipper === s.me && s.game.pool.length < 12 && (await post('flip', { code: a.code, token: a.token })).status === 200) myFlips++;
    s = await state(a.code, a.token);
    if (144 - s.game.bagLeft > myFlips) botFlipped = true;
    if (s.game.log.some((e) => e.pid === bots[0].id)) botClaimed = true;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.ok(botFlipped, 'bot never flipped');
  assert.ok(botClaimed, 'bot never called a word');
});

test('the host can remove a bot mid-game: it leaves like a player, its words stay, and the turn passes on', async () => {
  const a = await post('create', { name: 'Host', settings: { autoFlip: 0 } });
  const g = await post('join', { name: 'Gus', code: a.code });
  await post('addBot', { code: a.code, token: a.token });
  await post('addBot', { code: a.code, token: a.token });
  assert.equal((await post('start', { code: a.code, token: a.token })).status, 200);
  await post('pause', { code: a.code, token: a.token }); // the bots sit still
  let s = await state(a.code, a.token);
  const [b1, b2] = s.players.filter((p) => p.bot);
  assert.equal((await post('removeBot', { code: a.code, token: g.token, id: b1.id })).status, 400, 'host only');
  assert.equal((await post('removeBot', { code: a.code, token: a.token, id: b1.id })).status, 200);
  s = await state(a.code, a.token);
  assert.equal(s.phase, 'game');
  assert.equal(s.players.find((p) => p.id === b1.id).left, true);
  assert.equal(s.players.find((p) => p.id === b2.id).left, false);
  assert.notEqual(s.game.flipper, b1.id);
  assert.equal((await post('removeBot', { code: a.code, token: a.token, id: b1.id })).status, 400, 'already gone');
  assert.equal((await post('removeBot', { code: a.code, token: a.token, id: s.players.find((p) => p.name === 'Gus').id })).status, 400, 'people are kicked, not removed as bots');
});

test('invite links serve the page', async () => {
  const r = await fetch(BASE + '/ABCD');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<div id="app">/);
  assert.equal((await fetch(BASE + '/../server.js')).status, 404);
});

test('chat: players and watchers send messages, reactions and tried words are listed in order, moves carry their time, and none of it is archived', async () => {
  const a = await post('create', { name: 'Vee', settings: { bag: 'half', autoFlip: 0 } });
  const b = await post('join', { name: 'Kit', code: a.code });
  assert.equal((await post('chat', { code: a.code, token: a.token, text: 'hi' })).status, 400, 'not before the game');
  await post('start', { code: a.code, token: a.token });
  const w = await post('join', { name: 'Wes', code: a.code, watch: true });
  // messages: trimmed, spaces squashed, at most 200 characters; empty ones refused; strangers can't
  assert.equal((await post('chat', { code: a.code, token: a.token, text: '  hello   there  ' })).status, 200);
  assert.equal((await post('chat', { code: a.code, token: w.token, text: 'go Kit!' })).status, 200);
  assert.equal((await post('chat', { code: a.code, token: b.token, text: 'x'.repeat(300) })).status, 200);
  assert.equal((await post('chat', { code: a.code, token: b.token, text: '   ' })).status, 400);
  assert.equal((await post('chat', { code: a.code, token: 'nope', text: 'hi' })).status, 403);
  let s = await state(a.code, b.token);
  assert.deepEqual(s.game.chat.map((m) => [m.name, m.text.length > 40 ? m.text.length : m.text, !!m.watcher]), [['Vee', 'hello there', false], ['Wes', 'go Kit!', true], ['Kit', 200, false]]);
  assert.ok(s.game.chat.every((m) => m.id && m.at && m.pid));
  assert.deepEqual((await state(a.code, w.token)).game.chat.length, 3, 'watchers see it too');
  // too many too fast
  let limited = false;
  for (let i = 0; i < 10 && !limited; i++) limited = (await post('chat', { code: a.code, token: b.token, text: 'spam ' + i })).status === 429;
  assert.ok(limited, 'rate limited');
  // a move carries its time; a reaction is listed (and taken back off the list)
  for (let i = 0; i < 12; i++) await flipAll(a.code, [a.token, b.token]).catch(() => {});
  s = await state(a.code, a.token);
  const m = (await import('./e2e/browser.js')).findMove(s, { poolOnly: true });
  await post('claim', { code: a.code, token: a.token, word: m.word });
  s = await state(a.code, a.token);
  const claim = s.game.log.find((e) => e.t === 'claim');
  assert.ok(claim.at > s.game.chat[0].at, 'the move is timed');
  await post('react', { code: a.code, token: b.token, wid: claim.wid, emoji: 'clap' });
  await post('react', { code: a.code, token: w.token, wid: claim.wid, emoji: 'wow' });
  s = await state(a.code, a.token);
  assert.deepEqual(s.game.rxLog.map((r) => [r.emoji, r.word]), [['clap', m.word], ['wow', m.word]]);
  await post('react', { code: a.code, token: b.token, wid: claim.wid, emoji: 'clap' }); // taken back
  assert.deepEqual((await state(a.code, a.token)).game.rxLog.map((r) => r.emoji), ['wow']);
  // a word that couldn't count for any reason goes in the chat's tries (letters missing, too short); said again, it
  // moves down rather than repeating; offensive ones aren't listed
  assert.equal((await post('claim', { code: a.code, token: b.token, word: 'qzqzx' })).status, 400);
  assert.equal((await post('claim', { code: a.code, token: b.token, word: 'ox' })).status, 400);
  assert.equal((await post('claim', { code: a.code, token: b.token, word: 'qzqzx' })).status, 400);
  assert.equal((await post('claim', { code: a.code, token: b.token, word: 'fuck' })).status, 400);
  s = await state(a.code, w.token);
  assert.deepEqual(s.game.tries.map((t) => [t.name, t.word]), [['Kit', 'OX'], ['Kit', 'QZQZX']]);
  assert.equal(s.game.tries[0].why, 'too short');
  assert.match(s.game.tries[1].why, /^the middle is missing (Q, Z|Z, Q)/);
  // the game ends: still chatting on the end screen, but the archived end screen has no chat
  await flipAll(a.code, [a.token, b.token]);
  await post('end', { code: a.code, token: a.token });
  assert.equal((await state(a.code, a.token)).game.over, true);
  assert.equal((await post('chat', { code: a.code, token: w.token, text: 'gg' })).status, 200); // (Kit is still rate limited)
  const { DatabaseSync } = await import('node:sqlite');
  const zlib = await import('node:zlib');
  const db = new DatabaseSync(server.dir + '/sahanagrams.db', { readOnly: true });
  const row = db.prepare('SELECT state FROM game_archive ORDER BY ended_at DESC LIMIT 1').get();
  db.close();
  const arch = JSON.parse(zlib.gunzipSync(row.state));
  assert.ok(arch.game.log.length > 0);
  assert.equal(arch.game.chat, undefined);
  assert.equal(arch.game.rxLog, undefined);
  assert.equal(arch.game.tries, undefined);
});

test('watchers see the game but can’t play, and the host can restart', async () => {
  const a = await post('create', { name: 'Host', settings: { bag: 'half' } });
  const b = await post('join', { name: 'Player', code: a.code });
  const w = await post('join', { name: 'Peeker', code: a.code, watch: true });
  assert.equal(w.watching, true);
  let s = await state(a.code, w.token);
  assert.deepEqual(s.players.map((p) => p.name), ['Host', 'Player']);
  assert.deepEqual(s.watchers.map((x) => x.name), ['Peeker']);

  // in the lobby, switching is immediate both ways (same token keeps working)
  assert.equal((await post('watch', { code: a.code, token: w.token, play: true })).status, 200);
  assert.equal((await state(a.code, w.token)).players.length, 3);
  assert.equal((await post('watch', { code: a.code, token: w.token, play: false })).status, 200);
  assert.equal((await state(a.code, w.token)).players.length, 2);

  assert.equal((await post('start', { code: a.code, token: a.token })).status, 200);
  // joining once the game is going: watch
  const late = await post('join', { name: 'Late', code: a.code });
  assert.equal(late.watching, true);
  s = await state(a.code, late.token);
  assert.equal(s.phase, 'game');
  assert.equal(s.game.pool.length, 0);
  assert.ok(s.layout); // watchers get the face-down tiles too
  assert.ok(s.game.origins, 'watchers get word histories during play');
  assert.ok(!('origins' in (await state(a.code, a.token)).game), 'players only while paused or at the end');
  assert.equal(s.watchers.length, 2);
  for (const [act, body] of [['flip', {}], ['claim', { word: 'CAT' }], ['pause', {}], ['end', {}]]) {
    const r = await post(act, { code: a.code, token: late.token, ...body });
    assert.equal(r.status, 400, act);
    assert.match(r.error, /watching/);
  }
  // players can't switch to watching mid-game
  assert.equal((await post('watch', { code: a.code, token: b.token, play: false })).status, 400);

  await post('flip', { code: a.code, token: a.token });
  assert.equal((await state(a.code, a.token)).game.pool.length, 1);

  // Late asks to play next; only the host can restart; the restart is a fresh game with Late in it
  assert.equal((await post('watch', { code: a.code, token: late.token, play: true })).status, 200);
  assert.equal((await state(a.code, late.token)).watchers.find((x) => x.name === 'Late').next, true);
  assert.equal((await post('restart', { code: a.code, token: b.token })).status, 400);
  assert.equal((await post('restart', { code: a.code, token: a.token })).status, 200);
  s = await state(a.code, late.token);
  assert.equal(s.phase, 'game');
  assert.equal(s.game.pool.length, 0);
  assert.equal(s.game.bagLeft, s.game.total);
  assert.deepEqual(s.players.map((p) => p.name), ['Host', 'Player', 'Late']);
  assert.deepEqual(s.watchers.map((x) => x.name), ['Peeker']);
  assert.ok(s.players.every((p) => !p.words.length));
  assert.equal(s.game.flipper, s.players[0].id);
  assert.equal((await post('flip', { code: a.code, token: late.token })).status, 400); // a player now, but not their turn
  assert.match((await post('flip', { code: a.code, token: late.token })).error, /turn/);

  // a watcher leaving just goes
  assert.equal((await post('leave', { code: a.code, token: w.token })).status, 200);
  assert.equal((await state(a.code, a.token)).watchers.length, 0);
});

test('six seats; anyone past that watches', async () => {
  const a = await post('create', { name: 'Host' });
  for (let i = 0; i < 5; i++) assert.equal((await post('addBot', { code: a.code, token: a.token })).status, 200);
  assert.equal((await post('addBot', { code: a.code, token: a.token })).status, 400);
  const x = await post('join', { name: 'Seventh', code: a.code });
  assert.equal(x.watching, true);
  assert.equal((await post('watch', { code: a.code, token: x.token, play: true })).status, 400);
});

test('a word the list turns down shows in the play by play, and can be accepted while paused', async () => {
  const a = await post('create', { name: 'Host', settings: { bag: 'half' } });
  const b = await post('join', { name: 'Guest', code: a.code });
  await post('start', { code: a.code, token: a.token });
  for (let i = 0; i < 5; i++) await post('flip', { code: a.code, token: (await state(a.code, a.token)).game.flipper === (await state(a.code, a.token)).me ? a.token : b.token });
  let s = await state(a.code, a.token);
  const letters = s.game.pool.map((t) => t.ch).join('');
  // a made-up word from the middle's letters, one the list doesn't have, gets logged
  // (checked against the list first, so a real word isn't claimed by accident)
  const dict = R.loadDict(new URL('../data/words.json', import.meta.url).pathname);
  const tries = [];
  for (let n = 4; n >= 3; n--) for (let i = 0; i + n <= letters.length; i++) tries.push(letters.slice(i, i + n), [...letters.slice(i, i + n)].reverse().join(''));
  const made = tries.find((w) => !R.isWord(dict, R.cleanSettings(s.settings), w));
  assert.ok(made, 'found a non-word in ' + letters);
  const r = await post('claim', { code: a.code, token: b.token, word: made });
  assert.equal(r.status, 400);
  assert.match(r.error, /accept it/);
  s = await state(a.code, a.token);
  const rej = s.game.log[0];
  assert.equal(rej.t, 'rejected');
  assert.equal(rej.word, made);
  assert.equal(rej.name, 'Guest');
  assert.ok(!('rem' in rej));
  // letters that aren't there: not logged
  await post('claim', { code: a.code, token: b.token, word: 'QQQQ' });
  assert.equal((await state(a.code, a.token)).game.log.length, 1);
  assert.equal((await post('accept', { code: a.code, token: a.token, id: rej.id })).status, 400); // not paused
  await post('pause', { code: a.code, token: a.token });
  s = await state(a.code, a.token);
  assert.equal(s.game.log[0].accept, true);
  assert.equal((await post('accept', { code: a.code, token: a.token, id: rej.id })).status, 200);
  s = await state(a.code, a.token);
  assert.deepEqual(s.players.find((p) => p.name === 'Guest').words.map((w) => w.text), [made]);
  assert.equal(s.game.log[0].t, 'claim');
  assert.equal(s.game.log[0].accepted.name, 'Host');
  assert.equal(s.game.log[0].undo, true);                          // and it can be undone again
});

test('the game ends the set time after the last flip; pausing freezes the clock', async () => {
  assert.equal((await post('create', { name: 'X', settings: { endAfter: 15 } })).status, 200);
  const a = await post('create', { name: 'Host', settings: { bag: 'half', endAfter: 10 } });
  const b = await post('join', { name: 'Guest', code: a.code });
  let s = await state(a.code, a.token);
  assert.equal(s.settings.endAfter, 10);
  await post('settings', { code: a.code, token: a.token, settings: { endAfter: 15 } }); // not an option: unchanged
  assert.equal((await state(a.code, a.token)).settings.endAfter, 10);
  await post('start', { code: a.code, token: a.token });
  assert.equal((await state(a.code, a.token)).game.endsIn, null);      // no clock while there are tiles to flip
  await flipAll(a.code, [a.token, b.token]);
  s = await state(a.code, a.token);
  assert.equal(s.game.bagLeft, 0);
  assert.ok(s.game.endsIn > 9000 && s.game.endsIn <= 10000, String(s.game.endsIn));
  const atPause = s.game.endsIn;
  await post('pause', { code: a.code, token: b.token });
  assert.equal((await state(a.code, a.token)).game.endsIn, null);
  await new Promise((r) => setTimeout(r, 1500));
  await post('resume', { code: a.code, token: b.token });
  s = await state(a.code, a.token);
  // the paused 1.5 s don't count, and resuming doesn't start it over either
  assert.ok(s.game.endsIn <= atPause && s.game.endsIn > atPause - 1000, `carries on where it stopped: ${atPause} → ${s.game.endsIn}`);
  assert.equal(s.game.over, false);
  await new Promise((r) => setTimeout(r, s.game.endsIn + 800));
  s = await state(a.code, a.token);
  assert.equal(s.game.over, true);
  assert.match(s.game.endNote, /Time’s up: 10 seconds after the last tile was flipped/);
  assert.equal(s.game.endsIn, null);
});

test('pages at the old address redirect to sahanagrams.com; the API and live updates there still work', async () => {
  const { request } = await import('node:http');
  const port = new URL(server.base).port;
  const get = (path, method = 'GET') => new Promise((resolve, reject) => {
    const r = request({ host: 'localhost', port, path, method, headers: { Host: 'sahanagrams.vaibhavramamoorthy.com' } }, (res) => { res.resume(); resolve(res); });
    r.on('error', reject);
    r.end();
  });
  for (const path of ['/', '/ABCD', '/privacy', '/app.js?x=1']) {
    const res = await get(path);
    assert.equal(res.statusCode, 301, path);
    assert.equal(res.headers.location, 'https://sahanagrams.com' + path);
  }
  assert.equal((await get('/healthz')).statusCode, 200);
  assert.notEqual((await get('/api/me', 'POST')).statusCode, 301);
  // the new address itself (and localhost) is served as usual, with link previews pointing at it
  const page = await (await fetch(server.base + '/WXYZ')).text();
  assert.ok(page.includes('<meta property="og:url" content="https://sahanagrams.com/WXYZ">'), 'invite preview url');
  assert.ok(page.includes('https://sahanagrams.com/og.jpg'));
});

test('definitions: a word’s own, a form’s base word, and none', async () => {
  const rain = await post('define', { word: 'rain' });
  assert.equal(rain.word, 'RAIN');
  assert.equal(rain.base, null);
  assert.ok(rain.senses.length >= 1 && rain.senses.length <= 3);
  assert.ok(rain.senses.every((x) => ['noun', 'verb', 'adjective', 'adverb'].includes(x.pos) && x.def.length > 5));
  assert.match(rain.senses[0].def, /water/);
  const geese = await post('define', { word: 'GEESE' });
  assert.equal(geese.base, 'GOOSE');
  assert.ok(geese.senses.length > 0);
  assert.deepEqual((await post('define', { word: 'ZZZQ' })).senses, []);
  assert.equal((await post('define', { word: 'not a word!' })).status, 400);
});

test('emoji reactions: players and watchers react to words, take them back, and they follow the word', async () => {
  const a = await post('create', { name: 'Host', settings: { bag: 'half' } });
  const b = await post('join', { name: 'Guest', code: a.code });
  const w = await post('join', { name: 'Fan', code: a.code, watch: true });
  assert.equal((await post('react', { code: a.code, token: a.token, wid: 'x', emoji: 'clap' })).status, 400); // no game yet
  await post('start', { code: a.code, token: a.token });
  // flip until three letters in the middle make a word, and make it
  const dict = R.loadDict(new URL('../data/words.json', import.meta.url).pathname);
  const S = R.cleanSettings({ bag: 'half' });
  let wid = null;
  for (let i = 0; i < 60 && !wid; i++) {
    for (const t of [a.token, b.token]) if ((await post('flip', { code: a.code, token: t })).status === 200) break;
    const L = (await state(a.code, a.token)).game.pool.map((x) => x.ch);
    let word = null;
    for (let x = 0; x < L.length && !word; x++) for (let y = 0; y < L.length && !word; y++) for (let z = 0; z < L.length && !word; z++)
      if (x !== y && y !== z && x !== z && R.isWord(dict, S, L[x] + L[y] + L[z])) word = L[x] + L[y] + L[z];
    if (word && (await post('claim', { code: a.code, token: b.token, word })).status === 200)
      wid = (await state(a.code, a.token)).players.find((p) => p.name === 'Guest').words[0].id;
  }
  assert.ok(wid, 'a word was made');
  const reacts = async () => (await state(a.code, a.token)).game.reacts;
  assert.equal((await post('react', { code: a.code, token: a.token, wid, emoji: 'clap' })).status, 200);
  assert.equal((await post('react', { code: a.code, token: w.token, wid, emoji: 'clap' })).status, 200); // watchers too
  assert.equal((await post('react', { code: a.code, token: b.token, wid, emoji: 'heart' })).status, 200); // your own word too
  let rx = (await reacts())[wid];
  assert.equal(rx.clap.length, 2);
  assert.equal(rx.heart.length, 1);
  // again: takes it back
  assert.equal((await post('react', { code: a.code, token: a.token, wid, emoji: 'clap' })).on, false);
  rx = (await reacts())[wid];
  assert.equal(rx.clap.length, 1);
  assert.equal((await post('react', { code: a.code, token: b.token, wid, emoji: 'heart' })).status, 200);
  assert.ok(!('heart' in (await reacts())[wid]), 'an emoji nobody has on any more is dropped');
  // only these emoji, only words made in this game
  assert.equal((await post('react', { code: a.code, token: a.token, wid, emoji: 'poop' })).status, 400);
  assert.equal((await post('react', { code: a.code, token: a.token, wid: 'nope', emoji: 'clap' })).status, 400);
  // too many too fast
  let last;
  for (let i = 0; i < 25; i++) last = await post('react', { code: a.code, token: a.token, wid, emoji: 'wow' });
  assert.equal(last.status, 429);
});
