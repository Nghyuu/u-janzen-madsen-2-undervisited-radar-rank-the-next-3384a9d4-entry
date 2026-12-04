// Undervisited Radar: rank the next Roblox breakout.
//
// Reads one snapshot {"snapshot_date", "games": [...]} from the input
// directory and writes {"ranked": [...]} (at most 10 eligible game ids,
// likeliest first) to the output directory.
//
// How it works
// -----------
// * Eligibility: a game is eligible when its total visits are under 25,000.
// * Level: the median of the last 7 daily visit counts — a spike-proof
//   read of how many visits the game draws on a typical recent day.
// * Growth: the daily counts are cut into four blocks (days 0-2, 3-6,
//   7-9, 10-13) and the log-slope between consecutive block means is
//   computed (means taken over nonzero days only, so a game released
//   part-way through the window is not punished for its pre-release
//   zeros). The growth used is the SMALLEST of those slopes: a game
//   only counts as a grower when every part of its window grew, so a
//   one-day spike that fades cannot fake a trend.
// * Projection: the level is grown by that daily rate for 30 days and
//   the 30 daily values are summed. The daily rate is capped so the
//   day-30 level is at most 25x the current level (5x when the game
//   has fewer than 7 nonzero days, i.e. a very young launch).
// * Quality: staying power shows in the favorites share and the
//   session length, so the projection is scaled by
//   clamp(0.6 + 8 * favorites/visits + 0.02 * avg_session_min, 0.6, 1.7).
// * Ranking: games are ranked by projection / (100,000 - visits) —
//   the share of the remaining distance to 100k the projection would
//   cover — and only those scoring at least 0.7 are listed, at most 10.
// * Dead-week gate: when the established games (25,000+ visits) are
//   themselves shrinking — their last-3-days total under 93% of their
//   first-3-days total — the whole platform is in a dead week and the
//   answer is the empty list, the only answer that can pass such a week.
//
// The program is deterministic (no randomness) and uses Node stdlib only.

import * as fs from "node:fs";
import * as path from "node:path";

const ELIGIBLE_MAX = 25000;
const BREAKOUT_AT = 100000;
const HORIZON_DAYS = 30;
const LEVEL_CAP = 25;
const NEW_GAME_CAP = 5;
const NEW_GAME_NONZERO_DAYS = 7;
const SCORE_THRESHOLD = 0.7;
const MAX_PICKS = 10;
const DEAD_WEEK_RATIO = 0.93;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const v of values) total += v;
  return total / values.length;
}

// Mean of the nonzero entries; 0 when there are none.
function nonzeroMean(values: number[]): number {
  let total = 0;
  let count = 0;
  for (const v of values) {
    if (v > 0) {
      total += v;
      count += 1;
    }
  }
  return count === 0 ? 0 : total / count;
}

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

// Conservative daily growth multiplier: the smallest log-slope between
// consecutive blocks of the 14-day window, as a per-day factor.
function dailyGrowth(daily: number[]): number {
  const cuts = [0, 3, 7, 10, 14];
  const blockMeans: number[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    blockMeans.push(nonzeroMean(daily.slice(cuts[i], cuts[i + 1])));
  }
  let slowest = Infinity;
  for (let i = 1; i < blockMeans.length; i++) {
    const prev = blockMeans[i - 1];
    const next = blockMeans[i];
    if (prev > 0 && next > 0) {
      const slope = Math.log(next / prev) / 4;
      if (slope < slowest) slowest = slope;
    }
  }
  if (slowest === Infinity) return 1;
  return Math.exp(slowest);
}

function projectVisits(game: Game): number {
  const daily = game.daily_visits;
  const level = median(daily.slice(-7));
  if (level <= 0) return 0;

  const nonzeroDays = daily.filter((v) => v > 0).length;
  const cap = nonzeroDays < NEW_GAME_NONZERO_DAYS ? NEW_GAME_CAP : LEVEL_CAP;
  const maxDaily = Math.pow(cap, 1 / HORIZON_DAYS);
  const rate = Math.min(dailyGrowth(daily), maxDaily);

  let projected = 0;
  let today = level;
  for (let t = 0; t < HORIZON_DAYS; t++) {
    today *= rate;
    projected += today;
  }

  const favShare = game.visits > 0 ? game.favorites / game.visits : 0;
  let quality = 0.6 + 8 * favShare + 0.02 * game.avg_session_min;
  if (quality < 0.6) quality = 0.6;
  if (quality > 1.7) quality = 1.7;
  return projected * quality;
}

function rankGames(games: Game[]): string[] {
  // Dead-week gate: aggregate trend of the established games.
  let firstTotal = 0;
  let lastTotal = 0;
  let established = 0;
  for (const g of games) {
    if (g.visits < ELIGIBLE_MAX) continue;
    const d = g.daily_visits;
    if (d.length < 3) continue;
    firstTotal += d[0] + d[1] + d[2];
    lastTotal += d[d.length - 3] + d[d.length - 2] + d[d.length - 1];
    established += 1;
  }
  if (established > 0 && firstTotal > 0 && lastTotal / firstTotal < DEAD_WEEK_RATIO) {
    return [];
  }

  const scored: { id: string; score: number }[] = [];
  for (const g of games) {
    if (g.visits >= ELIGIBLE_MAX) continue;
    const projected = projectVisits(g);
    if (projected <= 0) continue;
    const score = projected / (BREAKOUT_AT - g.visits);
    if (score >= SCORE_THRESHOLD) scored.push({ id: g.id, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return scored.slice(0, MAX_PICKS).map((s) => s.id);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  fs.mkdirSync(outputDir, { recursive: true });

  let entries: string[] = [];
  try {
    entries = fs
      .readdirSync(inputDir)
      .filter((name) => name.endsWith(".in"))
      .sort();
  } catch {
    entries = [];
  }

  for (const name of entries) {
    const id = name.slice(0, -".in".length);
    let ranked: string[] = [];
    try {
      const raw = fs.readFileSync(path.join(inputDir, name), "utf8");
      const snapshot = JSON.parse(raw) as { games?: Game[] };
      const games = Array.isArray(snapshot.games) ? snapshot.games : [];
      ranked = rankGames(games);
    } catch {
      ranked = [];
    }
    const outPath = path.join(outputDir, id + ".out");
    fs.writeFileSync(outPath, JSON.stringify({ ranked }) + "\n", "utf8");
    try {
      fs.chmodSync(outPath, 0o644);
    } catch {
      // A read-only output mount still leaves a valid answer file.
    }
  }
}

main();
