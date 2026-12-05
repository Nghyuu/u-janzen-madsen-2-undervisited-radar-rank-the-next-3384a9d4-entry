// Two-Lane Momentum Forecaster.
//
// Reads one snapshot of game records and writes the under-25k-visit games
// most likely to pass 100k visits in the 30 days after the snapshot.
//
// How it works, in brief:
//  * Each game's sustainable level is the median of its recent active days.
//    A fading spike (last day far below the recent max) falls back to the
//    earlier baseline instead of the spike-inflated level.
//  * Growth is measured two robust ways: the log ratio of the lower quartile
//    of the second half of the window to the first half, and the Theil-Sen
//    slope of log daily visits over the active days. Both resist one-day
//    spikes that would fool an ordinary regression.
//  * The 30-day gain multiplier M = gain / (30 * level) is predicted with a
//    small linear model fitted offline on the twelve public practice
//    snapshots. Established games (5+ active days) and brand-new launches
//    (4 or fewer active days) get separate models: launches are judged
//    mostly on staying power (favorites share, session length), because a
//    two-day-old series carries no usable growth signal and a huge launch
//    day usually means a spike that fades.
//  * A new launch's level is discounted (it is a noisy one- or two-day read)
//    before asking how much growth it still needs.
//  * Each game gets a breakout probability from its predicted log M, the
//    growth it still needs, and the residual spread of the fit. The expected
//    number of breakouts sets how many names to emit; the platform-wide
//    drift (last-week vs first-week total visits) spots no-breakout weeks,
//    where the answer stays empty.
//  * Every numeric field is coerced defensively, so one malformed record
//    can never poison the ranking with a NaN.

import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const ELIGIBLE_MAX = 25000;
const BREAKOUT_TARGET = 100000;
const DAYS_AHEAD = 30;

// Established-games model: log M ~ 1 + q1Split + theilSen + favShare
//   + log(session) + log(level) + fading. Fitted on the public practice
//   snapshots (R^2 ~ 0.65, residual sd 0.593).
const EST_W = [0.064336, 1.46728, 8.165596, 1.212313, 0.173495, -0.096863, -0.483908];
const EST_SD = 0.592705;

// New-launch model: log M ~ 1 + favShare + log(session) + log(level)
//   + log(daysSinceRelease). Fitted on the public practice snapshots
//   (residual sd 0.979).
const NEW_W = [-0.014533, 4.770049, 0.435396, -0.186885, -0.224532];
const NEW_SD = 0.979432;

// A launch's recent level is a noisy few-day read; shrink it before
// measuring the growth it still needs.
const LAUNCH_SHRINK = [0.6, 0.8, 0.9]; // 1, 2, 3-4 active days

const DRIFT_EMPTY = 1.075; // below this, with no convincing pick, emit []
const EMPTY_TOP_P = 0.5;
const MIN_PICK_P = 0.1;

function num(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function quartile1(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) * 0.25)];
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

// Standard normal CDF via the Abramowitz-Stegun erf approximation.
function normCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return 0.5 * (1 + sign * (1 - poly * Math.exp(-x * x)));
}

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Scored {
  id: string;
  p: number;
}

function asGame(raw: any): Game {
  const daily = Array.isArray(raw?.daily_visits) ? raw.daily_visits.map((v: unknown) => Math.max(0, num(v))) : [];
  return {
    id: String(raw?.id ?? ""),
    visits: num(raw?.visits),
    favorites: num(raw?.favorites),
    avg_session_min: num(raw?.avg_session_min, 1),
    days_since_release: Math.max(1, Math.round(num(raw?.days_since_release, 1))),
    daily_visits: daily,
  };
}

function levelAndGrowth(g: Game): { level: number; q1Split: number; theilSen: number; activeDays: number; fading: number } {
  const d = g.daily_visits;
  const n = d.length;
  const active: { i: number; v: number }[] = [];
  for (let i = 0; i < n; i++) if (d[i] > 0) active.push({ i, v: d[i] });

  // Sustainable level: median of active days in the last five days.
  const recent = active.filter((a) => a.i >= n - 5);
  let level = median(recent.map((a) => a.v));
  // Fading spike: the last active day is far below the recent max, so the
  // recent median is spike-inflated; fall back to the earlier baseline.
  const recentMax = recent.length ? Math.max(...recent.map((a) => a.v)) : 0;
  const lastV = active.length ? active[active.length - 1].v : 0;
  let fading = 0;
  if (recentMax > 0 && lastV < 0.6 * recentMax) {
    fading = 1;
    const earlier = active.filter((a) => a.i < n - 5).map((a) => a.v);
    if (earlier.length) level = median(earlier);
  }

  // Quartile-split growth: lower quartile of the second half vs the first.
  const mid = n / 2;
  const firstVals = active.filter((a) => a.i < mid).map((a) => a.v);
  const secondVals = active.filter((a) => a.i >= mid).map((a) => a.v);
  let q1Split = 0;
  if (firstVals.length >= 2 && secondVals.length >= 2 && quartile1(firstVals) > 0) {
    q1Split = Math.log(quartile1(secondVals) / quartile1(firstVals)) / 7;
  }

  // Theil-Sen slope of log daily visits over the active days.
  const logs = active.map((a) => Math.log(a.v + 1));
  const slopes: number[] = [];
  for (let a = 0; a < active.length; a++) {
    for (let b = a + 1; b < active.length; b++) {
      const dt = active[b].i - active[a].i;
      if (dt > 0) slopes.push((logs[b] - logs[a]) / dt);
    }
  }
  const theilSen = slopes.length ? median(slopes) : 0;

  return { level, q1Split, theilSen, activeDays: active.length, fading };
}

