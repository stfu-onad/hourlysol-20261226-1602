// Regime rotation for hourly Solana bars.
// A 24h median move across the universe decides the regime every few hours:
// a broad selloff buys the deepest relative dips (mean reversion after capitulation),
// a broad advance buys relative momentum, and chop holds cash instead of paying
// fees and pool impact to churn. Each position is capped near 24% of equity,
// sells settle before buys are sent, and a 7% stop exits a broken position.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24;
const REBALANCE_EVERY = 6;
const TOP_N = 4;
const WEIGHT_BPS = 2400n;
const DIP_MEDIAN = -0.03;
const MOMENTUM_MEDIAN = 0.021;
const STOP_LOSS = 0.93;
const FALLBACK = ['SOL', 'WETH', 'JITOSOL', 'RAY'];
const FALLBACK_WEIGHT_BPS = 1200n;

const closes = new Map<string, number[]>();
let ordersSent = 0;
let pending: { want: string[]; weightBps: bigint } | null = null;

function buys(state: BarsState, want: string[], weightBps: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of want) {
    if (state.close(symbol) === null) continue;
    const target = (state.equity * weightBps) / 10000n;
    const current = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    if (current * 10n >= target * 7n) continue; // inside the no-trade band
    let spend = target - current;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cash) spend = cash;
    if (spend < minNotional) continue;
    cash -= spend;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: 500 });
  }
  ordersSent += orders.length;
  return orders;
}

function rebalance(state: BarsState, want: string[], weightBps: bigint): OrderInput[] {
  const sells: OrderInput[] = [];
  const target = (state.equity * weightBps) / 10000n;
  for (const [symbol, position] of state.positions) {
    const value = state.value(symbol, position.qty);
    if (!want.includes(symbol)) {
      sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 1000 });
    } else if (value > 0n && value * 10n > target * 13n) {
      const excessQty = (position.qty * (value - target)) / value;
      if (excessQty > 0n) sells.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: 1000 });
    }
  }
  ordersSent += sells.length;
  if (sells.length > 0) {
    pending = want.length > 0 ? { want, weightBps } : null;
    return sells;
  }
  return buys(state, want, weightBps);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      series.push(close === null ? (series[series.length - 1] ?? 0) : Number(close));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];
    const age = batch.seq - state.warmupBars;

    if (pending !== null) {
      const next = pending;
      pending = null;
      return buys(state, next.want, next.weightBps);
    }

    // Stop-loss first: a position down 7% from its all-in cost is sold outright,
    // and the bot waits for the next scheduled rebalance before re-entering.
    const stopped: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const value = state.value(symbol, position.qty);
      if (position.cost > 0n && Number(value) < Number(position.cost) * STOP_LOSS) {
        stopped.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 1000 });
      }
    }
    if (stopped.length > 0) {
      ordersSent += stopped.length;
      return stopped;
    }

    // Participation fallback: if no regime has triggered by hour 36, hold a
    // half-weight basket of the most liquid names rather than sit out entirely.
    if (age === 36 && ordersSent < 8) return rebalance(state, FALLBACK, FALLBACK_WEIGHT_BPS);
    if (age === 54 && ordersSent < 8) return rebalance(state, FALLBACK, FALLBACK_WEIGHT_BPS);

    if (age < LOOKBACK || (age - LOOKBACK) % REBALANCE_EVERY !== 0) return [];
    const returns: { symbol: string; ret: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol)!;
      const now = series[series.length - 1];
      const then = series[series.length - 1 - LOOKBACK];
      if (now > 0 && then > 0) returns.push({ symbol, ret: now / then - 1 });
    }
    if (returns.length < 4) return [];
    const sorted = [...returns].sort((a, b) => a.ret - b.ret);
    const median = sorted[Math.floor(sorted.length / 2)].ret;
    let want: string[] = [];
    if (median < DIP_MEDIAN) want = sorted.slice(0, TOP_N).map((x) => x.symbol);
    else if (median > MOMENTUM_MEDIAN) want = sorted.slice(-TOP_N).reverse().map((x) => x.symbol);
    return rebalance(state, want, WEIGHT_BPS);
  },
});
