[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/lluo38403-cyber/solana-sprint-bot-20261201/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/lluo38403-cyber/solana-sprint-bot-20261201/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Solana Sprint Bot — 6-Hour Memecoin Paper Trader

Entry for the [make.fun bounty "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot"](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7): a bot that trades 10 SOL of paper money on a 6-hour replay of Solana memecoin (pump.fun bonding-curve) data. Paper trading only — nothing is traded for real.

## Strategy: two-tier sniper with staged exits

- **Tape per curve.** Every curve keeps a 90-slot tape of its recent trades.
- **Tier A ("proven runner").** Only buys coins that already ran at least +150% from their creation price, still young, with most of their volume on the buy side. A tiny 0.03 SOL stake keeps the many losers cheap; the rare runners can still double.
- **Tier B ("early momentum").** Buys fresh crowd momentum — net SOL flowing in, several distinct buyers, no single wallet dominating, price rising and near its window high, inflow accelerating — with a small 0.05 SOL stake and quick exits. It keeps the coin count up and catches mid-size runners.
- **One buy per curve**, never averaging down, never re-entering the same curve.
- **Exits, staged.** Tier A: take all at +150%, or a trailing stop that arms at +30% and trails 20%; cut at −20%; never hold past 1500 slots. Tier B: sell half at +25%, the rest at +80% or a trailing stop that arms at +20% and trails 12%; cut at −10%; never hold past 1200 slots. A fade exit dumps a flat tier B position when the crowd turns seller.
- **Guardrail probe.** Late in the window, if fewer than 20 coins have been traded, the bot opens tiny 0.02 SOL probe round trips on the most liquid fresh curves so the 20-coin minimum is met.
- **Deterministic.** No clock, no randomness, no environment reads — every decision comes from the batch stream, so two runs produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, runs as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 shim (verbatim from the kit SDK).
- `.makefun/owner.json` — claim file naming the entry wallet.

## Run locally

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Grade it with the kit the way the server does:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this repo> --driver process
```