function breakoutProbability(g: Game): number {
  const { level, q1Split, theilSen, activeDays, fading } = levelAndGrowth(g);
  const favShare = g.favorites / Math.max(1, g.visits);
  const logSession = Math.log(Math.max(1, g.avg_session_min));
  const logLevel = clamp(Math.log(Math.max(1, level)), 0, 10);
  const needPerDay = (BREAKOUT_TARGET - g.visits) / DAYS_AHEAD;

  let predictedLogM: number;
  let sd: number;
  let effectiveLevel = level;
  if (activeDays >= 5) {
    // Established lane.
    const x = [1, clamp(q1Split, -0.1, 0.35), clamp(theilSen, -0.1, 0.35), favShare, logSession, logLevel, fading];
    predictedLogM = x.reduce((s, v, j) => s + v * EST_W[j], 0);
    sd = EST_SD;
  } else {
    // New-launch lane: growth is unmeasured, staying power decides.
    const x = [1, favShare, logSession, logLevel, Math.log(Math.max(1, g.days_since_release))];
    predictedLogM = x.reduce((s, v, j) => s + v * NEW_W[j], 0);
    sd = NEW_SD;
    const shrink = activeDays >= 1 ? LAUNCH_SHRINK[Math.min(activeDays, 3) - 1] : 1;
    effectiveLevel = level * shrink;
  }
  const requiredLogM = effectiveLevel > 0 ? Math.log(needPerDay / effectiveLevel) : 99;
  return normCdf((predictedLogM - requiredLogM) / sd);
}

function platformDrift(games: Game[]): number {
  let firstWeek = 0;
  let lastWeek = 0;
  let counted = 0;
  for (const g of games) {
    const d = g.daily_visits;
    if (d.length < 14) continue;
    counted++;
    firstWeek += d.slice(0, 7).reduce((a, b) => a + b, 0);
    lastWeek += d.slice(7).reduce((a, b) => a + b, 0);
  }
  if (counted === 0 || firstWeek <= 0) return 1.5; // unknown: never gate on it
  return lastWeek / firstWeek;
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const inFiles = readdirSync(inputDir).filter((f) => f.endsWith(".in")).sort();
  if (inFiles.length === 0) throw new Error("no .in file in input dir");
  const inName = inFiles[0];
  const id = basename(inName, ".in");
  const snap = JSON.parse(readFileSync(join(inputDir, inName), "utf8"));
  const games: Game[] = Array.isArray(snap?.games) ? snap.games.map(asGame) : [];

  const drift = platformDrift(games);
  const scored: Scored[] = [];
  for (const g of games) {
    if (!g.id || g.visits >= ELIGIBLE_MAX) continue;
    scored.push({ id: g.id, p: breakoutProbability(g) });
  }
  scored.sort((a, b) => (b.p - a.p) || (a.id < b.id ? -1 : 1));
  const expected = scored.reduce((s, r) => s + r.p, 0);

  let ranked: string[] = [];
  const topP = scored.length ? scored[0].p : 0;
  const looksEmptyWeek = drift < DRIFT_EMPTY && topP < EMPTY_TOP_P;
  if (!looksEmptyWeek) {
    const k = expected >= 4 ? 10 : clamp(Math.round(expected), 1, 10);
    ranked = scored.filter((r) => r.p >= MIN_PICK_P).slice(0, k).map((r) => r.id);
  }

  mkdirSync(outputDir, { recursive: true });
  const outPath = join(outputDir, `${id}.out`);
  writeFileSync(outPath, JSON.stringify({ ranked }) + "\n", "utf8");
  try {
    chmodSync(outPath, 0o644);
  } catch {
    // The grader collects the file as another user; 0644 is best-effort.
  }
}

main();
