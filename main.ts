// Tide Rider 24h — a drift rider for the cbBTC one-minute replay.
//
// Why this shape? While designing, I measured the dev window's one-minute
// returns: their autocorrelations at lags 1, 5, 15 and 60 are all ~0.000,
// and the simple momentum / mean-reversion rules I tried flip sign from one
// window to the next. There is no signal worth paying for. What a window
// does have is drift — the dev window wandered +287 bps from its first bar
// to its last — so this bot does the only honest thing available: it buys
// the drift exposure as cheaply as possible and sits still.
//
// The cost problem is price impact. Every bar's pool restarts from its own
// open depth, and a trade worth `a` meets the factor 1 + a/D against it, so
// one $1,000 lump pays roughly 16 bps of impact while a $50 slice pays
// under 1 bp. Hence the whole design is slicing:
//
//   * Entry — one $50 leg per bar over the first 20 bars of the window,
//     until the $1,000 stake is fully in. No pacing cycles afterwards:
//     the guardrail asks for a single trade, and every extra round trip
//     would pay the ~26 bps toll (fees, slippage, impact) again for
//     nothing.
//   * Middle — nothing. Cash earns nothing, signals are noise, and the
//     position is already where it needs to be.
//   * Exit — over the window's last 20 bars, hand the position back in
//     slices of the same size it was built from. Orders decided on the
//     very last bar are rejected by the harness, so the final slice is
//     left for its end-of-window flattening.
//   * Circuit breaker — if equity ever falls 20% from its peak, sell
//     everything and stop for good. The dev window's worst dip was under
//     2%, so this is a seawall for a falling race window, not a strategy.
//
// Deterministic by construction: each decision is a pure function of the
// batches received so far. No clock, no randomness, no environment.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

/** The one asset in the universe. */
const SYMBOL = 'CBBTC';

/** One leg: $50 of the $1,000 stake, in USDC quote units (6 decimals). */
const LEG_NOTIONAL = 50_000_000n;

/** Bars spent entering at the start of the window. */
const ENTRY_BARS = 20;

/** Bars spent leaving at the end of the window. */
const EXIT_BARS = 20;

/** Scored bars in the window: 24 hours of one-minute bars. */
const WINDOW_BARS = 1440;

/** The last scored bar index; orders decided on it never fill. */
const LAST_BAR = WINDOW_BARS - 1;

/** Fall from the equity peak, in bps, that trips the circuit breaker. */
const BREAKER_DRAWDOWN_BPS = 2_000n;

/** Denominator for the basis-point arithmetic above. */
const BPS_WHOLE = 10_000n;

/**
 * Headroom allowed over the latest close. The fill model itself charges
 * 2 bps of slippage plus this order's own impact (under 1 bp for a leg);
 * the rest of the allowance is for the gap between the latest close and
 * the next bar's open, where the fill actually happens.
 */
const MAX_SLIPPAGE_BPS = 200;

/** Highest equity marked so far this run, in quote units. */
let peakEquity = 0n;

/** Once the breaker trips, the bot never orders again. */
let breakerTripped = false;

/** Quantity of the asset currently held, in its own smallest units. */
function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

/**
 * Has the ride fallen too far? True when a position is held and the
 * equity marked on this bar sits at least BREAKER_DRAWDOWN_BPS under
 * the peak marked so far. The comparison stays in integers — equity
 * times the whole against peak times what is left after the fall — so
 * no float ever gets a say in a trading decision.
 */
function breakerBlown(state: BarsState): boolean {
  return (
    heldQty(state) > 0n &&
    peakEquity > 0n &&
    state.equity * BPS_WHOLE <= peakEquity * (BPS_WHOLE - BREAKER_DRAWDOWN_BPS)
  );
}

/** Decide this bar's orders from the state the harness has folded in. */
function decide(state: BarsState): OrderInput[] {
  if (state.equity > peakEquity) peakEquity = state.equity;
  if (state.warmingUp || breakerTripped) return [];

  // Bars of the scored window only: warm-up batches sit before index 0.
  const barIndex = state.seq - state.warmupBars;
  const qty = heldQty(state);

  // Circuit breaker first: a fifth of the peak gone ends the ride,
  // whatever phase the schedule thinks it is in.
  if (breakerBlown(state)) {
    breakerTripped = true;
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }

  // Entry phase: one leg per bar while cash for a full leg remains.
  if (barIndex < ENTRY_BARS) {
    if (state.cash < LEG_NOTIONAL) return [];
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: LEG_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }

  // Exit phase: divide what is held by the exit bars still to come, so
  // the slices stay even and nothing is stranded if a sell is refused.
  if (barIndex >= WINDOW_BARS - EXIT_BARS && barIndex < LAST_BAR && qty > 0n) {
    const barsLeft = BigInt(LAST_BAR - barIndex);
    const slice = qty / barsLeft;
    const sellQty = slice > 0n ? slice : qty;
    return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }

  // The long middle: hold.
  return [];
}

await runBars({
  onBatch: (state) => decide(state),
});
