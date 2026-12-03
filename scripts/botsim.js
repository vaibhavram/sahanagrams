// npm run botsim [games] [levels]: plays bot-only games in fast-forward with the real rules and
// bot profiles, and prints how each level does. For tuning BOT_PROFILES in lib/rules.js.
// e.g. npm run botsim            20 games of easy vs normal vs hard
//      npm run botsim 10 hard,hard   10 games of two hard bots
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../lib/rules.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TICK = 250, FLIP_MS = 2200; // bots flip on their turn after 2.2 s, as on the server

// One game. levels: level names or skills (0 to 1), e.g. ['easy', 'normal', 0.65]. Returns per-bot stats.
export function simulate(dict, levels, { settings = R.cleanSettings({}), rand = Math.random } = {}) {
  const g = R.newGame(settings);
  const players = levels.map((lv, i) => ({ id: 'p' + i, name: lv + ' ' + (i + 1), level: lv, words: [] }));
  const mem = players.map(() => ({ seen: new Map() }));
  const stats = players.map((p) => ({ level: p.level, claims: 0, steals: 0, letters: 0, longest: 0, waited: 0 }));
  g.flipper = players[0].id;
  let t = 0, lastAction = 0, sig = null, moves = [], endAt = null;
  for (; t < 60 * 60e3; t += TICK) {
    // claims: every bot looks, then one of those ready calls
    const s = g.pool.map((x) => x.id).join() + '/' + players.map((p) => p.words.map((w) => w.id).join()).join(';');
    if (s !== sig) { sig = s; moves = g.pool.length ? R.botMoves(dict, settings, g, players) : []; }
    const ready = [];
    players.forEach((p, i) => { const pick = R.botStep(mem[i], moves, R.botProfile(p.level), t, rand); if (pick) ready.push({ i, ...pick }); });
    if (ready.length) {
      const { i, move, waited } = ready[Math.floor(rand() * ready.length)];
      R.commit(g, players, players[i].id, move);
      R.botRest(mem[i], R.botProfile(players[i].level), t);
      const st = stats[i];
      st.claims++; st.letters += move.word.length; st.waited += waited;
      if (move.chosen.length) st.steals++;
      st.longest = Math.max(st.longest, move.word.length);
      lastAction = t;
      continue;
    }
    // flips: the flipper flips after 2.2 s of quiet; then it's the next player's turn
    if (g.bag.length && t - lastAction >= FLIP_MS) {
      R.flip(g);
      const k = players.findIndex((p) => p.id === g.flipper);
      g.flipper = players[(k + 1) % players.length].id;
      lastAction = t;
      if (!g.bag.length) endAt = t + settings.endAfter * 1000; // the end timer, from the last flip
    }
    if (endAt !== null && t >= endAt) break;
  }
  players.forEach((p, i) => { stats[i].score = p.words.reduce((n, w) => n + w.text.length - 2, 0); });
  return { stats, minutes: t / 60e3 };
}

// Averages over many games, by level.
export function report(dict, games, levels) {
  const by = {};
  let minutes = 0;
  for (let n = 0; n < games; n++) {
    const r = simulate(dict, levels);
    minutes += r.minutes;
    for (const s of r.stats) {
      const b = (by[String(s.level)] ||= { bots: 0, score: 0, claims: 0, steals: 0, letters: 0, longest: 0, waited: 0 });
      b.bots++; b.score += s.score; b.claims += s.claims; b.steals += s.steals; b.letters += s.letters; b.waited += s.waited;
      b.longest = Math.max(b.longest, s.longest);
    }
  }
  return { minutes: minutes / games, levels: Object.fromEntries(Object.entries(by).map(([lv, b]) => [lv, {
    score: b.score / b.bots, words: b.claims / b.bots, steals: b.claims ? b.steals / b.claims : 0,
    avgLen: b.claims ? b.letters / b.claims : 0, longest: b.longest, reactS: b.claims ? b.waited / b.claims / 1000 : 0,
  }])) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const games = Number(process.argv[2]) || 20;
  const levels = (process.argv[3] || 'easy,normal,hard').split(',').map((x) => (isNaN(Number(x)) ? x : Number(x)));
  const dict = R.loadDict(path.join(ROOT, 'data', 'words.json'));
  const t0 = Date.now();
  const r = report(dict, games, levels);
  console.log(`${games} games of ${levels.join(' vs ')}, about ${r.minutes.toFixed(1)} min each (simulated in ${((Date.now() - t0) / 1000).toFixed(1)} s)\n`);
  console.log('level    final score  words made  steals  avg length  longest  avg reaction');
  for (const [lv, s] of Object.entries(r.levels))
    console.log(`${String(lv).padEnd(8)} ${s.score.toFixed(1).padStart(11)}  ${s.words.toFixed(1).padStart(10)}  ${(s.steals * 100).toFixed(0).padStart(5)}%  ${s.avgLen.toFixed(1).padStart(10)}  ${String(s.longest).padStart(7)}  ${s.reactS.toFixed(1).padStart(10)} s`);
}
