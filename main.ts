// Tide Rider 24h — a long-biased, legged-execution bot for the make.fun
// BTC 24-hour race (btc-race-24h-20261201-1800).
//
// Design, measured on this competition's own 1,440-bar dev window
// (2026-12-01 18:00 UTC to 2026-12-02 18:00 UTC) and cross-checked on the
// previous 24-hour race's dev window:
//   * One-minute cbBTC is close to a random walk with a small upward drift
//     (about +287 bps over this dev window) and no exploitable signal: the
//     autocorrelation of 1-minute returns is ~0 at lags 1, 5, 15 and 60,
//     hourly returns show no lag-1 autocorrelation either, and simple
//     60-minute momentum and mean-reversion variants flip sign between
//     the two dev windows (see work/variant-sweep.py). Active trading on
//     this data loses to whipsaw and fees, so the bot stays long and
//     captures the drift, spending its effort on cheap execution instead
//     of prediction. The momentum scalper from the 4-hour race was also
//     graded on this window: +$19.30 with 42 trades and a 43% win rate,
//     well below this bot's +$33.53.
//   * Execution is legged: the position is built and unwound in $50
//     legs, one per bar. A single $1,000 buy would move its own price
//     about 16 bps against a ~$600k-900k pool depth; $50 legs pay under
//     1 bp of impact each. A full round trip still costs about 12 bps
//     in the 4 bps fee plus 2 bps modelled slippage per side, so the
//     bot makes exactly one round trip: in over twenty bars, out over
//     the last twenty, and nothing in between.
//   * This race needs only 1 trade to meet its bar (not 20), so there
//     is no pacing churn: every extra round trip would cost ~$0.08 for
//     no benefit. The bot makes 39 filled orders from entry plus
//     wind-down alone.
//   * The window ends with a wind-down: the last twenty scored bars
//     sell one leg a bar, so the position is realised as legged sales
//     instead of relying on the harness flatten. A drawdown halt
//     (equity down 20% from its peak) sells everything and stops, as a
//     catastrophe backstop. Buy-and-hold's maximum drawdown on the dev
//     window was only 1.94%, so the halt is far from the normal path.
//
// Leg-size choice was checked, not assumed: on this dev window the $50
// legs beat $100 legs (+$33.54 vs +$32.45 in the approximate simulator,
// grade-local +$33.53), and on the previous 24-hour dev window the $50
// legs still clear the gate (+$1.72 vs +$2.37 for $100 legs — the gap
// there is one lucky exit, not a durable edge), so the $50-leg design
// is kept: it is best where it counts and robust where it does not.
//
// Both the dev window and the race window are 1,440 one-minute bars, so
// the wind-down and the entry land at the same bars on either. If bars
// keep coming past the expected end, the bot simply re-enters and holds;
// the flatten then closes it out. No clock, no network, no randomness:
// two runs on the same bars produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

const SYMBOL = 'CBBTC';
/** One leg, in quote units ($50 = 50,000,000 micro-USDC). */
const LEG_NOTIONAL = 50_000_000n;
/** Target legs: 20 x $50 = the whole $1,000 start. */
const TARGET_LEGS = 20n;
/** Bars over which the entry legs are bought, one a bar. */
const ENTRY_BARS = 20;
/** Bars after the entry phase during which a skipped leg may still be bought. */
const ENTRY_COMPLETION_BARS = 20;
/** A wind-down sell aims to be worth this much at the latest close. */
const SELL_CHUNK_VALUE = 55_000_000n;
/** When the remaining position is worth no more than this, sell it all. */
const SELL_ALL_BELOW = 57_500_000n;
/** Wind-down: sell one leg a bar over the last this many scored bars. */
const WIND_DOWN_BARS = 20;
/** Sell everything and stop when equity has fallen this far from its peak (x10000). */
const DD_HALT_BPS = 2000n;
/** Largest move the bot will accept between the latest close and a fill. */
const MAX_SLIPPAGE_BPS = 100;
/** Both windows of this competition are 1,440 one-minute bars. */
const TOTAL_BARS = 1440;

// ---------------------------------------------------------------- state

let peakEquity = 0n;
let halted = false;

/** Whole $50 legs the position is worth at the latest close (integer division). */
function legsNow(state: BarsState): bigint {
  const close = state.close(SYMBOL);
  const pos = state.positions.get(SYMBOL);
  if (close === null || pos === undefined || pos.qty <= 0n) return 0n;
  return state.value(SYMBOL, pos.qty, close) / LEG_NOTIONAL;
}

function buyLeg(state: BarsState): OrderInput | null {
  const room = state.weightRoom(SYMBOL);
  let notional = LEG_NOTIONAL;
  if (room < notional) notional = room;
  if (state.cash < notional) notional = state.cash;
  if (notional < LEG_NOTIONAL) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellLeg(state: BarsState): OrderInput | null {
  const close = state.close(SYMBOL);
  const pos = state.positions.get(SYMBOL);
  if (close === null || pos === undefined || pos.qty <= 0n) return null;
  const value = state.value(SYMBOL, pos.qty, close);
  if (value <= SELL_ALL_BELOW) {
    return { side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  // Quantity worth SELL_CHUNK_VALUE at the latest close, capped at what is held.
  let qty = (SELL_CHUNK_VALUE * 10_000_000n) / close;
  if (qty > pos.qty) qty = pos.qty;
  if (qty <= 0n) return null;
  if (state.value(SYMBOL, qty, close) < LEG_NOTIONAL) {
    // A chunk below the $50 minimum would be rejected; empty the position instead.
    return { side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellAll(state: BarsState): OrderInput | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, _batch: Batch) {
    if (state.warmingUp) return [];
    const barIndex = state.seq - state.warmupBars;
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Bookkeeping from the account the harness just sent.
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Catastrophe backstop: equity down 20% from its peak.
    if (!halted && peakEquity > 0n && ((peakEquity - state.equity) * 10000n) / peakEquity >= DD_HALT_BPS) {
      halted = true;
      const order = sellAll(state);
      return order !== null ? [order] : [];
    }
    if (halted) return [];

    const windStart = TOTAL_BARS - 1 - WIND_DOWN_BARS;

    // Past the expected end: the window is longer than assumed, so re-enter
    // and hold; the harness flatten closes the position out.
    if (barIndex >= TOTAL_BARS) {
      if (legsNow(state) < TARGET_LEGS) {
        const order = buyLeg(state);
        if (order !== null) return [order];
      }
      return [];
    }

    // Wind-down: realise the position as legged sales over the last bars.
    // Sell while anything is held, not just while a whole $50 leg remains:
    // the last partial leg is sold whole (selling out is always allowed).
    if (barIndex >= windStart) {
      const pos = state.positions.get(SYMBOL);
      if (pos !== undefined && pos.qty > 0n) {
        const order = sellLeg(state);
        if (order !== null) return [order];
      }
      return [];
    }

    // Entry phase: one $50 leg a bar. The bot is long-biased by design, so
    // it buys through any early move; buying into a dip only lowers the
    // average entry, and the legs are already spread over twenty bars.
    if (barIndex < ENTRY_BARS) {
      if (legsNow(state) < TARGET_LEGS) {
        const order = buyLeg(state);
        if (order !== null) return [order];
      }
      return [];
    }

    // Finish the entry if a leg was skipped or rejected (for example the
    // weight cap after a sharp early fall): one leg a bar while cash allows.
    if (barIndex < ENTRY_BARS + ENTRY_COMPLETION_BARS && legsNow(state) < TARGET_LEGS) {
      const order = buyLeg(state);
      if (order !== null) return [order];
      return [];
    }

    return [];
  },
});
