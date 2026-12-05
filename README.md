# Two-Lane Momentum Forecaster

Reads one Roblox snapshot and ranks the under-25k-visit games most likely to
pass 100k visits in the next 30 days. Established games are scored by a
robust growth model (quartile-split momentum, Theil–Sen slope, spike-fade
guards, favorites/session staying power) and new launches by a separate
staying-power model; both feed a breakout-probability estimate that also
weighs how much growth each game still needs. The platform-wide drift
calibrates how many picks to emit, and the list stays empty when the week
looks like a no-breakout week.
