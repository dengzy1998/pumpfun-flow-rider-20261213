# pumpfun-flow-rider-20261213

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/dengzy1998/pumpfun-flow-rider-20261213/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/dengzy1998/pumpfun-flow-rider-20261213/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Second-Wind Flow Rider: a deterministic paper-trading bot for make.fun's
"Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)" bounty
(https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750),
harness `pumpfun-replay/v2`, ranked by net PnL on 10 SOL of paper money.

## Strategy

Most newborn pump.fun curves die within minutes. The ones that keep going
usually show, very early, a crowd rather than a single wallet. This bot
tracks every mint's flow from its CreateEvent and only buys when the crowd
has confirmed itself:

- curve still newborn (decided within ~90 slots of creation), at least
  6 trades from at least 5 distinct non-creator buyers;
- sells at most 4% of traded SOL, and no single crowd buyer over 65% of
  crowd buy flow (breadth, not one whale);
- real SOL reserve between 4 and 95 SOL: past the dust stage, still early;
- creator has bought some of their own coin (at most 1.2 SOL) and has not
  sold any of it;
- one ticket per mint, capped at 0.5 SOL and by the harness's
  1%-of-real-reserve size cap, never below 0.02 SOL.

Exits are managed tightly against the mark-to-cost ratio: take-profit at
+22%, stop-loss at -14%, a trailing give-back once a trade has run past
+30%, a stall exit for positions that go nowhere for 400 slots, a
700-slot time stop, and an immediate exit if the creator starts selling.
It never averages down and never re-enters a mint it has already traded.

The final window requires round trips of at least 0.01 SOL on at least 20
coins with max drawdown at most 50%. If late in the window (by elapsed
slots, the only clock a replay bot may use) too few coins have been banked,
the entry gates relax so a quiet window can still clear the 20-coin bar.

Deterministic: no wall clock, no environment, no randomness, no network.
Every decision is a pure function of the batches seen so far.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the
vendored SDK shim in `vendor/makefun-bot.ts` (Node 22.18+ runs the
TypeScript as-is). Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=01wh7qnm&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
