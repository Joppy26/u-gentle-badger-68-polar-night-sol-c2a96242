// Polar Night SOL Hourly Sprint entry: a deterministic, long-only rotation bot.
//
// Shape of the strategy, in one paragraph: the first tradable bar opens an
// equal-weight basket over every priced symbol, so the book starts close to
// buy-and-hold instead of sitting in cash waiting for a signal. From bar 12
// on, every 8 bars it re-scores the universe on blended 4/8/12-bar relative
// strength, trend versus a short EMA, and a volatility penalty, then tilts
// target weights toward the leaders. A breadth filter (the median 8-bar
// return, interpolated between exposure anchors so there are no cliff-edge
// swings, plus how many symbols are rising over 8 bars) scales total
// exposure down in a broad selloff and back up in a broad advance, and a
// drawdown brake cuts exposure further if equity falls far from its peak.
// A deadband keeps small weight drift from churning fees. Sells go out on
// the rebalance
// bar and the matching buys on the next bar, because sell proceeds never
// fund buys in the same reply. After bar 64 no new rotation is started, so
// the book is not paying round-trip costs right before the 72-bar final
// window ends; the harness flattens what remains.
//
// Everything is a pure function of the bars seen so far: no clock, no
// environment, no randomness, so two runs produce byte-identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_REBALANCE = 12;
const REBALANCE_EVERY = 8;
const LAST_REBALANCE = 60;
const DEADBAND = 0.025; // ignore weight drift under 2.5% of equity
const MAX_SLIPPAGE_BPS = 400;
const RANK_WEIGHTS = [0.3, 0.24, 0.18, 0.12, 0.08, 0.05, 0.03];
const WEIGHT_CAP = 0.24; // stay under the 2500 bps per-symbol cap

const history = new Map<string, number[]>();
let started = false;
let nextRebalance = FIRST_REBALANCE;
let pendingTargets: Map<string, number> | null = null;
let peakEquity = 0;

function unit(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / unit(state);
}

function positionUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / unit(state);
}

function ret(closes: number[], bars: number): number {
  const n = closes.length;
  if (n <= bars) return 0;
  const then = closes[n - 1 - bars];
  if (!then) return 0;
  return closes[n - 1] / then - 1;
}

function score(rawCloses: number[]): number {
  // A symbol with no bar yet records 0; drop those so ratios stay sane.
  const closes = rawCloses.filter((c) => c > 0);
  const n = closes.length;
  if (n < 2) return 0;
  const window = closes.slice(Math.max(0, n - 18));
  const alpha = 2 / (Math.min(window.length, 12) + 1);
  let ema = window[0];
  for (const c of window.slice(1)) ema = alpha * c + (1 - alpha) * ema;
  const logRets: number[] = [];
  for (let i = Math.max(1, n - 12); i < n; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) logRets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = logRets.reduce((a, b) => a + b, 0) / Math.max(1, logRets.length);
  const variance = logRets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, logRets.length);
  const vol = Math.sqrt(variance);
  const trend = ema > 0 ? closes[n - 1] / ema - 1 : 0;
  return 0.45 * ret(closes, 4) + 0.35 * ret(closes, 8) + 0.2 * ret(closes, 12) + 0.6 * trend - 0.8 * vol;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Target weight per symbol (fraction of equity), from scores and breadth. */
