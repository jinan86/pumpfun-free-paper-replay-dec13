# Pump.fun 6h Free Paper Replay — runner + filler bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jinan86/pumpfun-free-paper-replay-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jinan86/pumpfun-free-paper-replay-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital, max 5 open
positions, buys capped at 1% of a coin's real SOL reserve per batch, 2-slot
fill latency, ~125 bps curve fee per side). Paper money only — no real funds,
no signing, no network. The bot is a pure function of the batches it receives
(no clock, no randomness, no environment), so both grading executions produce
byte-identical action logs.

## Strategy

Event studies on the 24-hour dev window showed that most early-momentum
entries lose after fees and latency, but one segment held up across all four
6-hour quarters: coins that reach about **3.2x their creation price within
~500 slots, with at least 22 distinct buyers and at least 12 SOL of real
reserve**. The bot therefore runs two sleeves:

- **Runner sleeve** — buys those coins with up to 0.35 SOL (respecting the 1%
  reserve cap), tops up by 0.25 SOL after the price multiple rises another
  35% (total cost capped at 0.9 SOL), and may re-enter a coin that prints 9x
  while still young. Exits: +15% take-profit, −14% stop, 16% trailing stop
  once up 18%, 700-slot time stop, or 400 slots without a trade. Buy slippage
  is capped at 300 bps so fills that arrive after the price already ran are
  refused rather than chased.
- **Filler sleeve** — the guardrail needs a ≥ 0.01 SOL round trip on at least
  20 coins in 6 hours; runners alone only find ~10–15. So the bot also makes
  deliberately tiny 0.013 SOL scalps on young coins (≤ 250 slots old,
  ≥ 2.5 SOL real reserve, ≥ 6 buyers, under 2.2x) with a +7% / −7% /
  180-slot exit, paced to stay ahead of roughly one distinct coin per 2,200
  slots elapsed. Filler trades never take the last two position slots, so
  they cannot block a runner.

## Local backtest (dev window, own simulator)

Numbers from a local port of the harness market model (same caps, latency,
fees, failed-tx draw and flattening) on the kit's frozen 24-hour dev dataset.
The final window is a future 6 hours of data, so these are indicative only —
the quarter split is the robustness check, not a promise.

| Window | Net PnL (SOL) | Round trips | Distinct coins | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| Full 24h dev | +0.239 | 162 | 151 | 6.4% |
| Quarter 1 (6h) | +0.096 | 39 | 38 | 0.5% |
| Quarter 2 (6h) | +0.225 | 45 | 43 | 2.4% |
| Quarter 3 (6h) | +0.032 | 45 | 42 | 3.3% |
| Quarter 4 (6h) | +0.044 | 49 | 45 | 3.9% |
| Full 24h at 2x fees (stress) | −0.514 | 162 | 151 | 8.9% |

Every 6-hour quarter clears the guardrails with margin (38–45 distinct coins
vs. the 20 required, drawdown far under 50%) and ends net positive at normal
fees; at double fees the edge disappears, which is stated plainly rather than
hidden.

The kit's own `grade-local` (process driver) on the same dev window agrees:
**net PnL +0.2739 SOL, 163 round trips over 152 coins, max drawdown 6.09%,
guardrails met**, and the second execution reproduced the action log byte for
byte. At 2x fees grade-local reports −0.3185 SOL.

## Layout

- `main.ts` — entrypoint (`node main.ts`), wires the strategy to the SDK shim.
- `strategy.ts` — the strategy described above.
- `vendor/makefun-bot.ts` — the official make.fun SDK shim, copied from the kit.
- `.makefun/owner.json` — payout wallet declaration.
- `LICENSE` — MIT.
