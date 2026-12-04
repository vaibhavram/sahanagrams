// Shared by the server tests and the browser tests: start a real server, talk to its API,
// and read a player's live state the way a browser does.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// A fresh server on a random port with an empty state folder. Returns { base, dir (its state folder), stop }.
// If the port is taken (the server exits), it tries another; it waits up to 20 s for a busy machine.
// env: extra environment, e.g. googleEnv(fake) or CREATE_LIMIT. GRACE_MS is 1 (a closed stream is offline at once)
// unless a test sets it.
export async function startServer(env = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = env.PORT || 3900 + Math.floor(Math.random() * 3000);
    const dir = env.STATE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'sg-'));
    const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), STATE_DIR: dir, RAILWAY_VOLUME_MOUNT_PATH: '', GRACE_MS: '1', ...env }, stdio: process.env.SG_DEBUG ? 'inherit' : 'ignore' }); // SG_DEBUG=1 shows the server's output
    let exited = false;
    proc.on('exit', () => { exited = true; });
    const base = `http://localhost:${port}`;
    for (let i = 0; i < 200 && !exited; i++) {
      try { if ((await fetch(base + '/healthz')).ok) return { base, dir, stop: () => proc.kill() }; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    proc.kill();
  }
  throw new Error('server did not start');
}

// POST /api/<action>; returns the JSON body plus its HTTP status. cookie: a signed-in session (signIn).
export const api = (base, cookie) => async (action, body) => {
  const r = await fetch(`${base}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};

// The first state message on a player's live stream (with the one-off layout event attached as s.layout).
export const stateOf = (base) => async (code, token) => {
  const ctl = new AbortController();
  const r = await fetch(`${base}/events?code=${code}&token=${token}`, { signal: ctl.signal });
  const reader = r.body.getReader();
  let buf = '';
  const dec = new TextDecoder();
  for (;;) {
    const { value } = await reader.read();
    buf += dec.decode(value, { stream: true });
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
};

// Flips every tile left in the bag, by whoever's turn it is.
export async function flipAll(post, code, tokens) {
  for (let i = 0; i < 400; i++) {
    let flipped = false, empty = false;
    for (const t of tokens) {
      const r = await post('flip', { code, token: t });
      if (r.status === 200) { flipped = true; break; }
      if (/empty|over/.test(r.error)) empty = true;
    }
    if (empty && !flipped) return;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A stand-in for Google's sign-in: /auth sends the browser straight back signed in as fake.nextSub,
// and /token hands out an ID token for it. Point the server at it with googleEnv(fake).
export async function fakeGoogle() {
  const fake = { nextSub: 'sub-1' };
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/auth') {
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', fake.nextSub);
      back.searchParams.set('state', url.searchParams.get('state'));
      res.writeHead(302, { Location: String(back) });
      return res.end();
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const sub = new URLSearchParams(body).get('code');
      const claims = { sub, aud: 'test-client', iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 3600 };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id_token: 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s' }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  fake.url = 'http://localhost:' + srv.address().port;
  fake.stop = () => srv.close();
  return fake;
}
export const googleEnv = (fake) => ({ GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_AUTH_URL: fake.url + '/auth', GOOGLE_TOKEN_URL: fake.url + '/token' });

// Signs in through the real redirect flow as the given Google account; returns the session cookie.
export async function signIn(base, fake, sub) {
  fake.nextSub = sub;
  const go = (url, cookie) => fetch(url, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  const r1 = await go(base + '/auth/google');
  const state = r1.headers.get('set-cookie').split(';')[0];
  const r2 = await go(r1.headers.get('location'));
  const r3 = await go(r2.headers.get('location'), state);
  const session = r3.headers.getSetCookie().find((c) => c.startsWith('sg_session='));
  if (!session) throw new Error('sign in failed: ' + r3.headers.get('location'));
  return session.split(';')[0];
}

// Stays connected to a room's live stream (so the server counts this person as here). Returns a stop function.
export function stayConnected(base, code, token) {
  const ctl = new AbortController();
  fetch(`${base}/events?code=${code}&token=${token}`, { signal: ctl.signal }).then((r) => r.body.getReader().read()).catch(() => {});
  return () => ctl.abort();
}
