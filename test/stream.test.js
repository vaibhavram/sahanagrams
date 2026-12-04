// Live streams after the perf audit (Vaibhav, 2026-12-04): Railway ended every stream at 15 minutes and pages
// showed "Reconnecting…", and on deploys node never got SIGTERM. Now: node starts directly, a dropped stream
// has a grace period before its person counts as offline, the server ends streams itself every 10–14
// minutes (telling the page to come straight back), and streams are gzipped when the browser accepts it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import zlib from 'node:zlib';
import { startServer, api, stateOf, sleep } from './helpers.js';

test('Railway starts node directly, so SIGTERM reaches the server on a deploy', () => {
  const cfg = fs.readFileSync(new URL('../.railway/railway.ts', import.meta.url), 'utf8');
  assert.match(cfg, /start: "node server\.js"/);
  assert.match(cfg, /volumeMounts: \{ "\/data": /); // the volume with the games and the database stays attached
  assert.ok(!fs.existsSync(new URL('../railway.json', import.meta.url)), 'the old config file is gone');
});

// a raw stream: chunks (decompressed if gzipped) appended to .text, with the response headers
function open(base, code, token, gzip = true) {
  return new Promise((resolve) => {
    const req = http.get(`${base}/events?code=${code}&token=${token}`, { headers: gzip ? { 'Accept-Encoding': 'gzip' } : {} }, (res) => {
      const s = { headers: res.headers, text: '', ended: false, close: () => req.destroy() };
      const body = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
      body.setEncoding('utf8');
      body.on('data', (d) => { s.text += d; });
      body.on('end', () => { s.ended = true; });
      body.on('error', () => {});
      resolve(s);
    });
    req.on('error', () => {});
  });
}
const until = async (f, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await sleep(20); } return true; };

test('a dropped stream stays online for the grace period; back in time, nobody notices', async () => {
  const server = await startServer({ GRACE_MS: '700' });
  try {
    const post = api(server.base);
    const a = await post('create', { name: 'Ann' });
    const b = await post('join', { code: a.code, name: 'Bo' });
    const bo = (s) => s.players.find((p) => p.name === 'Bo');
    let s = await open(server.base, a.code, b.token);
    await until(() => /data: \{"me"/.test(s.text));
    assert.equal(bo(await stateOf(server.base)(a.code, a.token)).online, true);
    // dropped and back within the grace period: still online throughout
    s.close();
    await sleep(200);
    assert.equal(bo(await stateOf(server.base)(a.code, a.token)).online, true);
    s = await open(server.base, a.code, b.token);
    await sleep(900);
    assert.equal(bo(await stateOf(server.base)(a.code, a.token)).online, true);
    // dropped for longer: offline once the grace period is up
    s.close();
    await sleep(300);
    assert.equal(bo(await stateOf(server.base)(a.code, a.token)).online, true);
    await sleep(700);
    assert.equal(bo(await stateOf(server.base)(a.code, a.token)).online, false);
  } finally { server.stop(); }
});

test('the server ends each stream itself after a while, telling the page to reconnect straight away', async () => {
  const server = await startServer({ SSE_CYCLE_MS: '300' });
  try {
    const a = await api(server.base)('create', { name: 'Ann' });
    const s = await open(server.base, a.code, a.token);
    assert.ok(await until(() => s.ended, 2000), 'ended');
    assert.match(s.text, /retry: 250\nevent: reconnect\ndata: \{\}\n\n$/);
  } finally { server.stop(); }
});

test('streams are gzipped when the browser accepts it, and each message arrives at once', async () => {
  const server = await startServer({});
  try {
    const post = api(server.base);
    const a = await post('create', { name: 'Ann' });
    const gz = await open(server.base, a.code, a.token, true);
    const plain = await open(server.base, a.code, a.token, false);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(plain.headers['content-encoding'], undefined);
    for (const s of [gz, plain]) assert.ok(await until(() => /data: \{"me"[^\n]*\n\n/.test(s.text)), 'first state');
    // a change reaches the gzipped stream straight away (flushed, not buffered)
    await post('join', { code: a.code, name: 'Bo' });
    for (const s of [gz, plain]) assert.ok(await until(() => s.text.includes('"Bo"'), 1000), 'Bo shows up');
    gz.close(); plain.close();
  } finally { server.stop(); }
});
