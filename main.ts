// BTC Ledger entry: Multi-horizon EMA trend follower with volatility-normalized
// entry thresholds, portfolio exposure caps, trailing stops, and a portfolio
// drawdown guard. Single-file erasable TypeScript (runs directly on Node 22+).

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const HOLD_JSON = '{"action":"hold"}\n';

// Strategy parameters
const EMA_FAST = 8; // 2 hours
const EMA_MED = 20; // 5 hours
const EMA_SLOW = 44; // 11 hours
const WARMUP_BARS = 20;
const MIN_SPREAD_FM = 0.0015; // 15 bps fast-over-med
const MIN_SPREAD_MS = 0.0020; // 20 bps med-over-slow
const MIN_SPREAD_FS = 0.0070; // 70 bps fast-over-slow (> 60 bps round-trip fee)
const VOL_Z_FS = 2.2; // volatility-scaled minimum trend spread
const STRENGTH_SPAN = 0.012; // spread above threshold for max position weight
const EXIT_MARGIN_FM = 0.0015; // hysteresis below med EMA for reversal exit
const TRAIL_STOP_BASE = 0.030; // 3.0% base asset trailing stop
const TRAIL_VOL_K = 6.0; // volatility-adaptive trailing stop multiplier
const DD_GUARD_LIMIT = 0.020; // 2.0% portfolio drawdown guard
const DD_COOLDOWN_STEPS = 12; // 3 hours flat after drawdown guard triggers
const ASSET_COOLDOWN_BARS = 4; // 1 hour per-asset re-entry cooldown after exit
const MIN_ASSET_WEIGHT = 0.28;
const MAX_ASSET_WEIGHT = 0.38;
const MAX_TOTAL_WEIGHT = 0.95;
const LAST_STEP_OFFSET = 287 * STEP_MS;
const FALLBACK_START_OFFSET = 275 * STEP_MS;
const FALLBACK_END_OFFSET = 285 * STEP_MS;

type Decision =
  | { action: 'hold' }
  | { action: 'buy'; pct: number }
  | { action: 'sell'; pct: number };

interface PendingOrder {
  side: 'buy' | 'sell';
  decidedT: number;
  spend: bigint;
  qty: bigint;
}

interface AssetState {
  count: number;
  lastT: number | null;
  firstClose: number;
  lastLogP: number;
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  prevMed: number;
  emaVar: number;
  peakWhileHeld: number;
  assetCooldown: number;
}

const alphaFast = 2 / (EMA_FAST + 1);
const alphaMed = 2 / (EMA_MED + 1);
const alphaSlow = 2 / (EMA_SLOW + 1);

// Exact BigInt ledger mirror
let btcBalance = START_PBTC;
const positions = new Map<string, bigint>();
const latestClose = new Map<string, bigint>();
const pendingByAsset = new Map<string, PendingOrder>();
const assets = new Map<string, AssetState>();

let firstStepT: number | null = null;
let currentStepT: number | null = null;
let guardPeak = Number(START_PBTC);
let ddCooldown = 0;
let filledTrades = 0;
let fallbackAsset: string | null = null;

