# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Hasanrdp/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Hasanrdp/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic TypeScript paper-trading bot for the make.fun pump.fun replay
harness (`agent-fun/replay/v2`). It starts with 10 SOL of paper money, trades
bonding-curve mints on the replayed chain data, and is ranked on net PnL after
fees. Nothing is traded for real.

## What the dev data showed

Analysing the kit's frozen dev window (128k events, 1,222 mints) before writing
the strategy:

- Coins spike then die: from a strong-flow entry moment, the median best later
  price was about +20%, but the median price 1,000 slots later was about -49%.
  Exit speed matters more than entry precision.
- The graduation zone (30-72 SOL real reserves) had the best continuation;
  early coins (under 20 SOL) and momentum-chasing at flow peaks both lost
  heavily in local grading, mostly to the ~1.25% per-side curve fees.
- Creator selling was a death signal worth vetoing outright.

## Strategy

Entry (all must hold):

- Real reserves 30-72 SOL, price at least 85% of its peak (still pressing up).
- Decayed net buy flow at least 4 SOL with buy share at least 78%
  (flow half-life 900 slots), at least 10 distinct buyers, 15+ trades.
- Creator has never sold; coin young, or old only near graduation.
- One new position per 400 slots, at most 2 entries per mint, 4,000-slot
  re-entry cooldown. Size targets 0.2 SOL (0.3 cap), always under 90% of the
  harness 1%-of-reserve order cap, 300 bps max slippage so bad fills reject.

Exit (first trigger wins):

- +30% take profit; half off at +8%.
- Tight trail: peak gain at least +8% and 4 points given back.
- -6% stop; flow flip (net flow under -0.3 SOL); 400-slot time stop under +2%.
- Sell into graduation strength at 80 SOL reserves.

Risk brakes: entries halt after a 30% equity drawdown. A guardrail-insurance
rule banks small qualifying round trips late in the run if the distinct-mint
count is short of the 20-mint minimum bar.

## Local grade (dev window, process driver)

- Net PnL -0.209 SOL, 119 fills over 48 coins, 48 round trips,
  win rate 39.6%, max drawdown 2.6%, guardrails met.
- Earlier variants (momentum chase, pullback, early entry) graded between
  -3.1 and -1.3 SOL; this selective graduation-zone version is the robust one.
  The final runs on a fresh 6-hour window, so the dev number is a sanity
  check, not a forecast.

## Files

- `main.ts` — the bot (single file, no dependencies).
- `vendor/makefun-bot.ts` — the house replay SDK shim, as shipped in the kit.
- `LICENSE` — MIT.
