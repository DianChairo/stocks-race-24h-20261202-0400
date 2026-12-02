// Stocks Rider: slow-trend rider for tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea: one-minute bars of these xStocks are mostly noise (a full round trip
// costs ~42 bps in fees, slippage and impact, while a typical 1-minute move
// is only a few bps), so fast trend systems churn themselves to death on this
// window — the kit baselines all lose. This bot instead waits for a genuine
// multi-hour trend and then rides it in slices:
//
//   - Entry: EMA-24 above a rising EMA-96, with the trailing 30-bar return
//     above +15 bps. The position is built in 3 equal slices (one per bar)
//     of 30% of equity in total, so a single noisy bar cannot fill the whole
//     size and a trend that dies at once leaves only a third exposed.
//   - Scale-out: 40% of the position at +100 bps over cost, a further 30% of
//     the original size at +200 bps; the last 30% rides behind a 150 bps
//     trailing stop measured from the highest close since entry.
//   - After a full exit the symbol rests for 240 bars before it may enter
//     again: re-entering the same leg at a higher price after a stop-out is
//     what turns a winning trend into churn, so the bot only ever rides a
//     leg once.
//   - No new entries in the final 60 bars of the 1440-bar window.
//
// Everything is integer math (bigint) over the bars seen so far: no clock,
// no randomness, no network, no environment reads. The bot is a pure
// deterministic function of the bar stream, so its two graded runs agree.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const SCALE = 1_000_000n; // fixed-point scale for the EMA state

// Strategy parameters (bars are 1 minute; the window is 1440 bars).
const FAST_SPAN = 24;
const SLOW_SPAN = 96;
const LOOKBACK_BARS = 30;
const ENTRY_RETURN_BPS = 15n; // trailing 30-bar return must beat this
const SIZE_FRACTION_BPS = 3_000n; // 30% of equity per position, in slices
const ENTRY_SLICES = 3;
const TP1_BPS = 100n; // sell 40% here
const TP1_FRACTION_BPS = 4_000n;
const TP2_BPS = 200n; // sell 30% of the original size here
const TP2_FRACTION_BPS = 3_000n; // of the original size
const TRAIL_BPS = 150n; // trailing stop from the highest close since entry
const COOLDOWN_BARS = 240; // rest after a full exit before re-entering
const MIN_HOLD_BARS = 5; // never exit in the first 5 bars of a position
const TOTAL_BARS = 1440; // the competition window: 24h of 1-minute bars
const NO_ENTRY_LAST_BARS = 60; // no new entries in the final hour
const MAX_SLIPPAGE_BPS = 300; // 1-minute moves stay far inside this

interface SymbolState {
  closes: bigint[]; // closes of the bars actually seen, oldest first
  emaFast: bigint | null; // scaled by SCALE
  emaSlow: bigint | null; // scaled by SCALE
  prevSlow: bigint | null; // scaled by SCALE, previous bar's slow EMA
  peak: bigint; // highest close since the current position opened
  entrySeq: number; // seq of the batch the position was first seen
  lastExitSeq: number; // seq of the batch the last full exit was seen
  slicesLeft: number; // entry slices still to buy for this position
  tp1Done: boolean;
  tp2Done: boolean;
}

const states = new Map<string, SymbolState>();

function stateFor(symbol: string): SymbolState {
  let s = states.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      prevSlow: null,
      peak: 0n,
      entrySeq: -1,
      lastExitSeq: -1_000_000,
      slicesLeft: 0,
      tp1Done: false,
      tp2Done: false,
    };
    states.set(symbol, s);
  }
  return s;
}

/** One EMA step in scaled integer math: ema += (price - ema) * 2 / (span + 1). */
function emaStep(prev: bigint | null, price: bigint, span: number): bigint {
  if (prev === null) return price * SCALE;
  return prev + ((price * SCALE - prev) * 2n) / BigInt(span + 1);
}

/** True when the close `lookback` bars ago is beaten by more than `bps`. */
function returnAbove(s: SymbolState, lookback: number, bps: bigint): boolean {
  const n = s.closes.length;
  if (n <= lookback) return false;
  const now = s.closes[n - 1]!;
  const then = s.closes[n - 1 - lookback]!;
  return now * BPS > then * (BPS + bps);
}

/** Current gain of the held position in bps, from the harness account. */
function gainBps(state: BarsState, symbol: string): bigint {
  const p = state.positions.get(symbol);
  if (p === undefined || p.cost === 0n) return 0n;
  const value = state.value(symbol, p.qty);
  return ((value - p.cost) * BPS) / p.cost;
}

