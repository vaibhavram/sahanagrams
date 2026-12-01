// npm run dev:signin — runs the app on http://localhost:3000 with a stand-in for Google's sign-in
// page, so signing in, picking a username and public games can be tried without Google credentials.
// The stand-in asks which pretend account to be; each different one is a different person.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3000, FAKE = 3999;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/auth') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><meta name="viewport" content="width=device-width">
      <body style="font:16px system-ui;max-width:420px;margin:80px auto;padding:0 20px">
      <h2>Pretend Google sign-in</h2><p>Only for trying things out locally. Each account name is a different person.</p>
      <form action="/pick"><input name="sub" value="alice" style="font-size:18px;padding:8px" autofocus>
      <input type="hidden" name="redirect_uri" value="${esc(url.searchParams.get('redirect_uri'))}">
      <input type="hidden" name="state" value="${esc(url.searchParams.get('state'))}">
      <button style="font-size:18px;padding:8px 14px">Continue</button></form>`);
  }
  if (url.pathname === '/pick') {
    const back = new URL(url.searchParams.get('redirect_uri'));
    back.searchParams.set('code', url.searchParams.get('sub') || 'alice');
    back.searchParams.set('state', url.searchParams.get('state'));
    res.writeHead(302, { Location: String(back) });
    return res.end();
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const claims = { sub: 'dev-' + new URLSearchParams(body).get('code'), aud: 'dev-client', iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 3600 };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id_token: 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s' }));
  });
}).listen(FAKE);

const app = spawn(process.execPath, ['--watch', 'server.js'], {
  cwd: ROOT, stdio: 'inherit',
  env: { ...process.env, PORT: String(PORT), STATE_DIR: process.env.STATE_DIR || path.join(ROOT, 'state-dev'), RAILWAY_VOLUME_MOUNT_PATH: '',
    GOOGLE_CLIENT_ID: 'dev-client', GOOGLE_CLIENT_SECRET: 'dev', GOOGLE_AUTH_URL: `http://localhost:${FAKE}/auth`, GOOGLE_TOKEN_URL: `http://localhost:${FAKE}/token`,
    ADMIN_KEY: process.env.ADMIN_KEY || 'dev' },
});
process.on('SIGINT', () => { app.kill(); process.exit(0); });
process.on('SIGTERM', () => { app.kill(); process.exit(0); });
