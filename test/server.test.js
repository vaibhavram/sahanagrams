// Starts the real server and plays through it over HTTP as two players.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}`;
let proc;

test.before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-'));
  proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), STATE_DIR: dir, RAILWAY_VOLUME_MOUNT_PATH: '' }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(BASE + '/healthz')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
test.after(() => proc && proc.kill());

const post = async (action, body) => {
  const r = await fetch(`${BASE}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};

// reads the first state message from a player's live stream
async function state(code, token) {
  const ctl = new AbortController();
  const r = await fetch(`${BASE}/events?code=${code}&token=${token}`, { signal: ctl.signal });
  const reader = r.body.getReader();
  let buf = '';
  for (;;) {
    const { value } = await reader.read();
    buf += new TextDecoder().decode(value);
    // skip the one-off "layout" event; the first plain message is the state
    const blocks = buf.split('\n\n').slice(0, -1);
    const m = blocks.find((b) => b.startsWith('data: '));
    if (m) {
      ctl.abort();
      const s = JSON.parse(m.slice(6));
      const l = blocks.find((b) => b.startsWith('event: layout'));
      if (l) s.layout = JSON.parse(l.split('data: ')[1]);
      return s;
    }
  }
}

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
    if (s.game.flipper === s.me && (await post('flip', { code: a.code, token: a.token })).status === 200) myFlips++;
    s = await state(a.code, a.token);
    if (144 - s.game.bagLeft > myFlips) botFlipped = true;
    if (s.game.log.some((e) => e.pid === bots[0].id)) botClaimed = true;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.ok(botFlipped, 'bot never flipped');
  assert.ok(botClaimed, 'bot never called a word');
});

test('invite links serve the page', async () => {
  const r = await fetch(BASE + '/ABCD');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<div id="app">/);
  assert.equal((await fetch(BASE + '/../server.js')).status, 404);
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

test('five seats; anyone past that watches', async () => {
  const a = await post('create', { name: 'Host' });
  for (let i = 0; i < 4; i++) assert.equal((await post('addBot', { code: a.code, token: a.token })).status, 200);
  assert.equal((await post('addBot', { code: a.code, token: a.token })).status, 400);
  const x = await post('join', { name: 'Sixth', code: a.code });
  assert.equal(x.watching, true);
  assert.equal((await post('watch', { code: a.code, token: x.token, play: true })).status, 400);
});

test('a word the list turns down shows in the play by play, and can be accepted while paused', async () => {
  const a = await post('create', { name: 'Host', settings: { bag: 'half', minLen: 3 } });
  const b = await post('join', { name: 'Guest', code: a.code });
  await post('start', { code: a.code, token: a.token });
  for (let i = 0; i < 5; i++) await post('flip', { code: a.code, token: (await state(a.code, a.token)).game.flipper === (await state(a.code, a.token)).me ? a.token : b.token });
  let s = await state(a.code, a.token);
  const letters = s.game.pool.map((t) => t.ch).join('');
  // made-up words from the middle's letters: one the list doesn't have gets logged
  let made = null;
  for (const w of [letters.slice(0, 4), letters.slice(1, 5), letters.slice(0, 3), [...letters].reverse().join('').slice(0, 4)]) {
    const r = await post('claim', { code: a.code, token: b.token, word: w });
    if (r.status === 400 && /accept it/.test(r.error)) { made = w; break; }
  }
  assert.ok(made, 'found a non-word in ' + letters);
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
