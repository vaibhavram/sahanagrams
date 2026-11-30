// Shared by the server tests and the browser tests: start a real server, talk to its API,
// and read a player's live state the way a browser does.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// A fresh server on a random port with an empty state folder. Returns { base, stop }.
// If the port is taken (the server exits), it tries another; it waits up to 20 s for a busy machine.
export async function startServer() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = 3900 + Math.floor(Math.random() * 3000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-'));
    const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), STATE_DIR: dir, RAILWAY_VOLUME_MOUNT_PATH: '' }, stdio: 'ignore' });
    let exited = false;
    proc.on('exit', () => { exited = true; });
    const base = `http://localhost:${port}`;
    for (let i = 0; i < 200 && !exited; i++) {
      try { if ((await fetch(base + '/healthz')).ok) return { base, stop: () => proc.kill() }; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    proc.kill();
  }
  throw new Error('server did not start');
}

// POST /api/<action>; returns the JSON body plus its HTTP status
export const api = (base) => async (action, body) => {
  const r = await fetch(`${base}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};

// The first state message on a player's live stream (with the one-off layout event attached as s.layout).
export const stateOf = (base) => async (code, token) => {
  const ctl = new AbortController();
  const r = await fetch(`${base}/events?code=${code}&token=${token}`, { signal: ctl.signal });
  const reader = r.body.getReader();
  let buf = '';
  for (;;) {
    const { value } = await reader.read();
    buf += new TextDecoder().decode(value);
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
