// BTC Ledger entry v2: Long-Biased Trend Hold.
// One slow trend gauge per asset; full exposure while the trend is up, cash (BTC)
// the moment it decisively breaks. Single-file erasable TypeScript (Node 22+).

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const HOLD_JSON = '{"action":"hold"}\n';

// Strategy parameters (see STRATEGY.md for the reasoning and the search record)
const EMA_SLOW = 52; // 13-hour trend gauge
const WARMUP_BARS = 52; // no trades before the gauge is meaningful — this lag is the downside protection
const ENTRY_TREND_MIN = 0; // enter while log price sits above its slow EMA
const EXIT_TREND = -0.01; // exit only when log price falls a full 1% under the slow EMA
const REENTRY_COOLDOWN_BARS = 2; // after an exit, sit out 2 bars so a one-bar trend wiggle cannot re-enter at full fee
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
  emaSlow: number;
  reentryCooldown: number;
}

const alphaSlow = 2 / (EMA_SLOW + 1);

// Exact BigInt ledger mirror (same accounting discipline as the grader)
let btcBalance = START_PBTC;
const positions = new Map<string, bigint>();
const latestClose = new Map<string, bigint>();
const pendingByAsset = new Map<string, PendingOrder>();
const assets = new Map<string, AssetState>();

let firstStepT: number | null = null;
let filledTrades = 0;
let fallbackAsset: string | null = null;

function valuePbtc(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function getAssetState(asset: string): AssetState {
  let st = assets.get(asset);
  if (st === undefined) {
    st = { count: 0, lastT: null, firstClose: 0, lastLogP: 0, emaSlow: 0, reentryCooldown: 0 };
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

function trendOf(st: AssetState): number {
  return st.lastLogP - st.emaSlow;
}

function qualifyingCount(): number {
  let n = 0;
  for (const st of assets.values()) {
    if (st.count >= WARMUP_BARS && trendOf(st) > ENTRY_TREND_MIN) n++;
  }
  return n;
}

function settlePendingOrder(asset: string, t: number, open: bigint): void {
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
      filledTrades++;
    }
  } else {
    const curQty = positions.get(asset) ?? 0n;
    const sellQty = pend.qty > curQty ? curQty : pend.qty;
    if (sellQty > 0n) {
      const proceeds = (valuePbtc(sellQty, open) * FEE_NUM) / FEE_DEN;
      btcBalance += proceeds;
      positions.set(asset, curQty - sellQty);
      filledTrades++;
    }
  }
}

function updateSignals(st: AssetState, t: number, closeNum: number): void {
  st.lastT = t;
  if (st.reentryCooldown > 0) st.reentryCooldown--;
  if (st.count === 0) {
    st.firstClose = closeNum;
    st.lastLogP = 0;
    st.emaSlow = 0;
  } else {
    const logP = Math.log(closeNum / st.firstClose);
    st.emaSlow = alphaSlow * logP + (1 - alphaSlow) * st.emaSlow;
    st.lastLogP = logP;
  }
  st.count++;
}

function queueSellAll(asset: string, t: number, curQty: bigint): Decision {
  if (curQty <= 0n) return { action: 'hold' };
  pendingByAsset.set(asset, { side: 'sell', decidedT: t, spend: 0n, qty: curQty });
  return { action: 'sell', pct: 100 };
}

function queueBuy(asset: string, t: number, pct: number, E: bigint): Decision {
  const clampedPct = Math.max(20, Math.min(100, Math.floor(pct)));
  let spend = (E * BigInt(clampedPct)) / 100n;
  const avail = availableBtc();
  if (spend > avail) {
    const reduced = Number((avail * 100n) / E);
    if (reduced < 20) return { action: 'hold' };
    spend = (E * BigInt(reduced)) / 100n;
    if (spend <= 0n || spend > avail) return { action: 'hold' };
    pendingByAsset.set(asset, { side: 'buy', decidedT: t, spend, qty: 0n });
    return { action: 'buy', pct: reduced };
  }
  if (spend <= 0n) return { action: 'hold' };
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

  const st = getAssetState(asset);
  const hadGap = st.lastT !== null && stepT - st.lastT > STEP_MS;

  // Settle any pending order for this asset at this candle's open before marking close
  settlePendingOrder(asset, stepT, openBig);
  latestClose.set(asset, closeBig);

  const closeNum = Number(closeBig);
  updateSignals(st, stepT, closeNum);

  // Never trade on the last step or immediately following a missing candle
  if (stepT - firstStepT >= LAST_STEP_OFFSET || hadGap) {
    return HOLD_JSON;
  }

  const E = estimateTotalHoldings();
  if (E <= 0n) return HOLD_JSON;

  const curQty = positions.get(asset) ?? 0n;
  const trend = trendOf(st);

  // Exit: the trend has decisively broken — a full 1% under the slow gauge.
  // (The compliance fallback position also exits here, one line after entry.)
  if (curQty > 0n) {
    if (fallbackAsset === asset) {
      fallbackAsset = null;
      return `${JSON.stringify(queueSellAll(asset, stepT, curQty))}\n`;
    }
    if (st.count >= WARMUP_BARS && trend < EXIT_TREND) {
      st.reentryCooldown = REENTRY_COOLDOWN_BARS;
      return `${JSON.stringify(queueSellAll(asset, stepT, curQty))}\n`;
    }
    return HOLD_JSON;
  }

  // Compliance fallback: near the end of the window with zero filled trades,
  // take one minimum 20% round trip so the entry satisfies min_trades >= 1.
  if (
    filledTrades === 0 &&
    pendingByAsset.size === 0 &&
    stepT - firstStepT >= FALLBACK_START_OFFSET &&
    stepT - firstStepT <= FALLBACK_END_OFFSET
  ) {
    const dec = queueBuy(asset, stepT, 20, E);
    if (dec.action === 'buy') {
      fallbackAsset = asset;
      return `${JSON.stringify(dec)}\n`;
    }
  }

  // Entry: the asset's trend is up — take a full equal share of the exposure
  // alongside every other asset whose trend is up right now.
  if (st.count < WARMUP_BARS || st.reentryCooldown > 0) return HOLD_JSON;
  if (trend > ENTRY_TREND_MIN) {
    const quals = Math.max(1, qualifyingCount());
    const pct = Math.max(20, Math.floor(100 / quals));
    const dec = queueBuy(asset, stepT, pct, E);
    if (dec.action === 'buy') {
      return `${JSON.stringify(dec)}\n`;
    }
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
