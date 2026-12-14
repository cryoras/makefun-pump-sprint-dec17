# Pump.fun 6H Paper Sprint bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/cryoras/makefun-pump-sprint-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/cryoras/makefun-pump-sprint-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds are traded.

## Strategy: second-wave confirmation

The first minutes of a launch are mostly bundle noise, so the bot waits until a curve is at
least 350 slots old, then demands a fresh, broad-based wave of buying inside a 45-slot
window: at least 6 buys from at least 4 distinct wallets, net inflow of at least 0.7 SOL,
price up 4-90% over the window and still near the window high, no single buyer over 55% of
buy volume, no single sell of 0.8 SOL or more, and no creator sell in the window. Real
reserves must be 2.5-55 SOL. Stake is 0.10 SOL per mint, always inside the
1%-of-real-reserve order cap, with a top-up tranche only if the cap clipped the first buy.

Exits sell the whole position on the first of: liquidation value at or below 88% of cost,
value at or above 160% of cost, a trailing stop (armed at +8%, exit on a 15% fall from the
peak value ratio), a creator sell while held, net selling below -0.5 SOL over 30 slots
while not comfortably in profit, or 900 slots held.

Two structural rules, learned from earlier sprints where their absence cost real PnL:

- **Sell-retry.** An exit decision is remembered until the position is actually gone and no
  order for the mint is pending. A failed or rejected sell is re-sent on the next batch
  instead of stranding the position until the harness flattens it. A sell already in flight
  is never doubled, and a held position with no metadata gets a reconstructed entry so it
  can still exit.
- **Attempt cap and pacing.** At most 30 mints are ever attempted in the replay, and the
  attempt budget grows over the 6-hour window so entries spread across regimes instead of
  spending the cap in the first burst. Reliable exits free position slots; without a
  lifetime cap the bot refills them forever and churns fees. If the strict signal runs
  behind the pace needed for the 20-round-trip guardrail, a relaxed entry tier opens.

## Run

The grader runs `node /bot/main.ts` (Node 22.18+ strips the types; no build, no install,
no network, no clock, no randomness). `vendor/makefun-bot.ts` is the kit SDK shim, vendored
byte for byte; the strategy lives in `strategy.ts`.

Built for make.fun.
