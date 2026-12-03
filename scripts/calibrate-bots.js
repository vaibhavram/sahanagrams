// npm run calibrate-bots [games]: rates the bot skill dial. Bots of skills 0, 0.1, … 1 play each other in
// fast-forward (scripts/botsim.js, the real rules), every pair in a game counts as a head-to-head, and the
// ratings are fitted (lib/elo.js) with Normal at 1200. Writes data/bot-elo.json, which botElo(skill) and
// skillForElo(elo) in lib/rules.js read. Runs on all cores; 800 games take a few minutes.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as R from '../lib/rules.js';
import { fit, monotone, pairs, START } from '../lib/elo.js';
import { simulate } from './botsim.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GRID = [0, 0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.8, 0.9, 1]; // includes easy (0.25), normal (0.5), hard (0.75)
const OUT = path.join(ROOT, 'data', 'bot-elo.json');

// A worker plays its share: mostly 2-bot games between nearby skills (far-apart games teach nothing:
// the stronger bot always wins), some 3-bot games, like real tables. Prints one JSON line per game.
function work(n) {
  const dict = R.loadDict(path.join(ROOT, 'data', 'words.json'));
  for (let g = 0; g < n; g++) {
    const i = Math.floor(Math.random() * GRID.length);
    const near = () => Math.min(GRID.length - 1, Math.max(0, i + (Math.floor(Math.random() * 7) - 3)));
    const seats = [i, near()];
    if (Math.random() < 0.3) seats.push(near());
    const skills = seats.map((k) => GRID[k]);
    const r = simulate(dict, skills);
    process.stdout.write(JSON.stringify({ skills, scores: r.stats.map((s) => s.score) }) + '\n');
  }
}

async function main() {
  const games = Number(process.argv[2]) || 800;
  const cores = Math.max(1, os.cpus().length);
  const per = Math.ceil(games / cores);
  const t0 = Date.now();
  const lines = [];
  await Promise.all(Array.from({ length: cores }, () => new Promise((done) => {
    const w = fork(fileURLToPath(import.meta.url), ['--worker', String(per)], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
    let buf = '';
    w.stdout.on('data', (d) => {
      buf += d;
      let k;
      while ((k = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, k))); buf = buf.slice(k + 1); if (lines.length % 50 === 0) process.stderr.write(`  ${lines.length} games\n`); }
    });
    w.on('exit', done);
  })));
  const results = [];
  for (const g of lines) for (const [a, b, s] of pairs(g.scores)) if (g.skills[a] !== g.skills[b]) results.push([String(g.skills[a]), String(g.skills[b]), s]);
  const raw = fit(results, { order: GRID.map(String), anchor: [String(R.BOT_LEVELS.normal), START] });
  const elo = monotone(GRID.map((s) => raw[String(s)]));
  // shift so Normal is exactly 1200 after smoothing
  const at = (s) => { const i = GRID.indexOf(s); return elo[i]; };
  const shift = START - at(R.BOT_LEVELS.normal);
  const points = GRID.map((s, i) => [s, Math.round(elo[i] + shift)]);
  const out = { made: new Date().toISOString().slice(0, 10), games: lines.length, anchor: 'normal = ' + START, scale: 400, points };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
  console.log(`${lines.length} games in ${((Date.now() - t0) / 60e3).toFixed(1)} min → ${path.relative(ROOT, OUT)}`);
  for (const [s, e] of points) console.log(`  skill ${s.toFixed(2)}  ELO ${e}${Object.entries(R.BOT_LEVELS).filter(([, v]) => v === s).map(([k]) => '  ← ' + k).join('')}`);
}

if (process.argv[2] === '--worker') work(Number(process.argv[3]));
else main();
