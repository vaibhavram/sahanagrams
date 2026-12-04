// Deploys without interrupting games: the page code's version, /status for scripts/deploy.sh,
// the "restarting" notice on shutdown, and downtime counting like a pause.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, api, stateOf, flipAll, stayConnected } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a restart mid-game: pages are told, the game is saved, and the downtime doesn’t eat the end clock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-deploy-'));
  const s1 = await startServer({ STATE_DIR: dir });
  let s2 = null;
  try {
  const post = api(s1.base);
  const a = await post('create', { name: 'Ana', settings: { bag: 'half' } });
  const b = await post('join', { name: 'Bo', code: a.code });
  await post('start', { code: a.code, token: a.token });

  // nothing being played yet: the lobby counted, no games
  const bye = stayConnected(s1.base, a.code, a.token);
  await sleep(200);
  let st = await (await fetch(s1.base + '/status')).json();
  assert.equal(st.games, 1); // started, and Ana is connected
  assert.equal(st.players, 1);
  assert.match(st.version, /^[0-9a-f]{12}$/);
  // every API answer carries the same version
  const r = await fetch(s1.base + '/api/publicRooms', { method: 'POST', body: '{}' });
  assert.equal(r.headers.get('x-app-version'), st.version);
  bye();
  await sleep(200);
  assert.equal((await (await fetch(s1.base + '/status')).json()).games, 0, 'nobody connected: not counted');

  // empty the bag: the 10 s end clock starts
  await flipAll(post, a.code, [a.token, b.token]);
  const e1 = (await stateOf(s1.base)(a.code, a.token)).game.endsIn;
  assert.ok(e1 > 7000 && e1 <= 10000, String(e1));
  const t1 = Date.now();

  // a page connected when the server stops is told it's restarting, after hello with the version
  const res = await fetch(`${s1.base}/events?code=${a.code}&token=${b.token}`);
  const reader = res.body.getReader();
  let txt = '';
  const dec = new TextDecoder();
  while (!/data: \{"me"[^\n]*\n\n/.test(txt)) txt += dec.decode((await reader.read()).value, { stream: true });
  assert.match(txt, new RegExp('event: hello\\ndata: \\{"v":"' + st.version + '"\\}'));
  s1.stop(); // SIGTERM, like a deploy
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; txt += dec.decode(value, { stream: true }); } } catch { /* the server went away */ }
  assert.match(txt, /event: restarting/);

  // down for 2.5 s, then back with the same saved state
  await sleep(2500);
  s2 = await startServer({ STATE_DIR: dir });
  const e2 = (await stateOf(s2.base)(a.code, a.token)).game.endsIn;
  const up = Date.now() - t1;
  // without the pause the clock would have lost the whole time (e1 - up); it only lost the time it was up
  assert.ok(e2 > e1 - up + 2000, `endsIn ${e1} → ${e2} after ${up} ms`);
  assert.ok(e2 <= e1);
  } finally { s1.stop(); if (s2) s2.stop(); }
});
