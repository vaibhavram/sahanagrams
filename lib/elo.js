// ELO ratings (Vaibhav, 2026-12-02). A game with several players counts as head-to-heads between every
// pair: the higher final score beats the lower, equal scores draw. Used to rate bots from simulated games
// (scripts/calibrate-bots.js) and, later, people.
//
// Scale: the usual 400 (a 400-point gap means the stronger side wins about 10 to 1). Anchor: a Normal bot
// is rated START (1200), where new people start too; Vaibhav plays about as well as Normal.

export const START = 1200;
export const SCALE = 400;

// the chance a beats b
export const expected = (ra, rb) => 1 / (1 + 10 ** ((rb - ra) / SCALE));

// every pair in a game: [i, j, result for i] (1 win, 0.5 draw, 0 loss), from final scores
export function pairs(scores) {
  const out = [];
  for (let i = 0; i < scores.length; i++)
    for (let j = i + 1; j < scores.length; j++)
      out.push([i, j, scores[i] > scores[j] ? 1 : scores[i] < scores[j] ? 0 : 0.5]);
  return out;
}

// One game's rating changes: K split across a player's opponents, so a 5-player game moves a rating
// about as much as a 2-player one. ratings and scores are in seat order; returns the new ratings.
export function update(ratings, scores, k = 32) {
  const n = ratings.length;
  if (n < 2) return ratings.slice();
  const d = new Array(n).fill(0);
  for (const [i, j, r] of pairs(scores)) {
    const e = expected(ratings[i], ratings[j]);
    d[i] += (k / (n - 1)) * (r - e);
    d[j] -= (k / (n - 1)) * (r - e);
  }
  return ratings.map((x, i) => x + d[i]);
}

// Best-fit ratings for players who met in many games (Bradley-Terry, by gradient ascent on the
// log-likelihood). results: [[a, b, result for a]] with a, b player keys. A small prior (`prior` draws
// against each neighbour in `order`) keeps ratings finite when one side always wins. anchor: [key, rating].
export function fit(results, { order, anchor, prior = 1, iters = 4000, rate = 8 } = {}) {
  const keys = order || [...new Set(results.flatMap(([a, b]) => [a, b]))];
  const r = Object.fromEntries(keys.map((k) => [k, 0]));
  const all = results.slice();
  for (let i = 1; i < keys.length; i++) for (let p = 0; p < prior; p++) all.push([keys[i - 1], keys[i], 0.5]);
  for (let it = 0; it < iters; it++) {
    const g = Object.fromEntries(keys.map((k) => [k, 0]));
    for (const [a, b, s] of all) {
      const e = expected(r[a], r[b]);
      g[a] += s - e;
      g[b] -= s - e;
    }
    let moved = 0;
    for (const k of keys) { const step = rate * g[k] / Math.sqrt(all.length / keys.length); r[k] += step; moved = Math.max(moved, Math.abs(step)); }
    if (moved < 0.01) break;
  }
  const shift = anchor ? anchor[1] - r[anchor[0]] : 0;
  return Object.fromEntries(keys.map((k) => [k, r[k] + shift]));
}

// Makes a rising sequence (pool-adjacent violators): stronger skill never gets a lower rating.
export function monotone(ys) {
  const blocks = ys.map((y) => ({ sum: y, n: 1 }));
  for (let i = 0; i < blocks.length - 1;) {
    if (blocks[i].sum / blocks[i].n > blocks[i + 1].sum / blocks[i + 1].n) {
      blocks[i] = { sum: blocks[i].sum + blocks[i + 1].sum, n: blocks[i].n + blocks[i + 1].n };
      blocks.splice(i + 1, 1);
      if (i > 0) i--;
    } else i++;
  }
  return blocks.flatMap((b) => new Array(b.n).fill(b.sum / b.n));
}

// Margin of victory (Vaibhav, 2026-12-03): a decisive win moves ratings more than a narrow one. The margin is
// relative to the game, (winner − loser) / (winner + loser), since scores grow with the bag and shrink with
// more players. The factor grows like ln(1 + 10 × margin) (12–11 ≈ 0.3, 31–11 ≈ 1.4, 31–3 ≈ 1.8), is damped
// when the winner was already the favourite (gap = winner's rating − loser's; 538's NFL formula, so a strong
// player can't climb by crushing weak ones), and is divided by MOV_MEAN, its average over the live games when
// it was added (19 rated games), so on average a game moves ratings as much as K says. Draws and anyone who
// left early count 1.
export const MOV_MEAN = 1.25;
export function margin(winScore, loseScore, gap) {
  if (!isFinite(winScore) || !isFinite(loseScore) || winScore === loseScore) return 1;
  const rel = (winScore - loseScore) / Math.max(1, winScore + loseScore);
  return (Math.log(1 + 10 * rel) * (2.2 / (2.2 + 0.001 * Math.max(0, gap)))) / MOV_MEAN;
}

// One game's new ratings for a table of { rating, score, k, fixed, bot } (fixed: an unrated bot, whose rating
// never moves; bot: any bot, rated or not). Every pair is a head-to-head, scaled by its margin, except that
// two bots never rate each other (Vaibhav, 2026-12-03: bot accounts move only against people). Each player's
// K is split across the opponents that count for them. A player who left early should come in with score
// -Infinity, so they lose to everyone who stayed (two leavers draw).
export const counts = (a, b) => !(a.bot && b.bot);
export function rate(table) {
  const n = table.length;
  const out = table.map((p) => p.rating);
  if (n < 2) return out;
  const opps = table.map((p, i) => table.filter((q, j) => j !== i && counts(p, q)).length);
  for (const [i, j, r] of pairs(table.map((p) => p.score))) {
    const a = table[i], b = table[j];
    if (!counts(a, b)) continue;
    const e = expected(a.rating, b.rating);
    const [w, l] = r === 1 ? [a, b] : [b, a];
    const m = r === 0.5 ? 1 : margin(w.score, l.score, w.rating - l.rating);
    if (!a.fixed) out[i] += (a.k / opps[i]) * m * (r - e);
    if (!b.fixed) out[j] -= (b.k / opps[j]) * m * (r - e);
  }
  return out;
}

// K: ratings move faster over the first PROVISIONAL rated games. People 128 then 32 (Vaibhav, 2026-12-03:
// 48 → 24 was far too slow for early games), so newcomers find their level in a few games. Bot accounts
// 48 then 24: their starting ratings are already calibrated, and a bot's one head-to-head per game (only
// people count for it) gets its whole K, so a higher K would swing them by 100+ on one game.
// ELO_VERSION names the formula; when it changes, the server replays every game on startup.
export const PROVISIONAL = 10;
export const kFor = (games) => (games < PROVISIONAL ? 128 : 32);
export const kForBot = (games) => (games < PROVISIONAL ? 48 : 24);
export const ELO_VERSION = 'k128-32/bots48-24/mov-log-damped';
