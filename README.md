# Tide Rider 24h

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/metano0206/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/metano0206/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A long-biased, legged-execution trading bot for the make.fun BTC 24-hour
race ([`btc-race-24h-20261201-1800`](https://make.fun/bounty/btc-race-24h-20261201-1800)):
it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars.

- Builds its long position in $50 legs, one per bar, to keep pool price
  impact small; unwinds the same way over the last twenty bars.
- Makes exactly one round trip — no pacing churn, since this race needs
  only 1 trade to meet its bar.
- A drawdown halt (equity down 20% from its peak) sells everything and stops.

Entry point: `main.ts` (Node 22, TypeScript via type stripping).
The SDK shim under `vendor/` is a byte-for-byte copy of the kit's
`sdk/makefun-bars.ts`.

Dev window (grade-local, process driver): net PnL **+$33.53**, 39 trades,
win rate 100%, max drawdown 1.94%, deterministic across two runs.
