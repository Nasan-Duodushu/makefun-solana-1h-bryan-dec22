// "Buy the Breather" — Solana 1H bar paper sprint.
//
// Momentum bots chase the last green candle; this one waits for
// a coin that is winning the week to take a breath. A symbol
// qualifies only when its two-day trend points up, its price
// still sits above the two-day average, and the last six hours
// have dipped enough to offer a discount without breaking that
// trend. The deepest orderly dips are bought first, up to four
// at once, sized by rank; everything else stays in cash, which
// is how a paper bot outruns buy-and-hold in a falling tape.
//
// A position leaves when the two-day trend rolls over, when it
// falls 6% below cost, or when it has retraced 8% from its best
// close since entry — the breather thesis is wrong by then.
// Checks run every third bar, exits are sent on their own so
// proceeds settle first, and a drift band keeps fees honest.
// Fully deterministic: fixed windows, ties broken by symbol.
import { runBars, type OrderInput } from "./vendor/makefun-bars.ts";

const EVERY = 3;
const ALLOCATIONS = [2500, 2000, 1500, 1000];
const SLIPPAGE_CAP = 200;

const closesBySymbol = new Map<string, number[]>();
const bestClose = new Map<string, number>();
let previousCheck = -EVERY;

function mean(xs: number[]): number {
  return xs.reduce((sum, x) => sum + x, 0) / xs.length;
}

function dipScore(xs: number[]): number | null {
  if (xs.length < 73) return null;
  const now = xs[xs.length - 1];
  const twoDays = xs.slice(-48);
  const trend = Math.log(now / xs[xs.length - 49]);
  if (trend <= 0.01) return null;
  if (now < mean(twoDays)) return null;
  const dip = Math.log(now / xs[xs.length - 7]);
  if (dip > -0.005 || dip < -0.09) return null;
  // A breather holds above the two-day floor; a dip printing a
  // fresh two-day low is a breakdown wearing a discount tag.
  if (now <= Math.min(...twoDays) * 1.01) return null;
  let variance = 0;
  for (let i = xs.length - 48; i < xs.length; i++) {
    const move = Math.log(xs[i] / xs[i - 1]);
    variance += move * move;
  }
  const noise = Math.sqrt(variance) + 1e-9;
  // Reward a real trend and a real discount, punish noise.
  const score = (trend - dip) / noise;
  return score > 0.6 ? score : null;
}

function trendBroken(xs: number[]): boolean {
  if (xs.length < 49) return true;
  const now = xs[xs.length - 1];
  return Math.log(now / xs[xs.length - 49]) <= 0 || now < mean(xs.slice(-48)) * 0.985;
}

await runBars({
  onBatch(state) {
    for (const meta of state.hello.symbols) {
      const close = state.close(meta.symbol);
      if (close === null) continue;
      const price = Number(close) / 10 ** meta.price_scale;
      const xs = closesBySymbol.get(meta.symbol) ?? [];
      xs.push(price);
      if (xs.length > 200) xs.shift();
      closesBySymbol.set(meta.symbol, xs);
      if (state.positions.has(meta.symbol)) {
        bestClose.set(meta.symbol, Math.max(bestClose.get(meta.symbol) ?? price, price));
      }
    }
    if (state.warmingUp || state.seq - previousCheck < EVERY) return [];
    previousCheck = state.seq;

    const candidates = state.hello.symbols
      .map((meta) => meta.symbol)
      .map((symbol) => ({ symbol, score: dipScore(closesBySymbol.get(symbol) ?? []) }))
      .filter((row): row is { symbol: string; score: number } => row.score !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, ALLOCATIONS.length);
    const targetSymbols = new Set(candidates.map((row) => row.symbol));
    // Held coins that still trend are kept even when today's dip
    // screen no longer flags them; only a broken thesis exits.
    for (const symbol of state.positions.keys()) {
      if (!trendBroken(closesBySymbol.get(symbol) ?? [])) targetSymbols.add(symbol);
    }

    const exits: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const xs = closesBySymbol.get(symbol) ?? [];
      const price = xs[xs.length - 1] ?? 0;
      const value = state.value(symbol, pos.qty);
      const stopped = pos.cost > 0n && Number(value) < 0.94 * Number(pos.cost);
      const retraced = price > 0 && price < 0.92 * (bestClose.get(symbol) ?? price);
      if (!targetSymbols.has(symbol) || stopped || retraced) {
        exits.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_CAP });
        bestClose.delete(symbol);
      }
    }
    if (exits.length > 0) return exits;

    const band = (250n * state.equity) / 10_000n;
    const floor = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let cash = state.cash;
    candidates.forEach((row, rank) => {
      const goal = (BigInt(ALLOCATIONS[rank]) * state.equity) / 10_000n;
      const pos = state.positions.get(row.symbol);
      const current = pos ? state.value(row.symbol, pos.qty) : 0n;
      if (pos && current > goal + band) {
        const qty = (pos.qty * (current - goal)) / current;
        if (qty > 0n) orders.push({ side: "sell", symbol: row.symbol, qty, max_slippage_bps: SLIPPAGE_CAP });
      } else if (current + band < goal) {
        let notional = goal - current;
        const room = state.weightRoom(row.symbol);
        if (notional > room) notional = room;
        if (notional > cash) notional = cash;
        if (notional >= floor) {
          orders.push({ side: "buy", symbol: row.symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_CAP });
          cash -= notional;
          const xs = closesBySymbol.get(row.symbol) ?? [];
          if (xs.length) bestClose.set(row.symbol, xs[xs.length - 1]);
        }
      }
    });
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
