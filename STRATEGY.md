# Strategy: Multi-Horizon Volatility-Adjusted Trend Following with Drawdown Guard

## Overview
This bot trades ETH, SOL, and RAY against BTC on 15-minute candles (`agent-fun/btc-ledger/v1`), optimizing the competition metric $\text{Final BTC} \times (1 - \text{Worst Drawdown})$ while respecting the 0.30% per-side (0.60% round-trip) trading fee.

Because 15-minute DEX pool prices exhibit short-term microstructure mean reversion and 0.60% round-trip friction, reacting to single candles causes severe fee bleed and drawdown. Instead, the bot stays flat in BTC during sideways chop and downtrends, and enters diversified positions only when multiple trend horizons confirm a breakout large enough to overcome transaction costs and noise.

## Signals
For each asset independently, the bot tracks the log-price relative to its first observed close ($x_t = \ln(\text{close}_t / \text{close}_0)$) and updates:
- **Fast EMA** (span 8 bars / 2 hours)
- **Medium EMA** (span 20 bars / 5 hours)
- **Slow EMA** (span 44 bars / 11 hours)
- **EWMA Volatility** ($\sigma_t$ from squared 1-bar log-returns, decay 0.90)

### Entry Conditions
After a 20-bar warmup and a 4-bar per-asset post-exit cooldown, a buy is triggered only when all horizons align and exceed a fee- and volatility-aware hurdle:
1. $\text{EMA}_{\text{fast}} - \text{EMA}_{\text{med}} > 0.0015$ (15 bps)
2. $\text{EMA}_{\text{med}} - \text{EMA}_{\text{slow}} > 0.0020$ (20 bps)
3. $\text{EMA}_{\text{fast}} - \text{EMA}_{\text{slow}} \ge \max(0.0070,\; 2.2 \sigma_t)$ (at least 70 bps, clearing the 60 bps round-trip fee, and $2.2\sigma_t$ above noise)
4. $x_t - \text{EMA}_{\text{slow}} \ge \max(0.0070,\; 2.2 \sigma_t)$ (price remains above the slow baseline)
5. Medium EMA is strictly rising ($\text{EMA}_{\text{med}, t} > \text{EMA}_{\text{med}, t-1}$) and the current candle closed green ($\text{close} > \text{open}$).

### Exit Conditions
When holding a position in an asset, the bot sells 100% (`{"action":"sell","pct":100}`) if any of the following occurs:
- **Trend reversal**: $\text{EMA}_{\text{fast}} < \text{EMA}_{\text{med}} - 0.0015$ or $\text{EMA}_{\text{fast}} < \text{EMA}_{\text{slow}}$.
- **Volatility-adaptive trailing stop**: the asset's close falls at least $\max(3.0\%,\; 6\sigma_t)$ below its highest close since entry.

## Position Sizing & Portfolio Caps
- **Strength scaling**: target asset allocation scales linearly from **28%** to **38%** of total holdings $E$ as $(\text{EMA}_{\text{fast}} - \text{EMA}_{\text{slow}})$ rises above the entry threshold (across a 120 bps span).
- **Portfolio exposure cap**: total non-BTC exposure (held positions plus pending buys) is capped at **95%** of $E$, leaving a BTC buffer and preventing concentration in a single asset.
- **Exact ledger mirroring**: all BTC balances, asset quantities, pending orders, fills at next candle open, and 0.30% fees are tracked in exact `BigInt` integer arithmetic so buy sizing never exceeds available BTC and equity estimates match the grader.

## Risk Control & Compliance
- **Portfolio Drawdown Guard**: the bot tracks portfolio equity $E$ against a running guard peak. If drawdown reaches **2.0%**, it immediately triggers a **12-step (3-hour) cooldown**, flattens all open positions, and holds BTC until the cooldown completes and a fresh trend confirms.
- **Missing candles & last step**: the bot skips trading immediately after a missing candle for an asset (`t - prevT > 15 min`) and always holds on the final step (step 288) where orders cannot fill.
- **Minimum-trade guarantee**: if no trade has filled by step 275, the bot executes one minimum 20% round-trip trade so the entry remains compliant with the `min_trades >= 1` rule.
- **Determinism**: zero randomness, zero wall-clock or environment calls, and pure integer `BigInt` money arithmetic ensure identical output across repeated runs.
