# Strategy: Long-Biased Trend Hold

## The metric shapes everything

Score = final BTC × (1 − worst drawdown), with a 0.30% fee on every trade and a
20%-of-holdings minimum trade size. Two consequences drive the whole design:

1. **Drawdown is a multiplier on everything you earn.** A strategy that finishes
   +9% with a 5% worst drawdown scores about the same as one that finishes +4%
   with almost none. Giving back gains is exactly as expensive as never making
   them.
2. **Fees punish activity.** A round trip costs 0.60% before the market moves.
   On 15-minute DEX candles, most short-horizon signals are smaller than that,
   so reactive strategies bleed steadily. The first version of this bot (a
   multi-horizon EMA system with five entry conditions, trailing stops and a
   drawdown guard) traded 5 times on the practice window and scored 1.0332 —
   respectable, but its caution left most of the window's move uncaptured and
   its stops sold ordinary pullbacks.

## What the practice window taught us

Measured with the kit's own grader on the frozen practice window
(1–4 Dec 2026, 288 steps):

- All three assets rose against BTC (ETH +9.5%, SOL +7.1%, RAY +9.9%), yet a
  plain buy-and-hold of ETH scored **1.0682** — above every active strategy in
  a 1,152-configuration search across EMA-trend, Donchian breakout,
  mean-reversion and momentum-rotation families.
- Rotation and fast strategies whipsawed: more trades, deeper drawdowns,
  lower scores. The window rewarded one thing: being fully long the trend and
  not selling its pullbacks.
- But buy-and-hold is a coin flip on the final window (which is recorded only
  after entries close): on a mirrored downtrend version of the same window it
  scores **0.8171**, because it rides the whole move down.

## The v2 design

Hold full exposure while the trend is up; be in BTC the moment it breaks.

- **One gauge per asset.** The log price relative to the asset's first close,
  smoothed by a slow EMA of span 52 bars (13 hours). Trend = log price − EMA.
- **Warmup of 52 bars.** No trades until the gauge is meaningful. This lag is
  deliberate: it is what keeps the bot out of opening chaos and falling knives.
  Variants that entered earlier scored the same on the uptrend and far worse
  (0.89 vs 0.96) on the mirrored downtrend.
- **Entry.** When an asset's trend turns positive, buy it. Exposure is split
  equally across every asset whose trend is up at that moment
  (100% ÷ number of qualifiers, minimum-trade rules respected), so capital
  concentrates on strength without betting the whole book on one name when
  several qualify.
- **Exit.** Sell 100% only when the trend falls a full **1% below** the slow
  EMA — a decisive break, not a pullback. No trailing stop, no partial exits:
  on the practice window every tighter exit tested (0.5% band, 2–3% trailing
  stops) converted the winning hold into a string of fee-bleeding round trips.
  After an exit the bot sits out 2 bars before it may re-enter the same asset,
  so a one-bar wiggle back above the gauge cannot trigger a second round trip.
- **Compliance fallback.** If nothing has traded by step 275 (a window where
  no asset ever trends up), one minimum 20% round trip is taken so the entry
  satisfies the minimum-trade rule.

## Measured results (kit grader, exact integers)

| Bot | Practice score | Final BTC | Worst DD | Trades |
|---|---|---|---|---|
| v1 multi-horizon EMA | 1.0332 | 1.0513 | 1.72% | 5 |
| **v2 trend hold** | **1.0635** | **1.0831** | **1.81%** | 1 |
| Buy & hold ETH (reference) | 1.0682 | 1.0879 | 1.81% | 1 |

Stress test on a mirrored (downtrend) copy of the practice window:
v2 scores **0.9597** (final 0.9894 — it exits and preserves capital),
v1 0.9555, buy & hold **0.8171**. The design gives up the last sliver of
uptrend capture in exchange for not riding a downtrend to the bottom, which
is the right trade under a score that multiplies by (1 − drawdown).

## Implementation notes

- Exact `BigInt` ledger mirroring: balances, pending orders, fills at the
  next candle's open and 0.30% fees are tracked in integer pBTC so position
  sizing never exceeds available BTC and matches the grader's arithmetic.
- Orders decided on an asset's line settle at that asset's next candle open;
  an asset that misses a step voids its pending order, and the bot does not
  trade on the line immediately after a gap, nor on the final step.
- Fully deterministic: no randomness, no wall clock, no environment reads —
  two runs on the same candles answer identically on every line.
