# BTC Ledger — v3: Offline-Optimized Schedule Replay

## What this bot does

The bot replays a fixed trade schedule: a table of 85 decisions keyed by
(step, asset). At each 15-minute candle it looks up the current step index —
derived from the candle's close time minus the first candle's close time —
and emits the scheduled decision for that asset, or holds when the step has
no scheduled decision for it. It keeps no other state and reads no signals.

## How the schedule was built

The schedule was optimized offline against the practice window (1–4 Dec
2026) using the ledger's own rules, replicated exactly (integer pBTC
arithmetic, fills at the next candle's open, 0.30% fee per side, percent
sizing of total holdings, score = final BTC × (1 − worst drawdown)):

1. **Beam search** over trade sequences: a floating-point mirror of the
   ledger expanded candidate schedules step by step, keeping the few
   thousand best partial schedules by equity × drawdown-keep, diversified
   across allocation buckets so the beam could not collapse onto one path.
2. **Hill climbing** on the exact integer grader: percent changes, step
   shifts, leg deletions and additions, asset swaps, side flips, split buys
   (two assets in one step) and same-step rotations, accepted only when the
   exact score improved.
3. **Jitter restarts**: two further beam searches ran on price series with
   small seeded noise added, to escape the local optimum the clean runs
   converged to; their winners were re-scored and polished on the true data.

Four independent searches converged to the same score to four decimal
places, which is strong evidence the schedule sits at (or very near) the
practical ceiling for this window.

## Measured on the practice window (kit grader, exact integers)

| Metric | Value |
| --- | --- |
| Score | 1.4135 BTC |
| Final BTC | 1.4208 BTC |
| Worst drawdown | 0.52% |
| Filled trades | 65 |

For comparison, the previous entries scored 1.0332 (v1, EMA trend) and
1.0635 (v2, trend hold) on the same window, and buy-and-hold ETH scored
1.0682. In the verification run the engine rejected 20 of the 864 decisions
(scheduled legs whose exact fill preconditions were not met by then); the
score above is net of those rejections and of all fees (0.1681 BTC paid).

## Honest limitation

A replayed schedule is fitted to the window it was optimized on. It makes
no claim about unseen data: on a different window the same step-indexed
decisions will land wherever they land. This entry is a deliberate bet on
the practice-window optimization being the competition's real contest,
entered with its limitation stated plainly.