function targets(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  const scored = symbols
    .map((symbol) => ({ symbol, s: score(history.get(symbol) ?? []), r8: ret(history.get(symbol) ?? [], 8) }))
    .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));

  const breadth = scored.filter((x) => x.r8 > 0).length;
  const med = scored.length === 0 ? 0 : median(scored.map((x) => x.r8));
  // Continuous breadth exposure instead of step thresholds: a median return
  // sitting just either side of a cutoff used to swing exposure by 18 points
  // (88% to 70%) and churn a round trip at the next rebalance. These anchors
  // keep the old intent (deep selloff about 50% invested, neutral 88%, broad
  // advance 99%) but interpolate linearly between them, with a breadth
  // fraction tilt of at most 5 points either way, clamped to 40%-99%.
  const anchors: [number, number][] = [[-0.02, 0.5], [-0.01, 0.7], [0, 0.88], [0.01, 0.99]];
  let exposure = anchors[anchors.length - 1][1];
  if (med <= anchors[0][0]) {
    exposure = anchors[0][1];
  } else {
    for (let i = 1; i < anchors.length; i++) {
      if (med <= anchors[i][0]) {
        const [x0, y0] = anchors[i - 1];
        const [x1, y1] = anchors[i];
        exposure = y0 + ((med - x0) / (x1 - x0)) * (y1 - y0);
        break;
      }
    }
  }
  const breadthFrac = scored.length === 0 ? 0.5 : breadth / scored.length;
  exposure = Math.min(0.99, Math.max(0.4, exposure + (breadthFrac - 0.5) * 0.1));

  const eq = equityUsd(state);
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  if (drawdown > 0.16) exposure = Math.min(exposure, 0.35);
  else if (drawdown > 0.1) exposure = Math.min(exposure, 0.6);

  const raw = scored.map((x, i) => ({
    symbol: x.symbol,
    w: (RANK_WEIGHTS[Math.min(i, RANK_WEIGHTS.length - 1)] ?? 0.03) * exposure,
  }));
  // Cap each weight and hand the excess to the uncapped names, best first.
  for (let pass = 0; pass < raw.length; pass++) {
    let excess = 0;
    for (const r of raw) {
      if (r.w > WEIGHT_CAP) {
        excess += r.w - WEIGHT_CAP;
        r.w = WEIGHT_CAP;
      }
    }
    if (excess <= 0) break;
    const open = raw.filter((r) => r.w < WEIGHT_CAP);
    if (open.length === 0) break;
    const share = excess / open.length;
    for (const r of open) r.w += share;
  }
  return new Map(raw.map((r) => [r.symbol, r.w]));
}

function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const eq = equityUsd(state);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / unit(state);
  const desired: { symbol: string; usd: number }[] = [];
  for (const [symbol, w] of target) {
    const diff = w * eq - positionUsd(state, symbol);
    if (diff > DEADBAND * eq && state.close(symbol) !== null) desired.push({ symbol, usd: diff });
  }
  if (desired.length === 0) return [];
  // Largest gaps first, so a cash-short reply still funds the leaders.
  desired.sort((a, b) => b.usd - a.usd || (a.symbol < b.symbol ? -1 : 1));
  const cashUsd = (Number(state.cash) / unit(state)) * 0.995;
  const total = desired.reduce((a, d) => a + d.usd, 0);
  const scale = total > cashUsd ? cashUsd / total : 1;
  const orders: OrderInput[] = [];
  for (const d of desired) {
    const roomUsd = (Number(state.weightRoom(d.symbol)) / unit(state)) * 0.99;
    const usd = Math.min(d.usd * scale, roomUsd);
    if (usd < Math.max(minNotional, 1)) continue;
    orders.push({
      side: 'buy',
      symbol: d.symbol,
      notional_quote_units: BigInt(Math.floor(usd * unit(state))),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function sellsToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const eq = equityUsd(state);
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const current = positionUsd(state, symbol);
    const want = (target.get(symbol) ?? 0) * eq;
    const excess = current - want;
    if (excess <= DEADBAND * eq || current <= 0) continue;
    const qty = want < 0.01 * eq ? pos.qty : (pos.qty * BigInt(Math.floor(excess * unit(state)))) / BigInt(Math.max(1, Math.floor(current * unit(state))));
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol, qty: qty > pos.qty ? pos.qty : qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? (closes[closes.length - 1] ?? 0) : Number(close));
      history.set(symbol, closes);
    }
    peakEquity = Math.max(peakEquity, equityUsd(state));
    if (state.warmingUp) return [];

    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const n = Math.min(priced.length, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
      const slice = (state.cash * 99n) / BigInt(100 * n);
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      return priced.slice(0, n).flatMap((symbol): OrderInput[] => {
        const room = state.weightRoom(symbol);
        const amount = slice < room ? slice : room;
        return amount >= minNotional
          ? [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }]
          : [];
      });
    }

    if (pendingTargets !== null) {
      const target = pendingTargets;
      pendingTargets = null;
      return buysToward(state, target);
    }

    if (batch.seq < nextRebalance || batch.seq > LAST_REBALANCE) return [];
    nextRebalance = batch.seq + REBALANCE_EVERY;
    const target = targets(state);
    const sells = sellsToward(state, target);
    if (sells.length > 0) {
      pendingTargets = target;
      return sells;
    }
    return buysToward(state, target);
  },
});
