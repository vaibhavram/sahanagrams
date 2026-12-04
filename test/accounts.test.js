// Accounts (Sign in with Google, through a stand-in), usernames, public rooms, removing people,
// name checks, the room creation limit, stats from finished games, and the telemetry report.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, fakeGoogle, googleEnv, signIn, stayConnected, flipAll } from './helpers.js';

let server, fake, guest;
const as = (cookie) => api(server.base, cookie);
before(async () => {
  fake = await fakeGoogle();
  server = await startServer({ ...googleEnv(fake), ADMIN_KEY: 'k3y' });
  guest = as();
});
after(() => { server.stop(); fake.stop(); });

// a new Google account that has picked its username
async function account(username) {
  const cookie = await signIn(server.base, fake, 'g-' + username);
  assert.equal((await as(cookie)('username', { username })).status, 200);
  return as(cookie);
}

test('signing in, then picking a username: the only name anyone sees', async () => {
  const cookie = await signIn(server.base, fake, 'g-first');
  const me = as(cookie);
  let r = await me('me', {});
  assert.deepEqual([r.google, r.user, r.pending], [true, null, true]);
  assert.match((await me('username', { username: 'no spaces' })).error, /letters, numbers or underscores/);
  assert.match((await me('username', { username: 'sh1thead' })).error, /different username/);
  assert.match((await me('username', { username: 'Bot_2' })).error, /bots/);
  assert.equal((await me('username', { username: 'Vaibhav' })).status, 200);
  r = await me('me', {});
  assert.equal(r.user.username, 'Vaibhav');
  assert.equal(r.user.stats.overall.games, 0);
  assert.equal(r.user.stats.best_steal, null);
  // signing in again later finds the same account
  const again = as(await signIn(server.base, fake, 'g-first'));
  assert.equal((await again('me', {})).user.username, 'Vaibhav');
  // usernames are unique, ignoring case; a username can't be picked twice
  const other = as(await signIn(server.base, fake, 'g-other'));
  assert.match((await other('username', { username: 'vaibhav' })).error, /taken/);
  assert.equal((await me('username', { username: 'Another' })).status, 403);
  // signed out (no session): a guest
  assert.deepEqual((await guest('me', {})).user, null);
  // a signed-in player always plays under their username, whatever name is sent
  const c = await me('create', { name: 'Someone Else' });
  const s = await fetch(`${server.base}/events?code=${c.code}&token=${c.token}`);
  const reader = s.body.getReader();
  let txt = '';
  const dec = new TextDecoder();
    while (!/data: \{"me"[^\n]*\n\n/.test(txt)) txt += dec.decode((await reader.read()).value, { stream: true }); // a whole message (the stream is gzipped, so it can come in pieces)
  reader.cancel();
  assert.equal(JSON.parse(txt.split('data: ').pop().split('\n')[0]).players[0].name, 'Vaibhav');
});

test('guest names can’t be offensive or someone’s username', async () => {
  await account('Sahana');
  const c = await guest('create', { name: 'Leo' });
  assert.equal(c.status, 200);
  for (const name of ['sh1t', 'F.U.C.K', 'big dick']) assert.match((await guest('join', { name, code: c.code })).error, /different name/, name);
  assert.match((await guest('join', { name: 'sahana', code: c.code })).error, /someone’s username/);
  assert.match((await guest('create', { name: 'Sahana' })).error, /someone’s username/);
  assert.equal((await guest('join', { name: 'Cassandra', code: c.code })).status, 200); // contains "ass", but it's fine
});

test('public rooms: only signed-in people start them; listed while the host is here', async () => {
  const host = await account('Mira');
  assert.equal((await guest('create', { name: 'Ana', settings: { public: true } })).status, 403);
  const pub = await host('create', { settings: { public: true, bag: 'half' } });
  const priv = await host('create', { settings: {} });
  const list = async () => (await guest('publicRooms', {})).rooms.map((r) => r.code);
  assert.ok(!(await list()).includes(pub.code), 'host not here yet');
  const bye = stayConnected(server.base, pub.code, pub.token);
  const bye2 = stayConnected(server.base, priv.code, priv.token);
  await new Promise((r) => setTimeout(r, 300));
  let rooms = (await guest('publicRooms', {})).rooms;
  const r = rooms.find((x) => x.code === pub.code);
  assert.ok(r, JSON.stringify(rooms));
  assert.deepEqual([r.host, r.phase, r.open, r.players, r.settings.bag], ['Mira', 'lobby', true, ['Mira'], 'half']);
  assert.ok(!(await list()).includes(priv.code), 'private rooms are never listed');
  // a guest joins from the list; once it starts, it's listed as playing (join → watch)
  const g = await guest('join', { name: 'Ana', code: pub.code, via: 'public' });
  assert.equal(g.status, 200);
  await host('start', { code: pub.code, token: pub.token });
  rooms = (await guest('publicRooms', {})).rooms;
  assert.deepEqual([rooms.find((x) => x.code === pub.code).phase, rooms.find((x) => x.code === pub.code).open], ['game', false]);
  // the host can make it private again in the lobby; a guest host couldn't make it public
  await host('lobby', { code: pub.code, token: pub.token });
  assert.equal((await host('settings', { code: pub.code, token: pub.token, settings: { public: false } })).status, 200);
  assert.ok(!(await list()).includes(pub.code));
  const gh = await guest('create', { name: 'Ana' });
  assert.equal((await guest('settings', { code: gh.code, token: gh.token, settings: { public: true } })).status, 403);
  bye(); bye2();
});

test('the host removes someone: they can’t come back, and mid-game their words stay', async () => {
  const host = await account('Leo');
  const c = await host('create', {});
  const g = await guest('join', { name: 'Pat', code: c.code });
  const w = await guest('join', { name: 'Watcher', code: c.code, watch: true });
  const pid = async (token) => (await fetch(`${server.base}/api/check`, { method: 'POST', body: JSON.stringify({ code: c.code, token }) })).status;
  // only the host can
  const ids = async () => {
    const res = await fetch(`${server.base}/events?code=${c.code}&token=${c.token}`);
    const reader = res.body.getReader();
    let txt = '';
    const dec = new TextDecoder();
    while (!/data: \{"me"[^\n]*\n\n/.test(txt)) txt += dec.decode((await reader.read()).value, { stream: true }); // a whole message (the stream is gzipped, so it can come in pieces)
    reader.cancel();
    return JSON.parse(txt.split('data: ').pop().split('\n')[0]);
  };
  let s = await ids();
  const pat = s.players.find((p) => p.name === 'Pat');
  assert.equal((await guest('kick', { code: c.code, token: g.token, id: s.players[0].id })).status, 400);
  assert.equal((await host('kick', { code: c.code, token: c.token, id: pat.id })).status, 200);
  assert.equal(await pid(g.token), 403);
  assert.match((await guest('check', { code: c.code, token: g.token })).error, /host removed you/);
  assert.match((await guest('join', { name: 'Pat', code: c.code })).error, /host removed you/);
  // watchers too
  s = await ids();
  assert.equal((await host('kick', { code: c.code, token: c.token, id: s.watchers[0].id })).status, 200);
  assert.equal(await pid(w.token), 403);
  // a signed-in player is kept out by account, whatever name they'd use
  const zed = await account('Zed');
  await zed('join', { code: c.code });
  s = await ids();
  await host('kick', { code: c.code, token: c.token, id: s.players.find((p) => p.name === 'Zed').id });
  assert.match((await zed('join', { code: c.code })).error, /host removed you/);
  // mid-game: they're out, their words stay on the table
  const q = await guest('join', { name: 'Quinn', code: c.code });
  await host('addBot', { code: c.code, token: c.token });
  await host('start', { code: c.code, token: c.token });
  s = await ids();
  const quinn = s.players.find((p) => p.name === 'Quinn');
  assert.equal((await host('kick', { code: c.code, token: c.token, id: quinn.id })).status, 200);
  s = await ids();
  assert.equal(s.players.find((p) => p.name === 'Quinn').left, true);
  assert.equal(await pid(q.token), 403);
});

test('a signed-in player takes back their own seat from another device; nobody else can', async () => {
  const kim = await account('Kim');
  const c = await guest('create', { name: 'Host' });
  const first = await kim('join', { code: c.code });
  const second = await kim('join', { code: c.code }); // same account, new device: same seat, new token
  assert.equal(second.status, 200);
  assert.notEqual(second.token, first.token);
  assert.match((await guest('join', { name: 'Kim', code: c.code })).error, /username/);
});

test('finished games count toward each signed-in player’s stats; the report sums up what happened', async () => {
  const a = await account('Ada');
  const b = await account('Bea');
  const c = await a('create', { settings: { bag: 'half' } });
  const j = await b('join', { code: c.code });
  await a('start', { code: c.code, token: c.token });
  await flipAll(a, c.code, [c.token, j.token]);
  assert.equal((await a('end', { code: c.code, token: c.token })).status, 200);
  for (const who of [a, b]) {
    const st = (await who('me', {})).user.stats;
    assert.equal(st.overall.games, 1);
    assert.equal(st.humans.games, 1); // two people, no bots
    assert.equal(st.overall.wins, 1); // nobody scored: a tie for first
  }
  // the report: off without the key
  assert.equal((await fetch(server.base + '/admin/report')).status, 404);
  assert.equal((await fetch(server.base + '/admin/report?key=wrong')).status, 404);
  const rep = await (await fetch(server.base + '/admin/report?key=k3y')).json();
  for (const t of ['signin', 'signup', 'room_create', 'room_join', 'kick']) assert.ok(rep.appEvents[t] > 0, t + ' ' + JSON.stringify(rep.appEvents));
  for (const t of ['game_start', 'game_end']) assert.ok(rep.gameEvents[t] > 0, t + ' ' + JSON.stringify(rep.gameEvents));
  assert.ok(rep.endedBy.find((x) => x.how === 'manual').n >= 1);
  assert.ok(rep.users >= 6);
  // browser errors are recorded too
  await guest('clientError', { msg: 'boom', src: '/app.js', line: 3 });
  const rep2 = await (await fetch(server.base + '/admin/report?key=k3y')).json();
  assert.ok(rep2.errors.some((e) => e.type === 'client_error' && e.msg === 'boom'));
});

test('starting rooms is limited per person (IP)', async () => {
  const s2 = await startServer({ CREATE_LIMIT: '3/600' });
  try {
    // one fixed address: under load, localhost can connect over IPv4 one time and IPv6 the next
    const post = async (action, body) => {
      const r = await fetch(`${s2.base}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.7' }, body: JSON.stringify(body) });
      return { status: r.status, ...(await r.json()) };
    };
    for (let i = 0; i < 3; i++) assert.equal((await post('create', { name: 'Ana' })).status, 200);
    const r = await post('create', { name: 'Ana' });
    assert.equal(r.status, 429);
    assert.match(r.error, /a lot of games/);
  } finally { s2.stop(); }
});

test('the privacy and terms pages are served, and linked from the home screen', async () => {
  for (const [path, heading] of [['/privacy', '<h1>Privacy</h1>'], ['/terms', '<h1>Terms</h1>']]) {
    const r = await fetch(server.base + path);
    assert.equal(r.status, 200, path);
    assert.ok((await r.text()).includes(heading), path);
  }
  const app = await (await fetch(server.base + '/app.js')).text();
  assert.ok(app.includes('href="/privacy"') && app.includes('href="/terms"'));
});

test('the privacy and terms pages don’t name the person running the site', async () => {
  for (const path of ['/privacy', '/terms']) assert.ok(!/Vaibhav|Ramamoorthy/.test(await (await fetch(server.base + path)).text()), path);
});