/** Drawdown of the latest close from the position's peak close, in bps. */
function trailBps(s: SymbolState, close: bigint): bigint {
  if (s.peak === 0n) return 0n;
  return ((s.peak - close) * BPS) / s.peak;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const symbols = state.hello.symbols.map((x) => x.symbol);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const symbol of symbols) {
      const s = stateFor(symbol);
      const bar = batch.bars.find((b) => b.symbol === symbol);
      const held = state.positions.get(symbol);
      const close = state.close(symbol);

      // Fold this bar into the per-symbol history (only when it exists).
      if (bar !== undefined && close !== null) {
        s.closes.push(close);
        s.prevSlow = s.emaSlow;
        s.emaFast = emaStep(s.emaFast, close, FAST_SPAN);
        s.emaSlow = emaStep(s.emaSlow, close, SLOW_SPAN);
        if (held !== undefined) {
          if (s.entrySeq < 0) {
            // Position appeared (first slice filled): start tracking it.
            s.entrySeq = batch.seq;
            s.peak = close;
            s.tp1Done = false;
            s.tp2Done = false;
          } else if (close > s.peak) {
            s.peak = close;
          }
        }
      }
      if (close === null || s.emaFast === null || s.emaSlow === null) continue;

      const uptrend =
        s.emaFast > s.emaSlow &&
        s.prevSlow !== null &&
        s.emaSlow > s.prevSlow;
      const heldLongEnough =
        held !== undefined && s.entrySeq >= 0 && batch.seq - s.entrySeq >= MIN_HOLD_BARS;

      // --- finish building the position, one slice per bar -----------------
      if (held !== undefined && s.slicesLeft > 0) {
        if (uptrend) {
          const slice =
            (SIZE_FRACTION_BPS * state.equity) / BPS / BigInt(ENTRY_SLICES);
          const room = state.weightRoom(symbol);
          const spend = slice < room ? slice : room;
          if (spend >= minNotional && spend <= state.cash) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: spend,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            s.slicesLeft -= 1;
          }
        } else {
          s.slicesLeft = 0; // trend died while building: stop adding
        }
        continue;
      }

      // --- exits ------------------------------------------------------------
      if (held !== undefined && heldLongEnough) {
        const gain = gainBps(state, symbol);
        const trail = trailBps(s, close);
        if (!s.tp1Done && gain >= TP1_BPS) {
          const qty = (held.qty * TP1_FRACTION_BPS) / BPS;
          if (qty > 0n && state.value(symbol, qty) >= minNotional) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.tp1Done = true;
          }
        } else if (s.tp1Done && !s.tp2Done && gain >= TP2_BPS) {
          // TP2 is 30% of the original size: half of what remains after TP1.
          const qty = held.qty / 2n;
          if (qty > 0n && state.value(symbol, qty) >= minNotional) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.tp2Done = true;
          }
        } else if (trail >= TRAIL_BPS) {
          orders.push({
            side: 'sell',
            symbol,
            qty: held.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          s.lastExitSeq = batch.seq;
          s.entrySeq = -1;
          s.slicesLeft = 0;
        }
        continue;
      }

      // --- entries ----------------------------------------------------------
      if (held === undefined) {
        // A position that just closed: remember when, then rest.
        if (s.entrySeq >= 0) {
          s.lastExitSeq = batch.seq;
          s.entrySeq = -1;
          s.slicesLeft = 0;
          s.tp1Done = false;
          s.tp2Done = false;
        }
        const rested = batch.seq - s.lastExitSeq >= COOLDOWN_BARS;
        const inWindow = batch.seq < TOTAL_BARS - NO_ENTRY_LAST_BARS;
        const enoughHistory = s.closes.length > SLOW_SPAN + 1;
        if (
          rested &&
          inWindow &&
          enoughHistory &&
          uptrend &&
          returnAbove(s, LOOKBACK_BARS, ENTRY_RETURN_BPS)
        ) {
          const slice =
            (SIZE_FRACTION_BPS * state.equity) / BPS / BigInt(ENTRY_SLICES);
          const room = state.weightRoom(symbol);
          const spend = slice < room ? slice : room;
          if (spend >= minNotional && spend <= state.cash) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: spend,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            s.slicesLeft = ENTRY_SLICES - 1;
          }
        }
      }
    }
    return orders;
  },
});
