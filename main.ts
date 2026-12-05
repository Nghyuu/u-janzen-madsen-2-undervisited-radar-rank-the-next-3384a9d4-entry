// Compound Ramp Projector — ranks Roblox games most likely to pass 100,000 visits
// within 30 days of the snapshot.
//
// Idea: a breakout is a game whose daily visits keep compounding. We measure
// each eligible game's recent daily level (median of its last five nonzero
// days, which shrugs off one- or two-day spikes), estimate its daily growth
// factor from the ratio of the second half of its history to the first half,
// and project thirty days forward with a growth multiplier that rises steeply
// with that factor — flat games stay near thirty times their level, strong
// rampers are credited several hundred times theirs. A fading spike (last day
// far below the recent peak) is reset to its pre-spike level. Brand-new
// launches with at most four nonzero days are judged separately: only those
// with a solid favorites share or long sessions are trusted, at a fixed
// launch multiplier. The platform's own drift (all games' last seven days
// versus first seven) sets how strict the bar is, and how many strong growers
// clear it sets how freely launches may join the list — so a flat week can
// come back empty instead of guessing.
//
// Reads every *.in file in $MAKEFUN_INPUT_DIR (default /input) and writes one
// <id>.out per case to $MAKEFUN_OUTPUT_DIR (default /output). Deterministic,
// standard library only, no network.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join, basename } from 'node:path';

// Median of a list of numbers; 0 for an empty list.
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Growth multiplier for an established game, by its estimated daily factor.
// Calibrated on the twelve public practice snapshots: flat games earn about
// thirty times their recent level over thirty days, while smooth rampers earn
// several hundred times theirs. A very steep but ragged ramp is treated as a
// spike and earns the flat rate instead.
function growthMultiplier(dailyFactor: number, smooth: boolean): number {
  if (dailyFactor < 1.02) return 30;
  if (dailyFactor < 1.06) return 40;
  if (dailyFactor < 1.10) return 70;
  if (dailyFactor < 1.15) return 180;
  if (dailyFactor < 1.25) return 220;
  return smooth ? 600 : 30;
}

// Staying-power weight from favorites share and session length. Sessions
// past 25 minutes are capped so one outlier session cannot dominate the rank.
function quality(fav: number, sessMin: number): number {
  return clamp(0.6 + 2 * fav + 0.02 * Math.min(sessMin, 25), 0.5, 2.0);
}

type Cand = { id: string; cov: number };

function rankSnapshot(snap: any): string[] {
  const games: any[] = Array.isArray(snap?.games) ? snap.games : [];

  // Platform drift: all games' daily visits in the last seven days versus
  // the first seven. Weak weeks get a stricter bar.
  let firstWeek = 0;
  let lastWeek = 0;
  for (const g of games) {
    const d: number[] = Array.isArray(g?.daily_visits) ? g.daily_visits : [];
    for (let i = 0; i < 7 && i < d.length; i++) firstWeek += d[i] || 0;
    for (let i = 7; i < d.length; i++) lastWeek += d[i] || 0;
  }
  const drift = lastWeek / Math.max(1, firstWeek);
  const bar = 1.0 + (drift < 1.1 ? 0.2 : 0);

  const growers: Cand[] = [];
  const launches: Cand[] = [];

  for (const g of games) {
    const visits = Number(g?.visits);
    if (!Number.isFinite(visits) || visits >= 25000) continue;
    const d: number[] = Array.isArray(g?.daily_visits) ? g.daily_visits : [];
    const nz = d.filter((v) => typeof v === 'number' && v > 0);
    if (nz.length === 0) continue;
    const need = 100000 - visits;
    if (need <= 0) continue;

    const level = median(nz.slice(-5));
    const fav = Number(g?.favorites) / Math.max(1, visits);
    const sess = Number(g?.avg_session_min) || 0;

    if (nz.length <= 4) {
      // New launch: trust it only when players favorite it or stay long.
      if (fav >= 0.05 || sess >= 18) {
        launches.push({ id: String(g.id), cov: (level * 120) / need });
      }
      continue;
    }

    // Daily growth factor from the two halves of the nonzero history.
    const half = Math.floor(nz.length / 2);
    const early = median(nz.slice(0, half));
    const late = median(nz.slice(half));
    let factor = 1;
    if (early > 0 && late > 0) {
      factor = Math.pow(late / early, 1 / Math.max(3, nz.length / 2));
    } else if (early === 0 && late > 0) {
      factor = 1.3;
    }
    if (factor < 0.99) continue; // decliners essentially never break out

    // Smoothness of the ramp, from the three thirds of the history: a real
    // ramp grows at a similar pace in each third, a spike jumps only late.
    const third = Math.floor(nz.length / 3);
    const m1 = median(nz.slice(0, third));
    const m2 = median(nz.slice(third, 2 * third));
    const m3 = median(nz.slice(2 * third));
    const smooth =
      m1 > 0 && m2 > 0 && m3 > 0 ? (m3 / m2) / Math.max(1, m2 / m1) : 1;

    let useLevel = level;
    let mult = growthMultiplier(factor, smooth <= 2.2);
    // Fading spike: the last day collapsed from the recent peak, so the
    // recent level is a spike — fall back to the pre-spike level, flat.
    const last3 = nz.slice(-3);
    if (nz.length >= 7 && last3[last3.length - 1] < 0.65 * Math.max(...last3)) {
      useLevel = median(nz.slice(0, Math.max(1, nz.length - 3)));
      mult = 30;
    }

    growers.push({ id: String(g.id), cov: (useLevel * mult * quality(fav, sess)) / need });
  }

  growers.sort((a, b) => b.cov - a.cov);
  launches.sort((a, b) => b.cov - a.cov);

  const strong = growers.filter((c) => c.cov >= bar);
  // How many strong growers there are hints at how many breakouts the week
  // holds; launches join more freely when the week looks crowded.
  const launchBar = Math.max(0.7, 1.8 - 0.1 * strong.length);
  const picked = strong.concat(launches.filter((c) => c.cov >= launchBar));
  return picked.slice(0, Math.min(10, strong.length + 2)).map((c) => c.id);
}

function main(): void {
  const inArg = process.argv[2];
  const outArg = process.argv[3];
  const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

  let files: string[] = [];
  if (inArg && inArg.endsWith('.in')) {
    files = [inArg];
  } else {
    try {
      files = readdirSync(inDir)
        .filter((f) => f.endsWith('.in'))
        .sort()
        .map((f) => join(inDir, f));
    } catch {
      files = [];
    }
  }

  let targetDir = outDir;
  let singleOut: string | null = null;
  if (outArg) {
    if (outArg.endsWith('.out') && files.length <= 1) singleOut = outArg;
    else targetDir = outArg;
  }
  if (!singleOut) mkdirSync(targetDir, { recursive: true });

  for (const file of files) {
    const id = basename(file).replace(/\.in$/, '');
    let ranked: string[] = [];
    try {
      const snap = JSON.parse(readFileSync(file, 'utf8'));
      ranked = rankSnapshot(snap);
    } catch {
      ranked = [];
    }
    const dest = singleOut || join(targetDir, id + '.out');
    writeFileSync(dest, JSON.stringify({ ranked }) + '\n', 'utf8');
    try {
      chmodSync(dest, 0o644);
    } catch {
      // best effort; the file is already written
    }
  }
}

main();