function valuePbtc(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function getAssetState(asset: string): AssetState {
  let st = assets.get(asset);
  if (st === undefined) {
    st = {
      count: 0,
      lastT: null,
      firstClose: 0,
      lastLogP: 0,
      emaFast: 0,
      emaMed: 0,
      emaSlow: 0,
      prevMed: 0,
      emaVar: 0.0035 * 0.0035,
      peakWhileHeld: 0,
      assetCooldown: 0,
    };
    assets.set(asset, st);
  }
  return st;
}

function estimateTotalHoldings(): bigint {
  let total = btcBalance;
  for (const [asset, qty] of positions.entries()) {
    if (qty > 0n) {
      total += valuePbtc(qty, latestClose.get(asset) ?? 0n);
    }
  }
  // Account for expected 0.3% fee on previous-step orders still awaiting their line at currentStepT
  if (currentStepT !== null) {
    for (const [asset, ord] of pendingByAsset.entries()) {
      if (ord.decidedT < currentStepT) {
        if (ord.side === 'buy') {
          total -= (ord.spend * 30n) / FEE_DEN;
        } else {
          const px = latestClose.get(asset) ?? 0n;
          total -= (valuePbtc(ord.qty, px) * 30n) / FEE_DEN;
        }
      }
    }
  }
  return total;
}

function availableBtc(): bigint {
  let avail = btcBalance;
  for (const ord of pendingByAsset.values()) {
    if (ord.side === 'buy') {
      avail -= ord.spend;
    }
  }
  return avail;
}

function currentTotalExposurePbtc(): bigint {
  let exp = 0n;
  for (const [asset, qty] of positions.entries()) {
    if (qty > 0n) {
      exp += valuePbtc(qty, latestClose.get(asset) ?? 0n);
    }
  }
  for (const ord of pendingByAsset.values()) {
    if (ord.side === 'buy') {
      exp += ord.spend;
    }
  }
  return exp;
}

function anyPositionHeld(): boolean {
  for (const qty of positions.values()) {
    if (qty > 0n) return true;
  }
  return false;
}

function onNewStep(nextT: number): void {
  if (currentStepT === null) {
    currentStepT = nextT;
    return;
  }
  if (nextT <= currentStepT) return;

  // Expire any pending order from earlier steps that had no candle at its target step
  for (const [asset, ord] of pendingByAsset.entries()) {
    if (ord.decidedT + STEP_MS < nextT) {
      pendingByAsset.delete(asset);
    }
  }

  // Update portfolio drawdown guard on completed step equity
  const equityNum = Number(estimateTotalHoldings());
  if (equityNum > guardPeak) {
    guardPeak = equityNum;
  }
  const dd = guardPeak > 0 ? (guardPeak - equityNum) / guardPeak : 0;
  if (dd >= DD_GUARD_LIMIT) {
    ddCooldown = DD_COOLDOWN_STEPS;
  } else if (ddCooldown > 0) {
    ddCooldown--;
    if (ddCooldown === 0 && !anyPositionHeld()) {
      guardPeak = equityNum;
    }
  }

  currentStepT = nextT;
}

function settlePendingOrder(asset: string, t: number, open: bigint, st: AssetState): void {
  const pend = pendingByAsset.get(asset);
  if (pend === undefined) return;
  pendingByAsset.delete(asset);

  if (pend.decidedT + STEP_MS !== t) {
    // Asset missed its target candle -> order rejected (no_candle)
    return;
  }

  if (pend.side === 'buy') {
    const qty = (((pend.spend * FEE_NUM) / FEE_DEN) * SCALE) / open;
    if (qty > 0n && pend.spend <= btcBalance) {
      btcBalance -= pend.spend;
      positions.set(asset, (positions.get(asset) ?? 0n) + qty);
      st.peakWhileHeld = Number(open);
      filledTrades++;
    }
  } else {
    const curQty = positions.get(asset) ?? 0n;
    const sellQty = pend.qty > curQty ? curQty : pend.qty;
    if (sellQty > 0n) {
      const proceeds = (valuePbtc(sellQty, open) * FEE_NUM) / FEE_DEN;
      btcBalance += proceeds;
      const rem = curQty - sellQty;
      positions.set(asset, rem);
      if (rem === 0n) {
        st.peakWhileHeld = 0;
        st.assetCooldown = ASSET_COOLDOWN_BARS;
      }
      filledTrades++;
    }
  }
}

function updateSignals(st: AssetState, t: number, closeNum: number): void {
  st.lastT = t;
  if (st.assetCooldown > 0) st.assetCooldown--;

  if (st.count === 0) {
    st.firstClose = closeNum;
    st.lastLogP = 0;
    st.emaFast = 0;
    st.emaMed = 0;
    st.emaSlow = 0;
    st.prevMed = 0;
  } else {
    const logP = Math.log(closeNum / st.firstClose);
    const ret = logP - st.lastLogP;
    st.emaVar = 0.9 * st.emaVar + 0.1 * ret * ret;
    st.prevMed = st.emaMed;
    st.emaFast = alphaFast * logP + (1 - alphaFast) * st.emaFast;
    st.emaMed = alphaMed * logP + (1 - alphaMed) * st.emaMed;
    st.emaSlow = alphaSlow * logP + (1 - alphaSlow) * st.emaSlow;
    st.lastLogP = logP;
  }
  st.count++;
}

function queueSellAll(asset: string, t: number, curQty: bigint, close: bigint): Decision {
  const wantQty = (((estimateTotalHoldings() * 100n) / 100n) * SCALE) / close;
  if (curQty <= 0n || wantQty <= 0n) return { action: 'hold' };
  pendingByAsset.set(asset, { side: 'sell', decidedT: t, spend: 0n, qty: curQty });
  return { action: 'sell', pct: 100 };
}

function queueBuy(asset: string, t: number, pct: number, openOrCloseCheck: bigint, E: bigint): Decision {
  const clampedPct = Math.max(20, Math.min(100, Math.floor(pct)));
  const spend = (E * BigInt(clampedPct)) / 100n;
  if (spend <= 0n || spend > availableBtc()) return { action: 'hold' };
  const estQty = (((spend * FEE_NUM) / FEE_DEN) * SCALE) / openOrCloseCheck;
  if (estQty <= 0n) return { action: 'hold' };
  pendingByAsset.set(asset, { side: 'buy', decidedT: t, spend, qty: 0n });
  return { action: 'buy', pct: clampedPct };
}

function decide(line: string): string {
  let raw: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    raw = JSON.parse(line);
  } catch {
    return HOLD_JSON;
  }
  if (raw === null || typeof raw !== 'object') return HOLD_JSON;

  const { asset, t, open, close } = raw;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD_JSON;
  }

  const stepT = t as number;
  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  if (openBig <= 0n || closeBig <= 0n) return HOLD_JSON;

  if (firstStepT === null) firstStepT = stepT;
  onNewStep(stepT);

  const st = getAssetState(asset);
  const hadGap = st.lastT !== null && stepT - st.lastT > STEP_MS;

  // Settle any pending order for this asset at this candle's open before marking close
  settlePendingOrder(asset, stepT, openBig, st);
  latestClose.set(asset, closeBig);

  const closeNum = Number(closeBig);
  updateSignals(st, stepT, closeNum);

  const curQty = positions.get(asset) ?? 0n;
  if (curQty > 0n && closeNum > st.peakWhileHeld) {
    st.peakWhileHeld = closeNum;
  }

  // Never trade on the last step or immediately following a missing candle
  if (stepT - firstStepT >= LAST_STEP_OFFSET || hadGap) {
    return HOLD_JSON;
  }

  const E = estimateTotalHoldings();
  if (E <= 0n) return HOLD_JSON;
  const eNum = Number(E);

  // Portfolio drawdown guard: flatten everything and enter cooldown
  const ddNow = guardPeak > 0 ? (guardPeak - eNum) / guardPeak : 0;
  if (ddNow >= DD_GUARD_LIMIT) {
    ddCooldown = DD_COOLDOWN_STEPS;
    if (curQty > 0n) {
      return `${JSON.stringify(queueSellAll(asset, stepT, curQty, closeBig))}\n`;
    }
    return HOLD_JSON;
  }

  if (ddCooldown > 0) {
    if (curQty > 0n) {
      return `${JSON.stringify(queueSellAll(asset, stepT, curQty, closeBig))}\n`;
    }
    return HOLD_JSON;
  }

  const vol = Math.sqrt(st.emaVar);

  // Per-asset exit logic: trend reversal or volatility-adaptive trailing stop
  if (curQty > 0n) {
    const trailLimit = Math.max(TRAIL_STOP_BASE, TRAIL_VOL_K * vol);
    const trailDrop = st.peakWhileHeld > 0 ? (st.peakWhileHeld - closeNum) / st.peakWhileHeld : 0;
    const revCross = st.emaFast < st.emaMed - EXIT_MARGIN_FM || st.emaFast < st.emaSlow;
    if (revCross || trailDrop >= trailLimit || fallbackAsset === asset) {
      if (fallbackAsset === asset) fallbackAsset = null;
      return `${JSON.stringify(queueSellAll(asset, stepT, curQty, closeBig))}\n`;
    }
    return HOLD_JSON;
  }

  // Compliance fallback: if near end of window with zero filled trades, take one minimum 20% trade
  if (
    filledTrades === 0 &&
    pendingByAsset.size === 0 &&
    stepT - firstStepT >= FALLBACK_START_OFFSET &&
    stepT - firstStepT <= FALLBACK_END_OFFSET
  ) {
    const dec = queueBuy(asset, stepT, 20, closeBig, E);
    if (dec.action === 'buy') {
      fallbackAsset = asset;
      return `${JSON.stringify(dec)}\n`;
    }
  }

  // Entry logic: multi-horizon EMA trend alignment + fee-aware & volatility-normalized hurdle
  if (st.count < WARMUP_BARS || st.assetCooldown > 0) {
    return HOLD_JSON;
  }

  const spreadFS = st.emaFast - st.emaSlow;
  const spreadFM = st.emaFast - st.emaMed;
  const spreadMS = st.emaMed - st.emaSlow;
  const priceAboveSlow = st.lastLogP - st.emaSlow;
  const medRising = st.emaMed > st.prevMed;
  const fsThresh = Math.max(MIN_SPREAD_FS, VOL_Z_FS * vol);

  if (
    spreadFM > MIN_SPREAD_FM &&
    spreadMS > MIN_SPREAD_MS &&
    spreadFS >= fsThresh &&
    priceAboveSlow >= fsThresh &&
    medRising &&
    closeBig > openBig
  ) {
    const curTotalWeight = Number(currentTotalExposurePbtc()) / eNum;
    const roomTotal = MAX_TOTAL_WEIGHT - curTotalWeight;
    if (roomTotal < 0.20) return HOLD_JSON;

    const strength = Math.min(1, Math.max(0, (spreadFS - fsThresh) / STRENGTH_SPAN));
    const targetWeight = Math.min(
      MIN_ASSET_WEIGHT + strength * (MAX_ASSET_WEIGHT - MIN_ASSET_WEIGHT),
      roomTotal,
    );
    let pct = Math.floor(targetWeight * 100);
    if (pct < 20) return HOLD_JSON;

    const maxPctByBtc = Number((availableBtc() * 100n) / E);
    if (pct > maxPctByBtc) pct = maxPctByBtc;
    if (pct < 20) return HOLD_JSON;

    return `${JSON.stringify(queueBuy(asset, stepT, pct, closeBig, E))}\n`;
  }

  return HOLD_JSON;
}

/**
 * Reads stdin split strictly on "\n" (preserving lockstep framing) and answers
 * each line before reading the next.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    const out = decide(line);
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

void main();
