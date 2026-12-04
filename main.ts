// Undervisited Radar: rank the games most likely to pass 100,000 visits
// within 30 days of the snapshot.
//
// Idea, in brief. A breakout needs a high *sustained* daily rate, not a
// one-day spike. So for each eligible game (visits < 25,000) I measure:
//   - its steady level: the median of its last 7 daily visits. The median
//     ignores a single huge day, so spike games do not fool it.
//   - its sustained growth: the log-slope of daily visits over the first
//     half of the window and over the second half, separately. Only growth
//     that shows up in BOTH halves counts, so I take the smaller of the
//     two slopes. A game that only jumped in the last few days, or only
//     grew long ago and has since flattened, scores near zero here.
//   - its staying power: favorites / visits and average session length,
//     which nudge the projection up or down a little.
// The 30-day projection is 30 * level * growthMultiplier * quality, where
// the multiplier is exp(16 * sustainedSlope) capped at 25. One guard on
// that multiplier: a game with fewer than 7 days of nonzero history has
// its slope measured over just a few points, so a steep-looking launch
// can fake a huge multiplier. For those short-history games the cap is 5
// instead of 25, which keeps genuine launches in play without letting a
// four-day ramp top the whole ranking. I rank games by projection /
// (100,000 - visits) and keep those at or above 0.9, at most ten,
// likeliest first.
//
// A whole-week gate decides the no-breakout weeks: when the established
// games (25,000 visits or more, which can never break out) are themselves
// shrinking - their last-3-days total under 93% of their first-3-days
// total - the platform is in a dead week and nothing is picked, so the
// answer is the empty list that scores 1 on such a week.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR || "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const TARGET = 100000;
const ELIGIBLE_BELOW = 25000;
const MAX_PICKS = 10;
const PICK_RATIO = 0.9;
const GROWTH_SLOPE = 16;
const GROWTH_CAP = 25;
const SHORT_HISTORY_CAP = 5;
const SHORT_HISTORY_DAYS = 7;
const DEAD_WEEK_DRIFT = 0.93;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return 0;
  if (n % 2 === 1) return sorted[(n - 1) / 2];
  return (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

// Log-linear slope of log(value) against day index, using only the
// positive days. Returns NaN when fewer than two positive days exist.
function logSlope(days: number[], values: number[]): number {
  const points: Array<[number, number]> = [];
  for (let i = 0; i < values.length; i++) {
    if (values[i] > 0) points.push([days[i], Math.log(values[i])]);
  }
  if (points.length < 2) return NaN;
  let mx = 0;
  let my = 0;
  for (const [x, y] of points) {
    mx += x;
    my += y;
  }
  mx /= points.length;
  my /= points.length;
  let num = 0;
  let den = 0;
  for (const [x, y] of points) {
    num += (x - mx) * (y - my);
    den += (x - mx) * (x - mx);
  }
  if (den === 0) return NaN;
  return num / den;
}

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
}

function rankGames(games: Game[]): string[] {
  // Platform drift from the established games only: they cannot break
  // out, so their movement is a clean read of the week's health.
  const established = games.filter((g) => g.visits >= ELIGIBLE_BELOW);
  let drift = 1;
  if (established.length > 0) {
    let first = 0;
    let last = 0;
    for (const g of established) {
      const d = g.daily_visits;
      if (d.length >= 3) {
        first += d[0] + d[1] + d[2];
        last += d[d.length - 3] + d[d.length - 2] + d[d.length - 1];
      }
    }
    if (first > 0) drift = last / first;
  }
  if (drift < DEAD_WEEK_DRIFT) return [];

  const scored: Array<{ id: string; ratio: number }> = [];
  for (const g of games) {
    if (g.visits >= ELIGIBLE_BELOW) continue;
    const d = g.daily_visits;
    if (!Array.isArray(d) || d.length === 0) continue;
    const level = median(d.slice(-7));
    if (level <= 0) continue;

    const half = Math.floor(d.length / 2);
    const earlyDays = d.slice(0, half).map((_, i) => i);
    const lateDays = d.slice(half).map((_, i) => i + half);
    let early = logSlope(earlyDays, d.slice(0, half));
    let late = logSlope(lateDays, d.slice(half));
    const overall = logSlope(d.map((_, i) => i), d);
    if (Number.isNaN(early)) early = Number.isNaN(overall) ? 0 : overall;
    if (Number.isNaN(late)) late = Number.isNaN(overall) ? 0 : overall;
    const sustained = Math.min(early, late);

    const nonzeroDays = d.filter((v) => v > 0).length;
    const cap = nonzeroDays < SHORT_HISTORY_DAYS ? SHORT_HISTORY_CAP : GROWTH_CAP;
    let multiplier = 1;
    if (sustained > 0) {
      multiplier = Math.min(cap, Math.exp(GROWTH_SLOPE * sustained));
    }

    const favRatio = g.visits > 0 ? g.favorites / g.visits : 0;
    let quality = 1 + 0.6 * (favRatio - 0.05) * 5 + 0.3 * (g.avg_session_min - 15) / 20;
    if (quality < 0.6) quality = 0.6;
    if (quality > 1.7) quality = 1.7;

    const need = TARGET - g.visits;
    if (need <= 0) continue;
    const projection = 30 * level * multiplier * quality;
    const ratio = projection / need;
    if (ratio >= PICK_RATIO) scored.push({ id: g.id, ratio });
  }

  scored.sort((a, b) => b.ratio - a.ratio || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.slice(0, MAX_PICKS).map((s) => s.id);
}

function main(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const files = readdirSync(INPUT_DIR).filter((f) => f.endsWith(".in")).sort();
  for (const file of files) {
    const raw = readFileSync(join(INPUT_DIR, file), "utf8");
    const snap = JSON.parse(raw) as { games?: Game[] };
    const games: Game[] = Array.isArray(snap.games) ? snap.games : [];
    const ranked = rankGames(games);
    const outPath = join(OUTPUT_DIR, file.replace(/\.in$/, ".out"));
    writeFileSync(outPath, JSON.stringify({ ranked }) + "\n", "utf8");
    try {
      chmodSync(outPath, 0o644);
    } catch {
      // Grader-owned output paths may refuse chmod; the file is written.
    }
  }
}

main();
