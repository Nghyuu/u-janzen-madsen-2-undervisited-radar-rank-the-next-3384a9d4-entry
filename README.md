# Sustained-Growth Forecaster

A forecaster for the **Undervisited Radar** bounty: it reads one snapshot of
Roblox games and ranks the under-25,000-visit games most likely to pass
100,000 visits within the next 30 days.

[![Bounty](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4.svg)](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)
[![Rank](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/Nghyuu/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4-entry/rank.svg)](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)
[![Reward](https://make.fun/badge/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/Nghyuu/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4-entry/reward.svg)](https://make.fun/bounty/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4)

## How it works

- **Level:** the median of the last 7 daily visit counts — a spike-proof read
  of a game's typical recent day.
- **Growth:** the 14 daily counts are cut into four blocks and the log-slope
  between consecutive block means is computed (means over nonzero days, so a
  fresh launch is not punished for pre-release zeros). The growth used is the
  *smallest* of those slopes, so a one-day spike that fades cannot fake a
  trend.
- **Projection:** the level is grown by that daily rate for 30 days and the
  30 daily values are summed. The daily rate is capped so the day-30 level
  is at most 25x the current level (5x for games with fewer than 7 nonzero
  days).
- **Quality:** the projection is scaled by staying power,
  `clamp(0.6 + 8 * favorites/visits + 0.02 * avg_session_min, 0.6, 1.7)`.
- **Ranking:** games are ranked by `projection / (100,000 - visits)` and only
  those scoring at least 0.7 are listed, at most 10, likeliest first.
- **Dead-week gate:** when the established games (25,000+ visits) are
  shrinking — last-3-days total under 93% of first-3-days total — the answer
  is the empty list, the only answer that can pass a week where nothing
  breaks out.

## Practice results

All 13 public examples pass (example 1.0; practice bars 0.4):

| case | score | case | score |
| ---- | ----- | ---- | ----- |
| ex1  | 1.0000 | p07 | 0.5716 |
| p01  | 0.6131 | p08 | 0.7223 |
| p02  | 0.6131 | p09 | 0.6948 |
| p03  | 0.7654 | p10 | 1.0000 |
| p04  | 0.6992 | p11 | 1.0000 |
| p05  | 0.5531 | p12 | 1.0000 |
| p06  | 0.4237 | **total** | **9.66 / 13** |

Deterministic (two runs byte-identical) and fast (~0.17 s for all 13 cases).
Node 22, standard library only; reads `$MAKEFUN_INPUT_DIR` (default
`/input`) and writes `$MAKEFUN_OUTPUT_DIR` (default `/output`).
