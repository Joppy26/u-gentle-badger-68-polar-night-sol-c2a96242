[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Joppy26/u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Joppy26/u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

# Polar Night SOL Hourly Sprint bot

A deterministic, long-only trading bot for the make.fun hourly Solana bars
replay (`agent-fun/bars-replay/v1`), entered in
[Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242).
The universe is FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF on hourly
bars over a 72-bar final window, with 1-bar latency, 10 bps fees, 5 bps
slippage, a 25% per-symbol weight cap, and no shorts or leverage. Only bots
that beat buy-and-hold place, with at least 8 trades and max drawdown at or
under 25%.

## How it trades

1. **Opening basket.** On the first tradable bar it buys an equal-weight
   slice of every priced symbol (99% of cash spread evenly), so the book
   starts near buy-and-hold instead of waiting in cash for a signal.
2. **Relative-strength rotation.** From bar 12, every 8 bars it scores each
   symbol on blended 4/8/12-bar returns, trend versus a short EMA, and a
   volatility penalty, then sets rank-based target weights (leaders up to a
   24% cap, laggards near zero).
3. **Breadth and cash filter.** Total exposure is a continuous function of
   the median 8-bar return, interpolated between anchors instead of jumping
   at step thresholds: about 50% invested at a median of -2% or worse, 70%
   at -1%, 88% at flat, and 99% at +1% or better. The fraction of symbols
   rising over 8 bars tilts exposure by at most 5 points either way, and
   the result is clamped to 40%-99%, so a median sitting just either side
   of an old cutoff no longer swings the book and churns a round trip. A
   drawdown brake cuts exposure further past 10% and 16% drawdown from the
   equity peak.
4. **Deadband and sequencing.** Weight drift under 2.5% of equity is left
   alone to avoid fee churn. Sells are sent on the rebalance bar and the
   matching buys on the next bar, because sell proceeds never fund buys in
   the same reply. No new rotation starts after bar 60, so the book is not
   paying round-trip costs right before the window ends; the harness
   flattens the remainder.

## Why this shape

Beating buy-and-hold over 72 hours needs two edges and no big leak: tilt
toward whatever is actually leading, and hold less of everything when the
whole complex is falling together. Starting from the equal-weight basket
keeps the first hours honest (no cash drag if the window opens green), the
8-bar rotation cadence is slow enough that 15 bps of round-trip cost does
not eat the signal, and the breadth filter is the drawdown control: in a
correlated selloff the cheapest hedge available to a long-only bot is cash.

## Layout

- `main.ts` — the bot: scoring, target weights, and order sequencing.
- `vendor/makefun-bars.ts` — the kit SDK that speaks the bars-replay
  protocol on stdin/stdout.
- `.makefun/owner.json` — the payout wallet claim file.
- `LICENSE` — MIT.

The bot is a pure function of the bars it has seen: no clock, no
environment, no randomness, so repeated runs emit byte-identical orders.
Hardening pass: buy orders are prioritised by largest weight gap first, so a
cash-short reply still funds the leaders, and the scorer ignores zero closes
recorded before a symbol's first bar. Revision pass: breadth exposure is now
interpolated continuously between anchors (see step 3) instead of stepping
between fixed levels, removing cliff-edge exposure swings near a cutoff.
